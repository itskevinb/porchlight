import path from "node:path";
import { loadConfig } from "./config.js";
import { AuthStore } from "./auth.js";

// Accounts from the shell on the reference install (the first admin, or a lost phone):
//   node dist/auth-cli.js list
//   node dist/auth-cli.js add <name> "<Display name>" [--admin] [--cameras=back_yard,front_porch]  -> setup link (72 h)
//   node dist/auth-cli.js reset <name>                             -> new setup link (new password + code)
//   node dist/auth-cli.js signout <name>                           -> ends every session of that account
//   node dist/auth-cli.js remove <name>
// The running app re-reads the file when it changes.

const config = loadConfig();
if (!config.auth) throw new Error("no auth section in the config");
const store = new AuthStore(path.join(config.stateDir, "auth.json"));
// Without auth.publicUrl the link is relative to wherever you open Porchlight (a Docker install on the LAN).
const link = (t: string) => `${(config.auth!.publicUrl ?? `http://<this machine>:${config.port}`).replace(/\/$/, "")}/setup/${t}`;
// Flags (--admin, --cameras=) may sit anywhere: only the rest are positional, so no display name isn't "--admin" (HTTP-18)
const [cmd, name, display] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const user = () => {
  const u = name ? store.byName(name) : undefined;
  if (!u) throw new Error(`no account called ${name}`);
  return u;
};

switch (cmd) {
  case "list":
    for (const u of store.users()) {
      console.log(`${u.name}\t${u.display}\t${u.admin ? "admin" : ""}\tcameras:${u.admin || !u.cameras ? "all" : u.cameras.join(",")}\tpassword:${u.passwordHash ? "yes" : "no"}\tpasskeys:${u.passkeys.length}\tdevices:${store.sessionCount(u.id)}`);
    }
    break;
  case "add": {
    const cams = process.argv.find((a) => a.startsWith("--cameras="))?.slice("--cameras=".length).split(",").filter(Boolean);
    const unknown = cams?.filter((c) => !config.cameras.some((x) => x.id === c)) ?? [];
    if (unknown.length) throw new Error(`no camera called ${unknown[0]}`);
    const { invite } = store.addUser(name ?? "", display ?? name ?? "", process.argv.includes("--admin"), cams);
    console.log(link(invite));
    break;
  }
  case "reset": {
    const u = user();
    console.log(link(store.invite(u.id)));
    // A reset replaces the password and code only (HTTP-11): say so when passkeys would still sign in
    if (u.passkeys.length) console.log(`note: ${u.passkeys.length} passkey(s) still sign in as ${u.name}; remove them in Settings if a device was lost`);
    break;
  }
  case "signout": {
    const u = user();
    store.endAllSessions(u.id);
    console.log("signed out everywhere");
    if (u.passkeys.length) console.log(`note: ${u.passkeys.length} passkey(s) can still sign in again`);
    break;
  }
  case "remove":
    store.removeUser(user().id);
    console.log("removed");
    break;
  default:
    console.log("usage: auth-cli.js list | add <name> <display> [--admin] | reset <name> | signout <name> | remove <name>");
    process.exit(1);
}
