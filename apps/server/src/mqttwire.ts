import net from "node:net";
import tls from "node:tls";
import { metrics } from "./metrics.js";

// A publish-only MQTT 3.1.1 client: CONNECT (with a last will), PUBLISH at QoS 0, PINGREQ, DISCONNECT. That is all
// Home Assistant's discovery needs, and it is the loose-coupling guard (docs/api-design.md §2) in code: there is no
// SUBSCRIBE here, so nothing the broker or Home Assistant says can steer Porchlight. Every topic goes through
// `allowTopic` first. Retained states are all sent again after each (re)connect, so QoS 0 loses nothing that matters.
// A dead broker costs nothing: publishes while disconnected are dropped and counted, reconnects back off 5 s → 5 min.
// porchlight_mqtt_connected is 1 / 0 while a client runs and absent once it has ended (end()).

export interface MqttOptions {
  url: string; // mqtt://host[:port] or mqtts://host[:port]
  username?: string;
  password?: string;
  clientId: string;
  will: { topic: string; payload: string; retain: boolean };
  keepaliveSeconds?: number;
  /** Only these topics may be published (homeassistant.ts: its own prefix and its own discovery ids). */
  allowTopic: (topic: string) => boolean;
  onConnect?: () => void;
  onClose?: (why: string) => void;
  log?: (msg: string) => void;
  /** Tests: open the socket another way. */
  dial?: (host: string, port: number, secure: boolean) => net.Socket;
  backoff?: { firstMs: number; maxMs: number };
}

const PACKET = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14 } as const;
/** Past this much unsent data the socket is stuck: drop rather than buffer without end. */
const MAX_BACKLOG = 1 << 20;
const CONNACK_CODES = ["accepted", "bad protocol version", "client id refused", "broker unavailable", "bad user name or password", "not authorised"];

function remainingLength(n: number): Buffer {
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

const str = (s: string | Buffer) => {
  const b = typeof s === "string" ? Buffer.from(s, "utf8") : s;
  if (b.length > 0xffff) throw new Error("MQTT string too long");
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length);
  return Buffer.concat([len, b]);
};

const packet = (type: number, flags: number, body: Buffer) => Buffer.concat([Buffer.from([(type << 4) | flags]), remainingLength(body.length), body]);

export function encodeConnect(o: Pick<MqttOptions, "clientId" | "username" | "password" | "will" | "keepaliveSeconds">): Buffer {
  let flags = 0x02; // clean session
  flags |= 0x04 | (1 << 3) | (o.will.retain ? 0x20 : 0); // will, will QoS 1, will retain
  if (o.username !== undefined) flags |= 0x80;
  if (o.password !== undefined) flags |= 0x40;
  const keep = Buffer.alloc(2);
  keep.writeUInt16BE(o.keepaliveSeconds ?? 30);
  const parts = [str("MQTT"), Buffer.from([4, flags]), keep, str(o.clientId), str(o.will.topic), str(o.will.payload)];
  if (o.username !== undefined) parts.push(str(o.username));
  if (o.password !== undefined) parts.push(str(o.password));
  return packet(PACKET.CONNECT, 0, Buffer.concat(parts));
}

export function encodePublish(topic: string, payload: string, retain: boolean): Buffer {
  return packet(PACKET.PUBLISH, retain ? 1 : 0, Buffer.concat([str(topic), Buffer.from(payload, "utf8")]));
}

/** Split a byte stream into packets: [type, flags, body]; returns what's left over. */
export function readPackets(buf: Buffer): { packets: { type: number; flags: number; body: Buffer }[]; rest: Buffer } {
  const packets: { type: number; flags: number; body: Buffer }[] = [];
  let i = 0;
  for (;;) {
    if (buf.length - i < 2) break;
    let len = 0;
    let mul = 1;
    let j = i + 1;
    let done = false;
    for (let n = 0; n < 4 && j < buf.length; n++, j++) {
      len += (buf[j] & 0x7f) * mul;
      mul *= 128;
      if (!(buf[j] & 0x80)) {
        done = true;
        j++;
        break;
      }
    }
    if (!done || buf.length - j < len) break;
    packets.push({ type: buf[i] >> 4, flags: buf[i] & 0x0f, body: buf.subarray(j, j + len) });
    i = j + len;
  }
  return { packets, rest: buf.subarray(i) };
}

