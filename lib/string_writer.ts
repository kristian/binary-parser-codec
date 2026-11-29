import type { Writer } from "./writer.js";

const utf8 = new TextEncoder();
const encodings = new Map<string, Map<string, number>>();

function encode(
  text: string,
  encoding: string,
  decoder: TextDecoder | undefined,
  limit: number,
) {
  if (typeof text !== "string")
    throw new TypeError("Expected a string or encoded bytes");
  if (decoder) {
    if (text.length > limit) throw new RangeError("String exceeds byte limit");
    let bytes: Uint8Array;
    if (decoder.encoding === "utf-8") {
      if (text.length <= Math.floor(limit / 3)) {
        bytes = utf8.encode(text);
      } else {
        const buffer = new Uint8Array(limit);
        const { read, written } = utf8.encodeInto(text, buffer);
        if (read !== text.length)
          throw new RangeError("String exceeds byte limit");
        bytes = buffer.subarray(0, written);
      }
    } else if (
      decoder.encoding === "utf-16le" ||
      decoder.encoding === "utf-16be"
    ) {
      if (text.length * 2 > limit)
        throw new RangeError("String exceeds byte limit");
      bytes = new Uint8Array(text.length * 2);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < text.length; i++) {
        view.setUint16(
          i * 2,
          text.charCodeAt(i),
          decoder.encoding === "utf-16le",
        );
      }
    } else {
      let table = encodings.get(decoder.encoding);
      if (!table) {
        table = new Map<string, number>();
        for (let i = 0; i < 256; i++) {
          const char = decoder.decode(Uint8Array.of(i));
          if (char.length === 1 && char !== "\ufffd") table.set(char, i);
        }
        encodings.set(decoder.encoding, table);
      }
      bytes = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) {
        const n = table.get(text[i]);
        if (n === undefined)
          throw new Error(
            `Supply encoded bytes for this character in ${encoding}`,
          );
        bytes[i] = n;
      }
    }
    if (decoder.decode(bytes) !== text)
      throw new Error(`Unrepresentable string in ${encoding}`);
    return bytes;
  }
  switch (encoding.toLowerCase()) {
    case "binary": {
      if (text.length > limit)
        throw new RangeError("String exceeds byte limit");
      const bytes = new Uint8Array(text.length);
      for (let i = 0; i < bytes.length; i++) {
        const n = text.charCodeAt(i);
        if (n > 255) throw new RangeError("Invalid binary string");
        bytes[i] = n;
      }
      return bytes;
    }
    case "hex": {
      if (
        text.length > 2 * limit ||
        text.length % 2 !== 0 ||
        /[^0-9a-f]/i.test(text)
      )
        throw new RangeError("Invalid hexadecimal string");
      const bytes = new Uint8Array(text.length / 2);
      for (let i = 0; i < bytes.length; i++)
        bytes[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
      return bytes;
    }
    default: {
      const url = encoding.toLowerCase() === "base64url";
      if (text.length > Math.ceil(limit / 3) * 4)
        throw new RangeError("String exceeds byte limit");
      const raw = atob(url ? text.replace(/-/g, "+").replace(/_/g, "/") : text);
      const canonical = btoa(raw);
      if (
        (url
          ? canonical.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
          : canonical) !== text
      ) {
        throw new Error("Invalid base64 string");
      }
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    }
  }
}

// Assertions see the decoded string, including when an encoder supplied exact bytes.
export function stringValue(
  value: string | Uint8Array,
  encoding: string,
  decoder: TextDecoder | undefined,
  stripNull: boolean,
) {
  let text: string;
  if (typeof value === "string") {
    text = encoding.toLowerCase() === "hex" ? value.toLowerCase() : value;
  } else if (decoder) {
    text = decoder.decode(value);
  } else {
    const format = encoding.toLowerCase();
    text = "";
    for (let i = 0; i < value.length; i += 8192) {
      const chunk = value.subarray(i, i + 8192);
      text +=
        format === "hex"
          ? Array.from(chunk, (b) => b.toString(16).padStart(2, "0")).join("")
          : String.fromCharCode(...chunk);
    }
    if (format === "base64" || format === "base64url") text = btoa(text);
    if (format === "base64url")
      text = text.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  let end = text.length;
  if (stripNull) while (end > 0 && text.charCodeAt(end - 1) === 0) end--;
  return text.slice(0, end);
}

export function writeString(
  w: Writer,
  value: string | Uint8Array,
  encoding: string,
  decoder: TextDecoder | undefined,
  length: number | undefined,
  zeroTerminated: boolean,
  stripNull: boolean,
  field: string,
) {
  const limit = Math.min(w.limit - w.offset, length ?? Infinity);
  const bytes =
    value instanceof Uint8Array
      ? value
      : encode(value, encoding, decoder, limit);
  if (zeroTerminated) {
    if (bytes.includes(0) || (length !== undefined && bytes.length > length))
      throw new RangeError(`Invalid zero-terminated ${field}`);
    w.bytes(bytes, bytes.length, field);
    if (bytes.length !== length) w.integer(0, 1, false, false, field);
  } else if (length !== undefined && stripNull && length > bytes.length) {
    // The reader strips decoded NUL characters. Encoded zero bytes in hex
    // and base64 are printable text, and UTF-16 requires complete code units.
    if (
      (!decoder && encoding.toLowerCase() !== "binary") ||
      (decoder?.encoding.startsWith("utf-16") &&
        (length % 2 !== 0 || bytes.length % 2 !== 0))
    )
      throw new RangeError(`Cannot zero-pad ${field} in ${encoding}`);
    const start = w.offset;
    w.bytes(bytes, bytes.length, field);
    w.zeros(length - bytes.length);
    // Padding may complete a pending multibyte sequence in a legacy
    // encoding, changing characters that precede the stripped NULs.
    if (decoder && !decoder.encoding.startsWith("utf-")) {
      const before = stringValue(value, encoding, decoder, true);
      const after = stringValue(w.slice(start), encoding, decoder, true);
      if (before !== after)
        throw new RangeError(`Cannot zero-pad ${field} in ${encoding}`);
    }
  } else {
    w.bytes(bytes, length ?? bytes.length, field);
  }
}
