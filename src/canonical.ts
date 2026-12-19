const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_DEPTH = 1000;
const encoder = new TextEncoder();

/**
 * RFC 8785 (JSON Canonicalization Scheme) text of `value`.
 *
 * Takes plain JSON data: `null`, booleans, finite numbers, BigInts within
 * +-(2^53 - 1), well-formed strings, arrays and plain objects. Object members
 * whose value is `undefined` are left out, as `JSON.stringify` does. Anything
 * else (NaN, Infinity, a larger BigInt, a lone surrogate, `undefined` outside
 * an object member, functions, symbols, Map, Date, class instances, Array
 * subclasses, cycles, nesting deeper than 1000) throws a `TypeError`. Plain
 * objects and arrays from another realm (a `vm` context, an iframe) are fine.
 */
export function canonicalText(value: unknown): string {
  return write(value, new Set());
}

/** RFC 8785 canonical JSON of `value` as UTF-8 bytes. See `canonicalText`. */
export function canonical(value: unknown): Uint8Array {
  return encoder.encode(canonicalText(value));
}

function write(value: unknown, parents: Set<object>): string {
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonical: numbers must be finite");
      return JSON.stringify(value);
    case "bigint":
      if (value > MAX_SAFE || value < -MAX_SAFE) {
        throw new TypeError("canonical: integer beyond 2^53 - 1");
      }
      return value.toString();
    case "string":
      return text(value);
    case "object":
      if (value === null) return "null";
      return nested(value, parents);
    default:
      throw new TypeError(`canonical: cannot encode ${typeof value}`);
  }
}

function nested(value: object, parents: Set<object>): string {
  if (parents.has(value)) throw new TypeError("canonical: cyclic value");
  if (parents.size >= MAX_DEPTH) throw new TypeError("canonical: nested deeper than 1000");
  parents.add(value);
  try {
    // Array.prototype is itself an array, in every realm; a subclass's is not.
    if (Array.isArray(value) && Array.isArray(Object.getPrototypeOf(value))) {
      // Array.from visits holes too, so a sparse array is refused like undefined.
      return `[${Array.from(value, (item) => write(item, parents)).join(",")}]`;
    }
    if (!plain(value)) throw new TypeError("canonical: only plain objects can be encoded");
    const record = value as Record<string, unknown>;
    const members: string[] = [];
    // Default sort compares UTF-16 code units, which is what RFC 8785 asks.
    for (const key of Object.keys(record).sort()) {
      const member = record[key];
      if (member !== undefined) members.push(`${text(key)}:${write(member, parents)}`);
    }
    return `{${members.join(",")}}`;
  } finally {
    parents.delete(value);
  }
}

// Object.prototype of any realm, or no prototype at all.
function plain(value: object): boolean {
  if (Array.isArray(value) || Object.prototype.toString.call(value) !== "[object Object]") {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === null) return true;
  if (Object.getPrototypeOf(proto) !== null) return false;
  const ctor = (proto as { constructor?: unknown }).constructor;
  return typeof ctor === "function" && ctor.name === "Object";
}

function text(value: string): string {
  if (!value.isWellFormed()) throw new TypeError("canonical: string holds a lone surrogate");
  return JSON.stringify(value);
}
