import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "../src/metrics.js";
import { createMqtt, encodeConnect, readPackets, type MqttClient } from "../src/mqttwire.js";
import { listenLocal } from "./listen.js";

// A broker that answers CONNECT and PINGREQ, and writes down every packet it gets: no real Mosquitto, no LAN.
function fakeBroker(o: { refuse?: number } = {}) {
  const got: { type: number; flags: number; body: Buffer }[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    let buf = Buffer.alloc(0);
    s.on("data", (chunk) => {
      const r = readPackets(Buffer.concat([buf, chunk]));
      buf = Buffer.from(r.rest);
      for (const p of r.packets) {
        got.push(p);
        if (p.type === 1) s.write(Buffer.from([0x20, 2, 0, o.refuse ?? 0]));
        if (p.type === 12) s.write(Buffer.from([0xd0, 0]));
      }
    });
    s.on("close", () => sockets.delete(s));
    s.on("error", () => {});
  });
  return { server, got, sockets };
}

const publishes = (got: { type: number; flags: number; body: Buffer }[]) =>
  got.filter((p) => p.type === 3).map((p) => {
    const len = p.body.readUInt16BE(0);
    return { topic: p.body.subarray(2, 2 + len).toString(), payload: p.body.subarray(2 + len).toString(), retain: !!(p.flags & 1) };
  });

const until = async (ok: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.reverse()) await f();
  cleanup = [];
});

async function start(o: { refuse?: number; allow?: (t: string) => boolean } = {}) {
  const b = fakeBroker(o);
  const srv = await listenLocal(b.server);
  const port = (srv.address() as AddressInfo).port;
  let connects = 0;
  const client: MqttClient = createMqtt({
    url: `mqtt://127.0.0.1:${port}`,
    username: "porchlight",
    password: "secret-pw",
    clientId: "porchlight-test",
    will: { topic: "porchlight/availability", payload: "offline", retain: true },
    allowTopic: o.allow ?? ((t) => t.startsWith("porchlight/")),
    onConnect: () => connects++,
    log: () => {},
    backoff: { firstMs: 20, maxMs: 40 },
  });
  cleanup.push(async () => {
    await client.end();
    for (const s of b.sockets) s.destroy();
    await new Promise((r) => srv.close(r));
  });
  return { b, client, connects: () => connects };
}

describe("publish-only MQTT client", () => {
  it("connects with a login and a retained last will, then publishes retained states", async () => {
    const { b, client } = await start();
    await until(() => client.connected);
    const connect = b.got.find((p) => p.type === 1)!;
    expect(connect.body.includes(Buffer.from("porchlight/availability"))).toBe(true);
    expect(connect.body.includes(Buffer.from("offline"))).toBe(true);
    expect(connect.body.includes(Buffer.from("secret-pw"))).toBe(true);
    const flags = connect.body[7];
    expect(flags & 0x04).toBe(0x04); // will
    expect(flags & 0x20).toBe(0x20); // will retained
    expect(flags & 0xc0).toBe(0xc0); // user name + password
    expect(client.publish("porchlight/front_porch/person", "ON", { retain: true })).toBe(true);
    await until(() => publishes(b.got).length === 1);
    expect(publishes(b.got)).toEqual([{ topic: "porchlight/front_porch/person", payload: "ON", retain: true }]);
  });

  it("never subscribes: the broker only ever gets CONNECT, PUBLISH, PINGREQ or DISCONNECT", async () => {
    const { b, client } = await start();
    await until(() => client.connected);
    client.publish("porchlight/x", "1", { retain: false });
    await client.end();
    await until(() => b.got.some((p) => p.type === 14));
    expect([...new Set(b.got.map((p) => p.type))].every((t) => [1, 3, 12, 14].includes(t))).toBe(true);
  });

  it("refuses any topic that isn't its own", async () => {
    const { client } = await start();
    await until(() => client.connected);
    expect(() => client.publish("homeassistant/notify/mobile_app", "{}", { retain: false })).toThrow(/refused/);
  });

  it("drops, never queues, while the broker is away, and reconnects with back-off (each connect re-sends state)", async () => {
    const { b, client, connects } = await start();
    await until(() => client.connected);
    for (const s of b.sockets) s.destroy();
    await until(() => !client.connected);
    expect(client.publish("porchlight/a", "1", { retain: true })).toBe(false);
    await until(() => client.connected && connects() === 2);
    expect(client.status()).toMatchObject({ connected: true, lastError: null });
  });

  it("says why when the broker refuses the login", async () => {
    const { client } = await start({ refuse: 4 });
    await until(() => client.status().lastError !== null && !client.connected);
    expect(client.status().lastError).toMatch(/bad user name or password/);
  });

  it("porchlight_mqtt_connected: 1 while connected, no sample once ended (mqtt.enabled false must not fire PorchlightMqttDown)", async () => {
    const sample = () => render().split("\n").find((l) => l.startsWith("porchlight_mqtt_connected "));
    const s = await start();
    await until(() => s.client.connected);
    expect(sample()).toBe("porchlight_mqtt_connected 1");
    await s.client.end();
    expect(sample()).toBeUndefined();
  });

  it("encodes CONNECT as MQTT 3.1.1 (protocol level 4, clean session)", () => {
    const b = encodeConnect({ clientId: "c", will: { topic: "w", payload: "offline", retain: true }, keepaliveSeconds: 30 });
    const p = readPackets(b).packets[0];
    expect(p.type).toBe(1);
    expect(p.body.subarray(0, 7)).toEqual(Buffer.from([0, 4, 0x4d, 0x51, 0x54, 0x54, 4]));
    expect(p.body[7] & 0x02).toBe(0x02);
  });
});
