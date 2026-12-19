import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { inspect } from "node:util";
import { Client, type ClientOptions } from "../src/index.js";
import { KEY } from "./server.js";

const make = (options: Partial<ClientOptions>) =>
  new Client({ url: "https://h.example", key: KEY, ...options });

describe("url", () => {
  const accepted: [string, string][] = [
    ["https://h.example", "https://h.example"],
    ["https://h.example/", "https://h.example"],
    ["https://h.example///", "https://h.example"],
    ["https://h.example:8443/base/", "https://h.example:8443/base"],
    ["https://h.example/a/b", "https://h.example/a/b"],
    ["HTTPS://H.example", "https://h.example"],
    ["http://localhost:4000", "http://localhost:4000"],
    ["http://127.0.0.1:4000/", "http://127.0.0.1:4000"],
    ["http://[::1]:4000", "http://[::1]:4000"],
  ];
  for (const [url, base] of accepted) {
    it(`accepts ${url}`, () => assert.equal(make({ url }).url, base));
  }

  const refused: unknown[] = [
    "http://h.example",
    "http://127.0.0.2",
    "http://localhost.h.example",
    "ftp://h.example",
    "https:h.example",
    "h.example",
    "https://",
    "https://user:pw@h.example",
    "https://user@h.example",
    "https://@h.example",
    "https://h.example?x=1",
    "https://h.example/?",
    "https://h.example#f",
    "https://h.example/#",
    "",
    undefined,
    42,
  ];
  for (const url of refused) {
    it(`refuses ${String(url)}`, () =>
      assert.throws(() => make({ url: url as string }), TypeError));
  }
});

describe("key", () => {
  afterEach(() => {
    delete process.env.VITNUM_KEY;
    delete process.env.OTHER_KEY;
  });

  it("takes a literal key", () => {
    assert.equal(make({}).keyEnv, undefined);
  });

  it("refuses bad literal keys", () => {
    for (const key of ["", "abc_123", "VTN_abc", "vtn_a b", "vtn_å", "vtn_\u007f", "vtn_\n", 42]) {
      assert.throws(() => make({ key: key as string }), TypeError);
    }
  });

  it("reads VITNUM_KEY by default", () => {
    process.env.VITNUM_KEY = KEY;
    assert.equal(new Client({ url: "https://h.example" }).keyEnv, "VITNUM_KEY");
  });

  it("reads a named variable", () => {
    process.env.OTHER_KEY = KEY;
    assert.equal(new Client({ url: "https://h.example", keyEnv: "OTHER_KEY" }).keyEnv, "OTHER_KEY");
  });

  it("refuses a missing or invalid env key when made", () => {
    assert.throws(() => new Client({ url: "https://h.example" }), TypeError);
    process.env.VITNUM_KEY = "vtn_ä";
    assert.throws(() => new Client({ url: "https://h.example" }), TypeError);
    process.env.VITNUM_KEY = "nope";
    assert.throws(() => new Client({ url: "https://h.example" }), TypeError);
  });

  it("refuses key and keyEnv together, and a bad keyEnv", () => {
    process.env.VITNUM_KEY = KEY;
    assert.throws(() => make({ keyEnv: "VITNUM_KEY" }), TypeError);
    for (const keyEnv of ["", 1, null]) {
      assert.throws(
        () => new Client({ url: "https://h.example", keyEnv: keyEnv as string }),
        TypeError,
      );
    }
  });

  it("refuses an env key when there is no process", () => {
    const saved = globalThis.process;
    Object.defineProperty(globalThis, "process", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      assert.throws(() => new Client({ url: "https://h.example" }), TypeError);
      assert.ok(new Client({ url: "https://h.example", key: KEY }));
    } finally {
      Object.defineProperty(globalThis, "process", {
        value: saved,
        configurable: true,
        writable: true,
      });
    }
  });

  it("never prints the key", () => {
    const client = make({});
    for (const text of [
      JSON.stringify(client),
      inspect(client, { showHidden: true, depth: null, getters: true }),
      String(client),
      `${client}`,
      Object.keys(client).join(),
      Object.getOwnPropertyNames(client).join(),
    ]) {
      assert.ok(!text.includes(KEY), text);
      assert.ok(!text.includes("vtn_"), text);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(client)), {
      url: "https://h.example",
      timeout: 5000,
      attempts: 3,
      deadline: 10000,
    });
  });
});

describe("numbers", () => {
  for (const name of ["timeout", "attempts", "deadline"] as const) {
    it(`refuses a ${name} that is not a positive integer`, () => {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
        assert.throws(() => make({ [name]: value as number }), TypeError);
      }
      assert.equal(make({ [name]: 1 })[name], 1);
    });
  }

  it("refuses a timeout or deadline beyond what a timer can hold", () => {
    for (const name of ["timeout", "deadline"] as const) {
      assert.equal(make({ [name]: 2147483647 })[name], 2147483647);
      assert.throws(() => make({ [name]: 2147483648 }), TypeError);
      assert.throws(() => make({ [name]: 2 ** 53 - 1 }), TypeError);
    }
    assert.equal(make({ attempts: 2 ** 53 - 1 }).attempts, 2 ** 53 - 1);
  });

  it("has the documented defaults", () => {
    const client = make({});
    assert.deepEqual([client.timeout, client.attempts, client.deadline], [5000, 3, 10000]);
  });
});

describe("other options", () => {
  it("refuses a fetch that is not a function and options that are not an object", () => {
    assert.throws(() => make({ fetch: "x" as unknown as typeof fetch }), TypeError);
    assert.throws(() => new Client(null as unknown as ClientOptions), TypeError);
  });

  it("refuses to be made without any fetch", () => {
    const saved = globalThis.fetch;
    Object.defineProperty(globalThis, "fetch", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      assert.throws(() => make({}), TypeError);
    } finally {
      Object.defineProperty(globalThis, "fetch", {
        value: saved,
        configurable: true,
        writable: true,
      });
    }
  });
});
