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
  /** Key and certificate (chain) per name: server, other, eku, chained. */
  certs: Record<"server" | "other" | "eku" | "chained", { key: string; cert: string }>;
}

// A throwaway CA and server certificates: `server` is valid for 127.0.0.1,
// `other` is for another name, `eku` is for client use only, and `chained`
// comes through an intermediate that is not a CA.
export function pki(): Pki {
  const dir = mkdtempSync(join(tmpdir(), "vitnum-pki-"));
  const at = (f: string) => join(dir, f);
  const ssl = (...args: string[]) => execFileSync("openssl", args, { stdio: "pipe" });
  const read = (f: string) => readFileSync(at(f), "utf8");
  const leaf = (name: string, ext: string, issuer: string) => {
    writeFileSync(at(`${name}.ext`), ext);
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
      at(`${issuer}.pem`),
      "-CAkey",
      at(`${issuer}.key`),
      "-CAcreateserial",
      "-out",
      at(`${name}.pem`),
      "-days",
      "2",
      "-extfile",
      at(`${name}.ext`),
    );
    return { key: read(`${name}.key`), cert: read(`${name}.pem`) };
  };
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
    const ip = "subjectAltName=IP:127.0.0.1,DNS:localhost\n";
    const server = leaf("server", ip, "ca");
    const other = leaf("other", "subjectAltName=DNS:other.example\n", "ca");
    const eku = leaf("eku", `${ip}extendedKeyUsage=clientAuth\n`, "ca");
    const notCa = leaf("notca", "basicConstraints=CA:FALSE\n", "ca");
    const chained = leaf("chained", ip, "notca");
    return {
      ca: read("ca.pem"),
      certs: { server, other, eku, chained: { key: chained.key, cert: chained.cert + notCa.cert } },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