export function createMqtt(o: MqttOptions) {
  const log = o.log ?? ((m: string) => console.log(`[mqtt] ${m}`));
  const u = new URL(o.url);
  const secure = u.protocol === "mqtts:";
  const host = u.hostname;
  const port = Number(u.port) || (secure ? 8883 : 1883);
  const backoff = o.backoff ?? { firstMs: 5_000, maxMs: 300_000 };
  const keepalive = o.keepaliveSeconds ?? 30;
  let socket: net.Socket | null = null;
  let connected = false;
  let stopped = false;
  let delay = backoff.firstMs;
  let retry: NodeJS.Timeout | null = null;
  let ping: NodeJS.Timeout | null = null;
  let lastError: string | null = null;
  metrics.mqttConnected.set({}, 0);

  function dial(): net.Socket {
    if (o.dial) return o.dial(host, port, secure);
    return secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
  }

  function connect() {
    if (stopped) return;
    retry = null;
    let buf = Buffer.alloc(0);
    let pingOut = false;
    let closed = false;
    const s = dial();
    socket = s;
    s.setNoDelay(true);
    const connackTimer = setTimeout(() => s.destroy(new Error("no answer to CONNECT in 10 s")), 10_000);
    connackTimer.unref?.();
    const ready = secure ? "secureConnect" : "connect";
    s.once(ready, () => s.write(encodeConnect({ clientId: o.clientId, username: o.username, password: o.password, will: o.will, keepaliveSeconds: keepalive })));
    s.on("data", (chunk: Buffer) => {
      const r = readPackets(Buffer.concat([buf, chunk]));
      buf = Buffer.from(r.rest);
      for (const p of r.packets) {
        if (p.type === PACKET.CONNACK) {
          clearTimeout(connackTimer);
          const code = p.body[1] ?? 255;
          if (code !== 0) {
            lastError = `broker refused: ${CONNACK_CODES[code] ?? `code ${code}`}`;
            s.destroy();
            return;
          }
          connected = true;
          lastError = null;
          delay = backoff.firstMs;
          metrics.mqttConnected.set({}, 1);
          log(`connected to ${host}:${port}`);
          ping = setInterval(() => {
            if (pingOut) return void s.destroy(new Error(`no answer to a ping in ${keepalive} s`));
            pingOut = true;
            s.write(Buffer.from([PACKET.PINGREQ << 4, 0]));
          }, keepalive * 1000);
          ping.unref?.();
          try {
            o.onConnect?.();
          } catch (e) {
            log(`after connecting: ${e instanceof Error ? e.message : e}`);
          }
        } else if (p.type === PACKET.PINGRESP) {
          pingOut = false;
        }
        // nothing else is expected: this client never subscribes, so the broker has nothing to send it
      }
    });
    s.on("error", (e) => {
      lastError = e.message;
    });
    s.on("close", () => {
      if (closed) return;
      closed = true;
      clearTimeout(connackTimer);
      if (ping) clearInterval(ping);
      ping = null;
      const was = connected;
      connected = false;
      if (socket === s) socket = null;
      // ended on purpose (mqtt.enabled false, or shutting down): no sample, so PorchlightMqttDown stays quiet
      if (stopped) metrics.mqttConnected.delete({});
      else metrics.mqttConnected.set({}, 0);
      const why = lastError ?? "connection closed";
      if (was || !stopped) log(`${was ? "disconnected" : "couldn't connect"} (${why})${stopped ? "" : `; again in ${Math.round(delay / 1000)} s`}`);
      o.onClose?.(why);
      if (stopped) return;
      retry = setTimeout(connect, delay);
      retry.unref?.();
      delay = Math.min(delay * 2, backoff.maxMs);
    });
  }

  /** Send one message now, or drop it (not connected, or the socket is backed up). Never queues. */
  function publish(topic: string, payload: string, opts: { retain: boolean }): boolean {
    if (!o.allowTopic(topic)) throw new Error(`refused to publish to ${topic}: not one of Porchlight's own topics`);
    if (!connected || !socket || socket.writableLength > MAX_BACKLOG) {
      metrics.mqttPublished.inc({ result: "dropped" });
      return false;
    }
    socket.write(encodePublish(topic, payload, opts.retain));
    metrics.mqttPublished.inc({ result: "sent" });
    return true;
  }

  /** A clean DISCONNECT (the broker doesn't send the will), and no reconnecting. */
  function end(): Promise<void> {
    stopped = true;
    if (retry) clearTimeout(retry);
    const s = socket;
    if (!s) {
      metrics.mqttConnected.delete({});
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      s.once("close", () => resolve());
      if (connected) s.end(Buffer.from([PACKET.DISCONNECT << 4, 0]));
      else s.destroy();
    });
  }

  connect();
  return {
    publish,
    end,
    get connected() {
      return connected;
    },
    status: () => ({ broker: `${host}:${port}`, secure, connected, lastError }),
  };
}

export type MqttClient = ReturnType<typeof createMqtt>;
