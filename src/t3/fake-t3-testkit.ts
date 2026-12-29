import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { asJsonObject, parseJsonText, type JsonValue } from "../json-value.js";

/**
 * Test doubles for `llm-budget t3`: a T3-like HTTP + WebSocket server, a
 * fake `t3` CLI and fake keyring tools (`secret-tool`, `security`) that log
 * their calls. Only used by the t3 command tests.
 */

/** How the fake `/ws` endpoint treats the `server.getConfig` request. */
export type FakeWsMode =
  | "reply" // answer, and answer the close handshake
  | "reply-ignore-close" // answer, then ignore the client's close frame
  | "rpc-error" // answer with a failed Exit whose message quotes the token
  | "silent"; // complete the upgrade, then ignore every frame

export interface FakeT3Server {
  url: string;
  /** WebSocket upgrades accepted so far. */
  upgrades: () => number;
  close: () => Promise<void>;
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;

function serverFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

interface ClientFrame {
  opcode: number;
  payload: Buffer;
}

interface ParsedFrames {
  frames: ClientFrame[];
  rest: Buffer;
}

/** Split complete (masked, unfragmented) client frames off the front of `buffer`. */
function readClientFrames(buffer: Buffer): ParsedFrames {
  const frames: ClientFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = (buffer[offset] ?? 0) & 0x0f;
    const second = buffer[offset + 1] ?? 0;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (buffer.length < cursor + 2) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (buffer.length < cursor + 8) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLength = masked ? 4 : 0;
    if (buffer.length < cursor + maskLength + length) break;
    const mask = buffer.subarray(cursor, cursor + maskLength);
    cursor += maskLength;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (masked) {
      for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
    }
    frames.push({ opcode, payload });
    offset = cursor + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export async function startFakeT3Server(options: {
  /** The bearer token(s) the server accepts. */
  token: string | string[];
  mode: FakeWsMode;
  config?: JsonValue;
}): Promise<FakeT3Server> {
  const sockets = new Set<Socket>();
  let upgrades = 0;
  const accepted = Array.isArray(options.token) ? options.token : [options.token];
  const authorized = (header: string | undefined): boolean =>
    accepted.some((token) => header === `Bearer ${token}`);

  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/t3/environment") {
      res.end(JSON.stringify({ serverVersion: "0.0.0-test", orchestrationProtocolVersion: 2 }));
    } else if (req.url === "/api/auth/session") {
      res.end(JSON.stringify({ authenticated: authorized(req.headers.authorization) }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket: Socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!req.url?.startsWith("/ws?") || !authorized(req.headers.authorization) || key === undefined) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
      return;
    }
    upgrades++;
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`,
    );
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      const { frames, rest } = readClientFrames(Buffer.concat([pending, chunk]));
      pending = rest;
      for (const frame of frames) {
        if (options.mode === "silent") continue;
        if (frame.opcode === OPCODE_CLOSE) {
          if (options.mode === "reply-ignore-close") continue;
          socket.end(serverFrame(OPCODE_CLOSE, Buffer.from([0x03, 0xe8])));
          continue;
        }
        if (frame.opcode !== OPCODE_TEXT) continue;
        const request = asJsonObject(parseJsonText(frame.payload.toString("utf8")));
        if (request?._tag !== "Request") continue;
        const exit =
          options.mode === "rpc-error"
            ? {
                _tag: "Failure",
                cause: { _tag: "Fail", error: { message: `config unavailable for ${req.headers.authorization}` } },
              }
            : { _tag: "Success", value: options.config ?? { providers: [] } };
        const reply = { _tag: "Exit", requestId: request.id, exit };
        socket.write(serverFrame(OPCODE_TEXT, Buffer.from(JSON.stringify(reply))));
      }
    });
    socket.on("error", () => {
      // The client may drop the connection mid-frame; nothing to report.
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  // SAFETY: listen() on a TCP host/port always yields AddressInfo, never a pipe name.
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    upgrades: () => upgrades,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

export const FAKE_SESSION_ID = "sess-fake-1";

export interface FakeT3Cli {
  /** Path for LLM_BUDGET_T3_BIN. */
  bin: string;
  /** Argument lists of every call so far, in order. */
  calls: () => string[][];
}

function readCallLog(log: string): string[][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parsed = parseJsonText(line);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    });
}

export interface FakeT3CliOptions {
  /** Sleep this long inside `auth session issue`, to widen race windows. */
  issueDelayMs?: number;
  /** JS run inside the fake before `auth session issue` answers (e.g. to touch the fake keyring). */
  beforeIssue?: string;
  /** JS run inside the fake before `auth session revoke` answers. */
  beforeRevoke?: string;
  /** `auth session issue` fails with exit status 1 (after `beforeIssue`). */
  issueFails?: boolean;
  /** `auth session revoke` fails with exit status 1. */
  revokeFails?: boolean;
}

/**
 * Writes an executable fake `t3` into `dir` that logs each call. The n-th
 * `auth session issue` mints `tokens[n-1]` (the last one repeats) as session
 * `sess-fake-<n>`, expiring after its --ttl. `n` is claimed atomically, so
 * parallel calls never share a session id.
 */
export function writeFakeT3Cli(dir: string, tokens: string | string[], options: FakeT3CliOptions = {}): FakeT3Cli {
  const bin = join(dir, "t3.cjs");
  const log = join(dir, "t3-calls.log");
  const counter = join(dir, "t3-issued");
  const list = Array.isArray(tokens) ? tokens : [tokens];
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const command = args.slice(0, 3).join(" ");
const tokens = ${JSON.stringify(list)};
if (command === "auth session issue") {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${options.issueDelayMs ?? 0});
  ${options.beforeIssue ?? ""}
  if (${JSON.stringify(options.issueFails === true)}) { process.stderr.write("issue failed\\n"); process.exit(1); }
  let n = 1;
  for (;; n++) { try { fs.mkdirSync(${JSON.stringify(counter)} + "-" + n); break; } catch {} }
  const ttl = /^(\\d+)([smhd])$/.exec(args[args.indexOf("--ttl") + 1] || "");
  const unit = { s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7 };
  const expiresAt = new Date(Date.now() + (ttl ? Number(ttl[1]) * unit[ttl[2]] : 0)).toISOString();
  const token = tokens[Math.min(n, tokens.length) - 1];
  process.stdout.write(JSON.stringify({ sessionId: "sess-fake-" + n, token, expiresAt }));
} else if (command === "auth session revoke") {
  ${options.beforeRevoke ?? ""}
  if (${JSON.stringify(options.revokeFails === true)}) { process.stderr.write("revoke failed\\n"); process.exit(1); }
  process.stdout.write("Revoked.\\n");
} else {
  process.exit(2);
}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return { bin, calls: () => readCallLog(log) };
}

export type FakeKeyringBackend = "secret-tool" | "security";

/** Scripted races for the `secret-tool` fake; writes are counted from 1 (the probe is usually write 1). */
export interface FakeKeyringOptions {
  /** Right after the n-th write lands, replace the entry with `secret`, as a parallel run's write would. */
  clobberAfterWrite?: { write: number; secret: string };
  /** Hold the n-th write this long before it lands (the call is logged first). */
  slowWrite?: { write: number; delayMs: number };
}

export interface FakeKeyring {
  /** Env for the CLI: LLM_BUDGET_KEYRING_BIN and LLM_BUDGET_KEYRING_BACKEND. */
  env: Record<string, string>;
  /** Argument lists of every call so far (stdin is never logged). */
  calls: () => string[][];
  /** The stored secret for this T3 origin, if any. */
  get: (origin: string) => string | undefined;
  /** Store a raw secret for this T3 origin, as if a previous run had. */
  seed: (origin: string, secret: string) => void;
  /** File the fake keeps its entries in (only exists after a write). */
  storePath: string;
}

/**
 * Writes an executable fake keyring tool into `dir`, speaking the
 * `secret-tool` or `security` protocol, keeping entries in a JSON file.
 * `unavailable` mimics a Secret Service without a login collection: lookups
 * miss silently, writes fail with a message. `save-fails` (secret-tool only)
 * takes the first write (the writability probe) and fails every later one,
 * with stderr that quotes the secret. The `security` fake refuses a
 * secret on argv (`-w <value>`) so a leak fails the test.
 */
export function writeFakeKeyring(
  dir: string,
  backend: FakeKeyringBackend,
  state: "ok" | "unavailable" | "save-fails" = "ok",
  options: FakeKeyringOptions = {},
): FakeKeyring {
  const bin = join(dir, `fake-${backend}.cjs`);
  const log = join(dir, "keyring-calls.log");
  const storePath = join(dir, "fake-keyring-store.json");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const storePath = ${JSON.stringify(storePath)};
const load = () => (fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : {});
const save = (store) => fs.writeFileSync(storePath, JSON.stringify(store));
const stdin = () => { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } };
const unavailable = ${JSON.stringify(state === "unavailable")};
const flag = (list, name) => list[list.indexOf(name) + 1];
if (${JSON.stringify(backend)} === "secret-tool") {
  const command = args[0];
  const attrs = args.slice(1).filter((arg) => !arg.startsWith("--"));
  const key = flag(attrs, "service") + "|" + flag(attrs, "account");
  if (unavailable) {
    if (command === "store") { stdin(); process.stderr.write("secret-tool: Object does not exist at path \\u201c/org/freedesktop/secrets/collection/login\\u201d\\n"); }
    process.exit(1);
  }
  const store = load();
  if (command === "lookup") {
    if (store[key] === undefined) process.exit(1);
    process.stdout.write(store[key]);
  } else if (command === "store") {
    const secret = stdin();
    const writes = ${JSON.stringify(join(dir, "keyring-writes"))};
    let n = 1;
    for (;; n++) { try { fs.mkdirSync(writes + "-" + n); break; } catch {} }
    if (${JSON.stringify(state === "save-fails")} && n > 1) { process.stderr.write("secret-tool: cannot store " + secret + "\\n"); process.exit(1); }
    const slow = ${JSON.stringify(options.slowWrite ?? null)};
    if (slow && slow.write === n) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, slow.delayMs);
    store[key] = secret;
    save(store);
    const clobber = ${JSON.stringify(options.clobberAfterWrite ?? null)};
    if (clobber && clobber.write === n) { store[key] = clobber.secret; save(store); }
  } else if (command === "clear") {
    delete store[key];
    save(store);
  } else process.exit(2);
} else {
  const notFound = () => { process.stderr.write("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n"); process.exit(44); };
  if (unavailable) { process.stderr.write("security: SecKeychainCopyDefault: User interaction is not allowed.\\n"); process.exit(51); }
  const store = load();
  const command = args[0];
  if (command === "find-generic-password") {
    const key = flag(args, "-s") + "|" + flag(args, "-a");
    if (store[key] === undefined) notFound();
    process.stdout.write(store[key] + "\\n");
  } else if (command === "delete-generic-password") {
    const key = flag(args, "-s") + "|" + flag(args, "-a");
    if (store[key] === undefined) notFound();
    delete store[key];
    save(store);
  } else if (command === "add-generic-password") {
    process.stderr.write("fake security: refusing a secret on argv\\n");
    process.exit(2);
  } else if (command === "-i") {
    for (const line of stdin().split("\\n")) {
      const words = (line.match(/"[^"]*"|\\S+/g) || []).map((w) => w.replace(/^"|"$/g, ""));
      if (words[0] !== "add-generic-password") continue;
      store[flag(words, "-s") + "|" + flag(words, "-a")] = Buffer.from(flag(words, "-X"), "hex").toString("utf8");
    }
    save(store);
  } else process.exit(2);
}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  const keyOf = (origin: string): string => `llm-budget|t3:${origin}`;
  const readStore = (): Record<string, string> => {
    if (!existsSync(storePath)) return {};
    const parsed = asJsonObject(parseJsonText(readFileSync(storePath, "utf8"))) ?? {};
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]));
  };
  return {
    env: { LLM_BUDGET_KEYRING_BIN: bin, LLM_BUDGET_KEYRING_BACKEND: backend },
    calls: () => readCallLog(log),
    get: (origin) => readStore()[keyOf(origin)],
    seed: (origin, secret) => writeFileSync(storePath, JSON.stringify({ ...readStore(), [keyOf(origin)]: secret })),
    storePath,
  };
}
