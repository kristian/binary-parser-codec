import { Parser } from "../lib/binary_parser";

const reverse = <T extends Uint8Array>(b: T): T =>
  b.map((_, i) => b[b.length - i - 1]) as T;
const bytes = (...values: number[]) => Uint8Array.from(values);

describe("Composite serialization", () => {
  it("handles a nested packed field, inverse booleans and partial-byte padding", () => {
    const p = new Parser()
      .bit3("kind")
      .nest("sub", {
        type: new Parser()
          .bit1("on", { formatter: Boolean, encoder: Number })
          .bit4("size"),
      })
      .bit2("end");
    const value = { kind: 5, sub: { on: true, size: 9 }, end: 2 };
    expect(p.serialize(value)).toEqual(bytes(0xb9, 0x80));
    expect(p.parse(p.serialize(value))).toEqual(value);
    const covered = new Parser().uint8("raw").seek(-1).skipBits(5).bit3("n");
    expect(covered.serialize({ raw: 0xd3, n: 3 })).toEqual(bytes(0xd3));
    const skipped = new Parser().bit2("a").skipBits(6, { encoder: () => 42 });
    expect(skipped.serialize({ a: 3 })).toEqual(bytes(0xea));
    expect(() => skipped.serialize({ a: -1 })).toThrow();
    const le = new Parser()
      .endianness("little")
      .bit4("a")
      .bit12("b")
      .bit32("c");
    const wire = bytes(0xab, 0xcd, 0xff, 0xff, 0xff, 0xff);
    expect(le.parse(wire)).toEqual({ a: 13, b: 0xabc, c: 0xffffffff });
    expect(le.serialize(le.parse(wire))).toEqual(wire);
  });

  it("handles text lengths, byte encodings and explicit legacy bytes", () => {
    for (const [encoding, value, wire] of [
      ["utf8", "é", bytes(0xc3, 0xa9)],
      ["utf-16be", "猫", bytes(0x73, 0x2b)],
      ["binary", "ÿ", bytes(255)],
      ["hex", "0aff", bytes(10, 255)],
      ["base64", "+/8=", bytes(251, 255)],
      ["base64url", "-_8", bytes(251, 255)],
      ["windows-1252", "€", bytes(128)],
    ] as const) {
      const p = new Parser().string("s", { encoding, length: wire.length });
      expect(p.serialize({ s: value })).toEqual(wire);
      expect(p.parse(wire)).toEqual({ s: value });
    }
    const p = new Parser()
      .string("a", { length: 4, stripNull: true })
      .string("b", { length: 3, zeroTerminated: true })
      .string("c", { zeroTerminated: true })
      .string("d", { greedy: true });
    const v = { a: "a", b: "x", c: "", d: "yz" };
    const wire = bytes(97, 0, 0, 0, 120, 0, 0, 121, 122);
    expect(p.serialize(v)).toEqual(wire);
    expect(p.parse(wire)).toEqual(v);
    const legacy = new Parser().string("s", {
      encoding: "shift_jis",
      length: 2,
      encoder: () => bytes(0x82, 0xa0),
    });
    expect(legacy.parse(legacy.serialize({ s: "あ" })).s).toBe("あ");
    expect(() => p.serialize({ ...v, b: "xxxx" })).toThrow();
    expect(() =>
      new Parser()
        .string("s", { encoding: "hex", greedy: true })
        .serialize({ s: "a" }),
    ).toThrow();
  });

  it("resolves aliases, flattened choices, constructor instances, recursion and parent contexts", () => {
    class Entry {
      n = 1;
    }
    const leaf = new Parser()
      .namely("SerLeaf")
      .create(Entry)
      .uint8("n", {
        encoder(v) {
          expect(this.$root.tag).toBe(7);
          return v;
        },
      })
      .array("data", { length: "n", type: "uint8" });
    const recursive = new Parser()
      .namely("SerRecursive")
      .uint8("next")
      .choice({
        tag: "next",
        choices: {
          0: new Parser(),
          1: new Parser().nest("child", { type: "SerRecursive" }),
        },
      });
    const p = new Parser()
      .useContextVars()
      .uint8("tag")
      .choice({
        tag: "tag",
        choices: {
          7: new Parser().array("entries", {
            type: "SerLeaf",
            length: 2,
            encoder(v) {
              return v.map((n: number, i: number) => ({
                n,
                data: Array.from({ length: n }, () => i),
              }));
            },
            formatter: (items) => items.map((x: Entry) => x.n),
          }),
        },
      })
      .nest("tree", { type: recursive });
    const v = {
      tag: 7,
      entries: [1, 2],
      tree: { next: 1, child: { next: 0 } },
    };
    const wire = bytes(7, 1, 0, 2, 1, 1, 1, 0);
    expect(p.serialize(v)).toEqual(wire);
    expect(p.parse(wire)).toEqual(v);
    expect(() => p.serialize({ ...v, tag: 8 })).toThrow(/choice/);
    expect(leaf.parse(bytes(1, 3))).toBeInstanceOf(Entry);
    const item = new Parser().uint8("n", {
      encoder(n) {
        return n + this.$index + this.$parent.base;
      },
    });
    const indexed = new Parser()
      .useContextVars()
      .uint8("base")
      .array("items", { type: item, length: 2 });
    expect(indexed.serialize({ base: 2, items: [{ n: 1 }, { n: 1 }] })).toEqual(
      bytes(2, 3, 4),
    );
  });

  it("checks read boundaries, keyed order, byte counts and EOF lookahead", () => {
    const p = new Parser()
      .buffer("all", { readUntil: "eof", clone: true })
      .buffer("head", { readUntil: (n, tail) => n === 0 && tail.length === 3 })
      .uint8("stop")
      .array("body", {
        type: "uint8",
        readUntil: (n, tail) => n === 9 && tail.length === 0,
      });
    const wire = bytes(1, 2, 0, 8, 9);
    expect(p.serialize(p.parse(wire))).toEqual(wire);
    expect(() => p.serialize({ ...p.parse(wire), head: bytes(1) })).toThrow();
    const keyed = new Parser().array("entries", {
      key: "k",
      type: new Parser().uint8("k"),
      lengthInBytes: 2,
    });
    expect(keyed.serialize({ entries: [{ k: 5 }, { k: 2 }] })).toEqual(
      bytes(5, 2),
    );
    expect(() =>
      keyed.serialize({ entries: { 2: { k: 2 }, 5: { k: 5 } } }),
    ).toThrow(/ordered/);
    expect(() => keyed.serialize({ entries: [{ k: 1 }] })).toThrow(/length/);
    const eof = new Parser().array("items", {
      readUntil: "eof",
      type: "uint8",
    });
    expect(eof.serialize({ items: [] })).toEqual(bytes());
  });

  it("serializes unboxed results and makes nested offsets available to later fields", () => {
    const scalar = new Parser().uint8("");
    expect(scalar.parse(bytes(73))).toBe(73);
    expect(scalar.serialize(73)).toEqual(bytes(73));
    const flattened = new Parser().nest({
      type: new Parser().uint16be("n"),
      formatter: (v) => v.n,
      encoder: (n) => ({ n }),
    });
    expect(flattened.serialize(0x1234)).toEqual(bytes(18, 52));
    expect(flattened.parse(bytes(18, 52))).toBe(0x1234);
    const p = new Parser()
      .uint8("a")
      .nest("h", { type: new Parser().saveOffset("pos") })
      .buffer("b", { length: "h.pos" });
    const v = { a: 3, h: Object.freeze({}), b: bytes(5) };
    expect(p.serialize(v)).toEqual(bytes(3, 5));
    expect(Object.keys(v.h)).toEqual([]);
  });

  it("validates lookahead with the parsed prefix of a predicate array", () => {
    const p = new Parser()
      .array("list", {
        type: "uint8",
        readUntil(this: { list: number[] }, value, tail) {
          return this.list.length === 2 && value === 7 && tail[0] === 9;
        },
      })
      .uint8("end");
    const wire = bytes(1, 7, 9);
    expect(p.serialize(p.parse(wire))).toEqual(wire);
    expect(() => p.serialize({ list: [1, 7], end: 8 })).toThrow(/readUntil/);
  });

  it("makes array offsets visible without modifying records and accepts non-enumerable fields", () => {
    const entry = new Parser().saveOffset("start").uint8("value");
    const p = new Parser()
      .uint8("tag")
      .array("items", {
        length: 1,
        type: entry,
        assert(items) {
          return Array.isArray(items) && items[0].start === 1;
        },
      })
      .buffer("tail", {
        length(this: { items: { start: number }[] }) {
          return this.items[0].start;
        },
      });
    const original = Object.freeze(
      Object.defineProperty({}, "value", { value: 7 }),
    );
    expect(p.serialize({ tag: 3, items: [original], tail: bytes(9) })).toEqual(
      bytes(3, 7, 9),
    );
    expect("start" in original).toBe(false);
  });

  it("covers all packed widths and the upstream cross-word placement", () => {
    for (let width = 1; width <= 32; width++) {
      const p = new Parser();
      p[`bit${width}` as "bit1"]("value");
      const wire = new Uint8Array(Math.ceil(width / 8)).fill(255);
      wire[wire.length - 1] <<= (8 - (width % 8)) % 8;
      expect(p.serialize({ value: 2 ** width - 1 })).toEqual(wire);
      expect(p.parse(wire).value).toBe(2 ** width - 1);
    }
    const p = new Parser().bit1("a").bit24("b").bit4("c").bit2("d").bit9("e");
    const v = { a: 1, b: 0xaaaaaa, c: 15, d: 1, e: 422 };
    const wire = bytes(0xd5, 0x55, 0x55, 0x7b, 0xa6);
    expect(p.serialize(v)).toEqual(wire);
    expect(p.parse(wire)).toEqual(v);
  });

  it("closes nested callback contexts and isolates inverse records from the caller", () => {
    const child = new Parser().saveOffset("at").uint8("n");
    const p = new Parser()
      .useContextVars()
      .nest("a", { type: child })
      .nest({
        type: child,
        encoder() {
          return this.b;
        },
      })
      .uint8("last", {
        encoder(n) {
          expect(this.a.$parent).toBeUndefined();
          expect(this.a.$root).toBeUndefined();
          return n;
        },
      });
    const b = Object.freeze({ n: 4 });
    expect(p.serialize({ a: { n: 3 }, b, last: 5 })).toEqual(bytes(3, 4, 5));
    expect("at" in b).toBe(false);
  });

  it("writes nested wrappers and restored pointer positions, checking their inverse", () => {
    const child = new Parser().uint16be("n");
    const p = new Parser()
      .pointer("shadow", { offset: 1, type: "uint16be" })
      .uint8("tag")
      .wrapped("value", {
        length: 2,
        type: child,
        wrapper: reverse,
        unwrapper: reverse,
      });
    const v = { tag: 2, shadow: 0x3412, value: { n: 0x1234 } };
    expect(p.parse(bytes(2, 52, 18))).toEqual(v);
    expect(p.serialize(v)).toEqual(bytes(2, 52, 18));
    expect(() => p.serialize({ ...v, shadow: 0 })).toThrow(/Conflicting/);
    expect(() =>
      new Parser()
        .wrapped({ type: child, length: 2, wrapper: reverse })
        .serialize({ n: 1 }),
    ).toThrow(/unwrapper/);
  });
});

