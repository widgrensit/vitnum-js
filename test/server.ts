import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

export type Handler = (req: Seen, res: ServerResponse, n: number) => void;

export interface Running {
  url: string;
  seen: Seen[];
  connections: number;
  close(): Promise<void>;
}

export const KEY = "vtn_test_0123456789abcdef";

export function start(handler: Handler, tls?: { key: string; cert: string }): Promise<Running> {
  const seen: Seen[] = [];
  const listener = (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const entry = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      seen.push(entry);
      handler(entry, res, seen.length);
    });
  };
  const server: Server = tls ? createTlsServer(tls, listener) : createServer(listener);
  const running: Running = {
    url: "",
    seen,
    connections: 0,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  server.on("connection", () => {
    running.connections++;
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      running.url = `${tls ? "https" : "http"}://127.0.0.1:${port}`;
      resolve(running);
    });
  });
}

export function reply(
  res: ServerResponse,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): void {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
}

export const RECEIPT = { event_id: "e-1", sequence_num: 7, event_hash: "ab".repeat(32) };

export interface Pki {
  ca: string;
  key: string;
  cert: string;
  otherKey: string;
  otherCert: string;
}

// A throwaway CA, a server certificate for 127.0.0.1 and one for another name.
export function pki(): Pki {
  const dir = mkdtempSync(join(tmpdir(), "vitnum-pki-"));
  const at = (f: string) => join(dir, f);
  const ssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
  try {
    ssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      at("ca.key"),
      "-out",
      at("ca.pem"),
      "-days",
      "2",
      "-subj",
      "/CN=vitnum test CA",
    );
    for (const [name, san] of [
      ["server", "IP:127.0.0.1,DNS:localhost"],
      ["other", "DNS:other.example"],
    ]) {
      writeFileSync(at(`${name}.ext`), `subjectAltName=${san}\n`);
      ssl(
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        at(`${name}.key`),
        "-out",
        at(`${name}.csr`),
        "-subj",
        `/CN=${name}`,
      );
      ssl(
        "x509",
        "-req",
        "-in",
        at(`${name}.csr`),
        "-CA",
        at("ca.pem"),
        "-CAkey",
        at("ca.key"),
        "-CAcreateserial",
        "-out",
        at(`${name}.pem`),
        "-days",
        "2",
        "-extfile",
        at(`${name}.ext`),
      );
    }
    const read = (f: string) => readFileSync(at(f), "utf8");
    return {
      ca: read("ca.pem"),
      key: read("server.key"),
      cert: read("server.pem"),
      otherKey: read("other.key"),
      otherCert: read("other.pem"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
