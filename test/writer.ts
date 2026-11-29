import { Writer } from "../lib/writer";

describe("Serialization cursor", () => {
  it("preserves covered bytes across growth and returns independent slices", () => {
    const writer = new Writer(65);
    writer.position(63);
    writer.bytes(Uint8Array.of(0x81), 1, "tag");
    const prefix = writer.slice(63);
    writer.bytes(Uint8Array.of(0x42), 1, "tail");
    prefix[0] = 0;
    expect(writer.slice(63)).toEqual(Uint8Array.of(0x81, 0x42));
    expect(() => writer.slice(62)).toThrow(/Missing/);
    expect(() => writer.slice(64, 63)).toThrow(/slice/);
    expect(() => writer.slice(63, 66)).toThrow(/slice/);
    writer.position(0);
    writer.zeros(63);
    expect(writer.finish().subarray(63)).toEqual(Uint8Array.of(0x81, 0x42));
  });

  it("bounds empty writes and validates limits before allocating", () => {
    for (const limit of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
      expect(() => new Writer(limit)).toThrow(/maxLength/);
    const writer = new Writer(0);
    writer.bytes(new Uint8Array(), 0, "empty");
    expect(writer.finish()).toEqual(new Uint8Array());
    expect(() => writer.position(1)).toThrow(/maxLength/);
  });
});