describe("Serialization contexts and generated field boundaries", () => {
  it("uses encoded counts and tags in subsequent fields, and preserves formatted values", () => {
    const p = new Parser()
      .uint8("n", { encoder: () => 2 })
      .buffer("data", { length: "n" })
      .bit8("tag", { encoder: () => 7 })
      .choice("item", { tag: "tag", choices: { 7: "uint8" } })
      .uint8("scaled", {
        encoder: (n) => n / 10,
        formatter: (n) => n * 10,
        assert(this: { scaled: number }, n) {
          return this.scaled === n;
        },
      })
      .uint8("last", {
        encoder() {
          return this.scaled;
        },
      });
    const value = { data: bytes(4, 5), item: 6, scaled: 50 };
    expect(p.serialize(value)).toEqual(bytes(2, 4, 5, 7, 6, 5, 50));
    expect(() => p.serialize({ ...value, n: 3, data: bytes(1, 2, 3) })).toThrow(
      /length/,
    );
    expect(p.parse(p.serialize(value))).toMatchObject(value);
    expect(value).not.toHaveProperty("n");
  });

  it("uses completed records and wire floats for predicates and aggregate assertions", () => {
    const p = new Parser()
      .array("rows", {
        type: new Parser().saveOffset("at").uint8("x"),
        readUntil(this: { rows: unknown[] }, row) {
          return row.at === 1 && this.rows.length === 2;
        },
        encoder: (xs) => xs.map((x: number) => ({ x })),
        formatter: (rows) => rows.map((row: { x: number }) => row.x),
        assert(this: { rows: unknown[] }, rows) {
          return Array.isArray(rows) && rows[1].at === 1 && this.rows === rows;
        },
      })
      .array("samples", {
        type: "floatbe",
        readUntil(x) {
          return x === Math.fround(0.1);
        },
      });
    const value = { rows: [3, 4], samples: [0.1] };
    const wire = bytes(3, 4, 0x3d, 0xcc, 0xcc, 0xcd);
    expect(p.serialize(value)).toEqual(wire);
    expect(p.parse(wire)).toEqual({
      rows: [3, 4],
      samples: [Math.fround(0.1)],
    });
  });

  it("keeps the decoded choice result visible to later callbacks", () => {
    const p = new Parser()
      .choice("header", {
        tag: () => 1,
        choices: { 1: new Parser().saveOffset("at").uint8("n") },
        encoder: (n) => ({ n }),
      })
      .uint8("tail", {
        encoder() {
          return this.header.n + this.header.at;
        },
      });
    expect(p.serialize({ header: 7 })).toEqual(bytes(7, 7));
    const scalar = new Parser()
      .choice("x", {
        tag: () => 1,
        choices: { 1: "floatbe" },
      })
      .uint8("value", {
        encoder() {
          return Number(this.x === Math.fround(0.1));
        },
      });
    expect(scalar.serialize({ x: 0.1 })).toEqual(
      bytes(0x3d, 0xcc, 0xcc, 0xcd, 1),
    );
  });

  it("uses generated keyed entry values and requires object keys to match", () => {
    const p = new Parser().array("rows", {
      length: 1,
      key: "k",
      type: new Parser().uint8("k", { encoder: () => 7 }),
    });
    expect(p.serialize({ rows: [{}] })).toEqual(bytes(7));
    expect(p.serialize({ rows: { 7: {} } })).toEqual(bytes(7));
    expect(() => p.serialize({ rows: { 6: {} } })).toThrow(/inconsistent key/);
  });

  it("accepts unboxed values through a flattened child, choice, pointer and offset", () => {
    const child = new Parser().uint8("");
    for (const schema of [
      new Parser().nest({ type: child }),
      new Parser().choice({ tag: () => 1, choices: { 1: child } }),
      new Parser().pointer("", { offset: 0, type: "uint8" }),
    ]) {
      expect(schema.serialize(5)).toEqual(bytes(5));
      expect(schema.parse(bytes(5))).toBe(5);
    }
    const offset = new Parser().saveOffset("");
    expect(offset.serialize(0)).toEqual(bytes());
    expect(offset.parse(bytes())).toBe(0);
  });

  it("propagates unboxed encoder results through embedded and aliased records", () => {
    const item = new Parser()
      .namely("UnboxedCount")
      .uint8("", { encoder: (n) => n * 2 });
    for (const type of [item, "UnboxedCount"]) {
      const p = new Parser()
        .nest("n", { type })
        .buffer("data", { length: "n" })
        .array("tail", { type, readUntil: (x) => x === 6 });
      const wire = bytes(2, 10, 11, 4, 6);
      expect(p.serialize({ n: 1, data: bytes(10, 11), tail: [2, 3] })).toEqual(
        wire,
      );
      expect(p.parse(wire)).toEqual({
        n: 2,
        data: bytes(10, 11),
        tail: [4, 6],
      });
    }
  });

  it("rejects invalid metadata and bit runs the reader never flushes", () => {
    const p = new Parser().uint8("n").buffer("bytes", { length: {} as number });
    expect(() => p.compileSerializer()).toThrow(/reference/);
    const choices = { "1.5": "uint8" };
    expect(() =>
      new Parser().choice("x", { tag: () => 1, choices }).compileSerializer(),
    ).toThrow(/choice key/);
    const bits = new Parser().bit2("n").nest({ type: new Parser() });
    expect(() => bits.serialize({ n: 1 })).toThrow(/packed/);
    const array = new Parser()
      .array("entries", { length: 1, type: bits })
      .bit2("x");
    expect(() => array.compileSerializer()).toThrow(/packed/);
  });

  it("exposes a formatted array's prefix during child writes", () => {
    const item = new Parser().uint8("x", {
      encoder(n) {
        return n + this.$parent.xs.length;
      },
    });
    const p = new Parser()
      .useContextVars()
      .array("xs", {
        type: item,
        length: 2,
        encoder: (xs) => xs.map((x: number) => ({ x })),
        formatter: (rows) =>
          rows.map((row: { x: number }, i: number) => row.x - i),
      })
      .uint8("tail", {
        encoder() {
          return this.xs[1];
        },
      });
    const wire = bytes(2, 4, 3);
    expect(p.serialize({ xs: [2, 3] })).toEqual(wire);
    expect(p.parse(wire)).toEqual({ xs: [2, 3], tail: 3 });
    const noProgress = new Parser().array("xs", {
      type: new Parser(),
      readUntil: () => true,
      lengthInBytes: 0,
    });
    expect(() => noProgress.serialize({ xs: [{}] })).toThrow(/consume/);
  });

  it("checks nested lookahead through the active formatted child and its root", () => {
    const child = new Parser()
      .array("list", {
        type: "uint8",
        readUntil(this: any, _n, tail) {
          return (
            this.$root.child === this &&
            this.$root.child.list.length === 2 &&
            tail[0] === 9
          );
        },
      })
      .uint8("end", {
        encoder(n) {
          expect(this.$root.child.list).toEqual([3, 9]);
          return n;
        },
      });
    const p = new Parser()
      .useContextVars()
      .nest("child", {
        type: child,
        formatter: (c) => c.list,
        encoder: (list) => ({ list, end: 9 }),
      })
      .uint8("last", {
        encoder() {
          return this.child.length;
        },
      });
    const wire = bytes(3, 9, 9, 2);
    expect(p.serialize({ child: [3, 9] })).toEqual(wire);
    expect(p.parse(wire)).toEqual({ child: [3, 9], last: 2 });
  });

  it("retains enclosing list and keyed collection prefixes during buffer lookahead", () => {
    const item = new Parser()
      .uint8("k")
      .buffer("body", {
        readUntil(this: any, n, tail) {
          return (
            n === 0 &&
            tail[0] === 0 &&
            Object.keys(this.$root.groups).length === this.$index
          );
        },
      })
      .uint8("end");
    for (const key of [undefined, "k"]) {
      const p = new Parser()
        .useContextVars()
        .array("groups", { length: 2, key, type: item });
      const groups = [
        { k: 2, body: bytes(6), end: 0 },
        { k: 1, body: bytes(7), end: 0 },
      ];
      const wire = bytes(2, 6, 0, 1, 7, 0);
      expect(p.serialize({ groups })).toEqual(wire);
      expect(p.parse(wire).groups).toEqual(
        key ? { 2: groups[0], 1: groups[1] } : groups,
      );
    }
  });
});
