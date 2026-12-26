import { canonical } from "./canonical.js";

const MIN_KEY = 32;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const encoder = new TextEncoder();

/**
 * Lowercase hex HMAC-SHA256 of `data` under `key`, as `payloadHash` wants it.
 * `key` must be at least 32 bytes and kept by you, so that short or guessable
 * content cannot be confirmed by hashing guesses. A string `data` is hashed as
 * UTF-8.
 */
export async function commitment(key: Uint8Array, data: Uint8Array | string): Promise<string> {
  if (!(key instanceof Uint8Array)) throw new TypeError("commitment: key must be a Uint8Array");
  if (key.length < MIN_KEY) throw new RangeError("commitment: key must be at least 32 bytes");
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("commitment: data must be a Uint8Array or a string");
  }
  const hmac = await crypto.subtle.importKey(
    "raw",
    copy(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, copy(bytes))));
}

/** `commitment(key, canonical(value))`: the same bytes in every Vitnum client. */
export function commitmentOf(key: Uint8Array, value: unknown): Promise<string> {
  return commitment(key, canonical(value));
}

/** 40 lowercase hex characters (160 bits) from a CSPRNG. */
export function newEventId(): string {
  return hex(crypto.getRandomValues(new Uint8Array(20)));
}

/** 26 characters of lowercase base32, 130 random bits. */
export function sourceId(): string {
  let bits = 0n;
  for (const b of crypto.getRandomValues(new Uint8Array(17))) bits = (bits << 8n) | BigInt(b);
  bits >>= 6n;
  let out = "";
  for (let i = 25; i >= 0; i--) out += BASE32.charAt(Number((bits >> BigInt(5 * i)) & 31n));
  return out;
}

/** An event id for a source's own events. */
export function ownEventId(): string {
  return `vitnum-${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
}

/** Uniform random 1..250. */
export function jitter(): number {
  const [n = 0] = crypto.getRandomValues(new Uint32Array(1));
  return 1 + (n % 250);
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

// Web Crypto wants an ArrayBuffer-backed view; a copy also covers views over
// a SharedArrayBuffer.
function copy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}
