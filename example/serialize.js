import assert from "node:assert/strict";
import { Parser } from "binary-parser-codec";

const frame = new Parser()
  .uint8("length")
  .buffer("payload", { length: "length" })
  .uint8("checksum", {
    encoder(_value, context) {
      return context.slice(0).reduce((sum, byte) => (sum + byte) & 255, 0);
    },
  });

// The checksum covers the length and payload already written to the output.
const original = Uint8Array.of(2, 10, 20, 32);
assert.deepEqual(
  frame.serialize({ length: 2, payload: Uint8Array.of(10, 20) }),
  original,
);

const record = frame.parse(original);
assert.equal(record.checksum, 32);
record.payload = Uint8Array.of(10, 21);
assert.deepEqual(frame.serialize(record), Uint8Array.of(2, 10, 21, 33));
