import { Parser } from "../lib/binary_parser";

const bytes = (...values: number[]) => Uint8Array.from(values);

describe("Generated serializer", () => {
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
});
