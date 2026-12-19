import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { rfc3339 } from "../src/client.js";
import { canonical, canonicalText, commitment, commitmentOf } from "../src/index.js";

interface Vectors {
  jcs_commitment_key_hex: string;
  jcs: { input: string; canonical: string; commitment: string }[];
  jcs_must_refuse: string[];
  hmac_sha256: { key_hex: string; data: string; hex: string }[];
  rfc3339: { unix_micros: number; text: string }[];
  jcs_depth: { max_containers: number; accepted: string[]; refused: string[] };
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL("../../testdata/vectors.json", import.meta.url), "utf8"),
);
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
const key = bytes(vectors.jcs_commitment_key_hex);

describe("jcs vectors", () => {
  for (const [i, v] of vectors.jcs.entries()) {
    it(`vector ${i}`, async () => {
      const value: unknown = JSON.parse(v.input);
      assert.equal(canonicalText(value), v.canonical);
      assert.deepEqual(canonical(value), new TextEncoder().encode(v.canonical));
      assert.equal(await commitment(key, canonical(value)), v.commitment);
      assert.equal(await commitment(key, v.canonical), v.commitment);
      assert.equal(await commitmentOf(key, value), v.commitment);
    });
  }
});

describe("jcs must refuse", () => {
  assert.equal(vectors.jcs_must_refuse.length, 4);

  it("NaN, Infinity and -Infinity", () => {
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => canonical({ n }), TypeError);
      assert.throws(() => canonical([n]), TypeError);
    }
  });

  it("a BigInt above 2^53 - 1 in magnitude", () => {
    assert.throws(() => canonical(9007199254740992n), TypeError);
    assert.throws(() => canonical(-9007199254740992n), TypeError);
    assert.throws(() => canonical({ a: 2n ** 64n }), TypeError);
    assert.equal(
      canonicalText([9007199254740991n, -9007199254740991n]),
      "[9007199254740991,-9007199254740991]",
    );
    assert.equal(canonicalText(2 ** 60), "1152921504606847000");
  });

  it("an unpaired surrogate in a string or a key", () => {
    assert.throws(() => canonical("a\ud800"), TypeError);
    assert.throws(() => canonical(["\udc00"]), TypeError);
    assert.throws(() => canonical({ "\ud83d": 1 }), TypeError);
    assert.throws(() => canonical(JSON.parse('{"a":"\\ud800"}')), TypeError);
  });

  // A JS object cannot hold two equal keys: JSON.parse keeps the last one, and
  // canonical only takes values, never JSON text. A Map, the one structure
  // that could carry such keys in other forms, is refused.
  it("an object with two equal keys cannot reach canonical", () => {
    assert.equal(canonicalText(JSON.parse('{"a":1,"a":2}')), '{"a":2}');
    assert.throws(() => canonical(new Map([["a", 1]])), TypeError);
  });
});

describe("hmac vectors", () => {
  for (const [i, v] of vectors.hmac_sha256.entries()) {
    it(`vector ${i}`, async () => {
      assert.equal(await commitment(bytes(v.key_hex), v.data), v.hex);
      assert.equal(await commitment(bytes(v.key_hex), new TextEncoder().encode(v.data)), v.hex);
    });
  }
});

describe("jcs depth vectors", () => {
  const { max_containers: max, accepted, refused } = vectors.jcs_depth;
  const arrays = (n: number, inner: unknown): unknown => {
    let value = inner;
    for (let i = 0; i < n; i++) value = [value];
    return value;
  };
  const objects = (n: number, inner: unknown): unknown => {
    let value = inner;
    for (let i = 0; i < n; i++) value = { a: value };
    return value;
  };

  it("has the cases this test builds", () => {
    assert.equal(max, 1000);
    assert.equal(accepted.length, 3);
    assert.equal(refused.length, 2);
  });

  it(`accepts ${max} containers around a value`, () => {
    assert.equal(canonicalText(arrays(max, 1)), `${"[".repeat(max)}1${"]".repeat(max)}`);
    assert.equal(canonicalText(objects(max, 1)), `${'{"a":'.repeat(max)}1${"}".repeat(max)}`);
    assert.deepEqual(
      canonical(arrays(max - 1, [])),
      new TextEncoder().encode(`${"[".repeat(max)}${"]".repeat(max)}`),
    );
  });

  it(`refuses ${max + 1} arrays or objects with a TypeError`, () => {
    assert.throws(() => canonical(arrays(max + 1, 1)), TypeError);
    assert.throws(() => canonical(objects(max + 1, 1)), TypeError);
    assert.throws(() => canonical(arrays(max, [])), TypeError);
  });
});

describe("rfc3339 vectors", () => {
  for (const v of vectors.rfc3339) {
    it(`${v.unix_micros}`, () => {
      assert.equal(rfc3339({ unixMicros: BigInt(v.unix_micros) }), v.text);
      assert.equal(rfc3339({ unixMicros: v.unix_micros }), v.text);
    });
  }
});
