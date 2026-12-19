import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import { retryAfter, rfc3339 } from "../src/client.js";
import { jitter } from "../src/crypto.js";
import {
  canonical,
  canonicalText,
  commitment,
  commitmentOf,
  newEventId,
  VERSION,
} from "../src/index.js";

const key = new Uint8Array(32).fill(7);

describe("canonical", () => {
  it("leaves out undefined object members", () => {
    assert.equal(canonicalText({ b: undefined, a: 1 }), '{"a":1}');
  });

  it("writes -0 as 0 and keeps literals", () => {
    assert.equal(canonicalText([-0, true, false, null]), "[0,true,false,null]");
  });

  it("takes objects without a prototype", () => {
    const value = Object.create(null) as Record<string, unknown>;
    value.z = 1;
    value.a = [];
    assert.equal(canonicalText(value), '{"a":[],"z":1}');
  });

  it("allows the same object twice when it is not a cycle", () => {
    const shared = { x: 1 };
    assert.equal(canonicalText([shared, shared]), '[{"x":1},{"x":1}]');
  });

  it("refuses what is not plain JSON data", () => {
    class Thing {
      a = 1;
    }
    const cycle: unknown[] = [];
    cycle.push(cycle);
    const refused: unknown[] = [
      undefined,
      [undefined],
      new Array(2),
      () => 1,
      Symbol("s"),
      { f: () => 1 },
      new Date(0),
      new Map(),
      new Set(),
      new Thing(),
      new Uint8Array(1),
      cycle,
    ];
    for (const value of refused) assert.throws(() => canonical(value), TypeError);
  });
});

describe("canonical nesting and realms", () => {
  const nest = (depth: number) => {
    let value: unknown = [];
    for (let i = 1; i < depth; i++) value = i % 2 ? [value] : { a: value };
    return value;
  };

  it("takes 1000 levels and refuses 1001 or far more with a TypeError", () => {
    assert.ok(canonical(nest(1000)).length > 0);
    assert.throws(() => canonical(nest(1001)), TypeError);
    assert.throws(() => canonical(nest(20000)), TypeError);
  });

  it("takes plain objects and arrays from another realm", () => {
    assert.equal(
      canonicalText(vm.runInNewContext('({ b: [1, { c: null }], a: "x" })')),
      '{"a":"x","b":[1,{"c":null}]}',
    );
    assert.equal(canonicalText(vm.runInNewContext("JSON.parse('{\"a\":[1]}')")), '{"a":[1]}');
  });

  it("refuses Array subclasses and objects that only look plain", () => {
    class List extends Array {}
    for (const value of [
      List.from([1, 2]),
      Object.create(Object.create(null)),
      Math,
      new Number(1),
      vm.runInNewContext("new Map()"),
      vm.runInNewContext("new (class X {})()"),
    ]) {
      assert.throws(() => canonical(value), TypeError);
    }
  });

  it("ignores extra properties on an array and keeps an own __proto__ key", () => {
    assert.equal(canonicalText(Object.assign([1], { x: 2 })), "[1]");
    assert.equal(
      canonicalText(JSON.parse('{"__proto__":{"x":1},"a":1}')),
      '{"__proto__":{"x":1},"a":1}',
    );
  });
});

describe("retryAfter", () => {
  it("takes only digits, optionally surrounded by spaces", () => {
    assert.equal(retryAfter(" 2 "), 2000);
    assert.equal(retryAfter("0"), 0);
    for (const value of [null, "", " ", "+1", "-1", "1.5", "1s", "Wed, 21 Oct 2026 07:28:00 GMT"]) {
      assert.equal(retryAfter(value), 1000, String(value));
    }
  });
});

describe("commitment", () => {
  it("refuses a key shorter than 32 bytes", async () => {
    await assert.rejects(commitment(new Uint8Array(31), "x"), RangeError);
  });

  it("refuses keys and data of the wrong type", async () => {
    await assert.rejects(commitment("k".repeat(32) as unknown as Uint8Array, "x"), TypeError);
    await assert.rejects(commitment(key, 1 as unknown as string), TypeError);
  });

  it("hashes a string as UTF-8", async () => {
    assert.equal(
      await commitment(key, "åäö"),
      await commitment(key, new TextEncoder().encode("åäö")),
    );
  });

  it("commitmentOf refuses what canonical refuses", async () => {
    await assert.rejects(async () => commitmentOf(key, Number.NaN), TypeError);
  });

  it("is lowercase hex of 64 digits", async () => {
    assert.match(await commitmentOf(key, { a: 1 }), /^[0-9a-f]{64}$/);
  });
});

describe("newEventId", () => {
  it("is 40 lowercase hex digits and random", () => {
    const ids = new Set(Array.from({ length: 100 }, newEventId));
    assert.equal(ids.size, 100);
    for (const id of ids) assert.match(id, /^[0-9a-f]{40}$/);
  });
});

describe("jitter", () => {
  it("stays within 1..250", () => {
    for (let i = 0; i < 2000; i++) {
      const j = jitter();
      assert.ok(Number.isInteger(j) && j >= 1 && j <= 250);
    }
  });
});

describe("rfc3339", () => {
  it("writes a Date with microseconds as ms + 000", () => {
    assert.equal(
      rfc3339(new Date(Date.UTC(2026, 11, 19, 14, 11, 49, 123))),
      "2026-12-19T14:11:49.123000Z",
    );
  });

  it("sends a string as it is", () => {
    assert.equal(rfc3339("2026-12-19T14:11:49+01:00"), "2026-12-19T14:11:49+01:00");
  });

  it("handles times before the epoch", () => {
    assert.equal(rfc3339({ unixMicros: -1n }), "1969-12-31T23:59:59.999999Z");
    assert.equal(rfc3339({ unixMicros: -1000 }), "1969-12-31T23:59:59.999000Z");
  });

  it("refuses what it cannot write", () => {
    const refused: unknown[] = [
      new Date(Number.NaN),
      { unixMicros: 1.5 },
      { unixMicros: "1" },
      {},
      null,
      1797689509123456,
      { unixMicros: 253402300800000000n },
      { unixMicros: -62167219200000001n },
    ];
    for (const at of refused) assert.throws(() => rfc3339(at as Date), TypeError);
  });

  it("accepts the edges of years 0000 and 9999", () => {
    assert.equal(rfc3339({ unixMicros: -62167219200000000n }), "0000-01-01T00:00:00.000000Z");
    assert.equal(rfc3339({ unixMicros: 253402300799999999n }), "9999-12-31T23:59:59.999999Z");
  });
});

describe("package", () => {
  it("VERSION matches package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    assert.equal(VERSION, pkg.version);
  });
});
