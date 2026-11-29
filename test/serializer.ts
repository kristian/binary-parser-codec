import { Parser } from "../lib/binary_parser";

const bytes = (...values: number[]) => Uint8Array.from(values);

describe("Generated serializer", () => {
  it("recompiles a reused child schema independently in each direction", () => {
    const child = new Parser().uint8("first");
    const record = new Parser().nest("left", { type: child }).nest("right", {
      type: child,
    });
    const input = { left: { first: 1, last: 2 }, right: { first: 3, last: 4 } };
    const oldBytes = bytes(1, 3);
    const newBytes = bytes(1, 2, 3, 4);
    const originalReader = record.parse(oldBytes);
    expect(record.serialize(input)).toEqual(oldBytes);

    child.uint8("last");
    record.getSerializerCode();
    expect(record.serialize(input)).toEqual(oldBytes);
    record.compileSerializer();
    expect(record.serialize(input)).toEqual(newBytes);
    expect(record.parse(oldBytes)).toEqual(originalReader);
    record.compile();
    expect(record.parse(newBytes)).toEqual(input);
    expect(child.serialize(input.right)).toEqual(bytes(3, 4));
  });

  it("caches each direction independently and preserves closure and this", () => {
    for (const parseFirst of [true, false]) {
      let calls = 0;
      const factor = 10;
      const parser = Parser.start()
        .uint8("tag")
        .uint8("value", {
          formatter: (v) => v * factor,
          encoder(v) {
            calls++;
            expect(this.tag).toBe(1);
            return v / factor;
          },
          assert: 5,
        });
      const value = Object.freeze({ tag: 1, value: 50 });
      const wire = bytes(1, 5);
      if (parseFirst) expect(parser.parse(wire)).toEqual(value);
      expect(calls).toBe(0);
      expect(Object.hasOwn(parser, "compiledSerializer")).toBe(false);
      expect(parser.serialize(value)).toEqual(wire);
      expect(parser.parse(wire)).toEqual(value);
      expect(calls).toBe(1);
      expect(parser.getSerializerCode()).toContain("w.integer(");
      const reader = parser.compiled;
      parser.compileSerializer();
      expect(parser.compiled).toBe(reader);
      expect(() => parser.serialize({ ...value, value: 60 })).toThrow(
        /Assertion/,
      );
    }
  });

  it("writes signed and unsigned, nonstandard widths, floats and BigInts", () => {
    const p = new Parser()
      .int8("a")
      .uint16be("b")
      .int24le("c")
      .uint48be("d")
      .int32be("e")
      .uint64le("f")
      .int64be("g")
      .floatle("h")
      .doublebe("i");
    const v = {
      a: -128,
      b: 65535,
      c: -2,
      d: 0x123456789abc,
      e: -3,
      f: 0x0102030405060708n,
      g: -2n,
      h: 1,
      i: -0,
    };
    const wire = bytes(
      128,
      255,
      255,
      254,
      255,
      255,
      18,
      52,
      86,
      120,
      154,
      188,
      255,
      255,
      255,
      253,
      8,
      7,
      6,
      5,
      4,
      3,
      2,
      1,
      255,
      255,
      255,
      255,
      255,
      255,
      255,
      254,
      0,
      0,
      128,
      63,
      128,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    );
    expect(p.serialize(v)).toEqual(wire);
    expect(p.parse(wire)).toEqual(v);
    for (const bad of [
      { a: 128 },
      { b: -1 },
      { c: 1.5 },
      { d: 2 ** 48 },
      { f: -1n },
      { g: 2n ** 63n },
      { g: 1 },
      { h: 1e100 },
      { i: "1" },
    ]) {
      expect(() => p.serialize({ ...v, ...bad })).toThrow();
    }
  });

  it("requires explicit inverses and accepts encoder-only fields", () => {
    const p = new Parser().buffer("data", { length: 1, formatter: (x) => x });
    expect(() => p.serialize({ data: bytes(3) })).toThrow(
      /Missing encoder.*data/,
    );
    expect(
      new Parser().uint8("n", { encoder: (x) => x + 1 }).serialize({ n: 1 }),
    ).toEqual(bytes(2));
  });

  for (const width of [8, 16, 24, 32, 48, 64] as const) {
    for (const signed of [false, true]) {
      for (const endian of width === 8 ? [""] : ["le", "be"]) {
        const method = `${signed ? "int" : "uint"}${width}${endian}`;
        it(`writes independent wire limits for ${method}`, () => {
          const p = new Parser();
          p[method as "int8"]("v");
          const n = width / 8;
          const high = 1n << BigInt(width - 1);
          const convert = (v: bigint) => (width === 64 ? v : Number(v));
          const max = convert(signed ? high - 1n : 2n * high - 1n);
          const min = convert(signed ? -high : 0n);
          const maxBytes = new Uint8Array(n).fill(255),
            minBytes = new Uint8Array(n);
          if (signed) {
            const msb = endian === "le" ? n - 1 : 0;
            maxBytes[msb] = 127;
            minBytes[msb] = 128;
          }
          expect(p.serialize({ v: max })).toEqual(maxBytes);
          expect(p.serialize({ v: min })).toEqual(minBytes);
          expect(p.parse(minBytes).v).toBe(min);
          expect(() => p.serialize({ v: convert(BigInt(max) + 1n) })).toThrow();
          expect(() => p.serialize({ v: convert(BigInt(min) - 1n) })).toThrow();
        });
      }
    }
  }

  it("validates fixed string references and assertions on explicit text bytes", () => {
    const p = new Parser().string("s", {
      length: "n",
      encoding: "utf-8",
      encoder: () => bytes(97),
      assert: "a",
    });
    expect(p.serialize({ n: 1, s: "a" })).toEqual(bytes(97));
    expect(() => p.serialize({ s: "a" })).toThrow(/length/);
    const offset = new Parser()
      .uint8("n")
      .saveOffset("start", { encoder: (v) => v / 2 });
    expect(offset.serialize({ n: 3, start: 2 })).toEqual(bytes(3));
  });

  it("checks offsets, gaps, overlap, supplied padding and output bounds", () => {
    expect(new Parser().seek(2).next!.options).toStrictEqual({ length: 2 });
    const p = new Parser()
      .uint8("a")
      .saveOffset("here")
      .seek(-1)
      .uint8("b")
      .skip(2, { encoder: () => bytes(9, 8) })
      .buffer("data", { length: "here" });
    expect(p.serialize({ a: 3, b: 3, data: bytes(1) })).toEqual(
      bytes(3, 9, 8, 1),
    );
    expect(() => p.serialize({ a: 2, b: 3 })).toThrow(/Conflicting/);
    expect(() => p.serialize({ a: 2, here: 0 })).toThrow(/offset/);
    expect(() => new Parser().skip(3).serialize({})).toThrow(/Missing/);
    const skipped = new Parser().bit4("n").skipBits(4).seek(-1).bit4("alias");
    expect(() => skipped.serialize(skipped.parse(bytes(0xab)))).toThrow(
      /Missing/,
    );
    expect(() => new Parser().seek(-1).serialize({})).toThrow(/offset/);
    expect(() => new Parser().skip(1e12).serialize({})).toThrow(/maxLength/);
    expect(() =>
      new Parser().uint8("a").serialize({ a: 1 }, { maxLength: 0 }),
    ).toThrow(/maxLength/);
  });

  it("asserts floating-point fields at their stored precision", () => {
    const decimal = new Parser().floatbe("n", { assert: Math.fround(0.1) });
    expect(decimal.serialize({ n: 0.1 })).toEqual(
      bytes(0x3d, 0xcc, 0xcc, 0xcd),
    );
    expect(() =>
      new Parser().floatbe("n", { assert: 0.1 }).serialize({ n: 0.1 }),
    ).toThrow();
    for (const n of [Infinity, -Infinity]) {
      const p = new Parser().doublele("n", { assert: n });
      expect(p.parse(p.serialize({ n }))).toEqual({ n });
    }
  });

  it("pads strings only when the reader can remove the padding", () => {
    for (const [encoding, text] of [
      ["hex", "ff"],
      ["base64", "/w=="],
      ["base64url", "_w"],
    ]) {
      const p = new Parser().string("s", {
        length: 2,
        encoding,
        stripNull: true,
      });
      expect(() => p.serialize({ s: text })).toThrow(/pad/);
    }
    for (const encoding of ["utf-16be", "utf-16le"]) {
      const fixed = (length: number) =>
        new Parser().string("s", { encoding, length, stripNull: true });
      expect(() => fixed(3).serialize({ s: "a" })).toThrow(/pad/);
      const p = fixed(4);
      expect(p.parse(p.serialize({ s: "a" }))).toEqual({ s: "a" });
    }
    const legacy = new Parser().string("s", {
      length: 3,
      encoding: "gb18030",
      stripNull: true,
    });
    expect(() => legacy.serialize({ s: bytes(0x81, 0x30) })).toThrow(/pad/);
    const greedy = new Parser().string("s", { greedy: true });
    expect(() => greedy.serialize({ s: "界" }, { maxLength: 2 })).toThrow(
      /limit/,
    );
    expect(greedy.serialize({ s: "界" }, { maxLength: 3 })).toEqual(
      bytes(0xe7, 0x95, 0x8c),
    );
  });

  it("reads frozen non-enumerable fields without invoking unrelated getters", () => {
    const input = Object.freeze(
      Object.defineProperties(
        {},
        {
          unused: {
            enumerable: true,
            get() {
              throw new Error("unused");
            },
          },
          items: { value: Object.freeze([3]) },
          at: { value: 1 },
        },
      ),
    );
    const p = new Parser()
      .array("items", { type: "uint8", length: 1 })
      .saveOffset("at");
    expect(p.serialize(input)).toEqual(bytes(3));
    expect(Object.getOwnPropertyDescriptor(input, "items")?.value).toEqual([3]);
  });

  it("isolates derived fields on unboxed arrays and byte views", () => {
    const p = new Parser()
      .array("", { type: "uint8", length: 1 })
      .saveOffset("end");
    for (const list of [[9], Object.freeze([9])]) {
      expect(p.serialize(list)).toEqual(bytes(9));
      expect(Object.keys(list)).toEqual(["0"]);
    }
    const field = new Parser().buffer("", { length: 1 }).saveOffset("end");
    for (const input of [bytes(5), Object.preventExtensions(bytes(5))]) {
      expect(field.serialize(input)).toEqual(bytes(5));
      expect(Object.keys(input)).toEqual(["0"]);
    }
    expect(field.serialize(field.parse(bytes(8)))).toEqual(bytes(8));
  });
});
