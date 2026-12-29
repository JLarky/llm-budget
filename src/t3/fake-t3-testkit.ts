import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { asJsonObject, parseJsonText, type JsonValue } from "../json-value.js";

/**
 * Test doubles for `llm-budget t3`: a T3-like HTTP + WebSocket server and a
 * fake `t3` CLI that logs its calls. Only used by command.test.ts.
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
  token: string;
  mode: FakeWsMode;
  config?: JsonValue;
}): Promise<FakeT3Server> {
  const sockets = new Set<Socket>();
  let upgrades = 0;
  const authorized = (header: string | undefined): boolean => header === `Bearer ${options.token}`;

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
                cause: { _tag: "Fail", error: { message: `config unavailable for Bearer ${options.token}` } },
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

/** Writes an executable fake `t3` into `dir` that mints `token` and logs each call. */
export function writeFakeT3Cli(dir: string, token: string): FakeT3Cli {
  const bin = join(dir, "t3.cjs");
  const log = join(dir, "t3-calls.log");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const command = args.slice(0, 3).join(" ");
if (command === "auth session issue") {
  process.stdout.write(JSON.stringify({ sessionId: ${JSON.stringify(FAKE_SESSION_ID)}, token: ${JSON.stringify(token)} }));
} else if (command === "auth session revoke") {
  process.stdout.write("Revoked.\\n");
} else {
  process.exit(2);
}
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return {
    bin,
    calls: () => {
      if (!existsSync(log)) return [];
      return readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const parsed = parseJsonText(line);
          return Array.isArray(parsed) ? parsed.map(String) : [];
        });
    },
  };
}
