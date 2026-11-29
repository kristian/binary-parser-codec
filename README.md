# binary-parser-codec

[![Node.js CI](https://github.com/kristian/binary-parser-codec/actions/workflows/nodejs.yml/badge.svg)](https://github.com/kristian/binary-parser-codec/actions/workflows/nodejs.yml)
[![npm](https://img.shields.io/npm/v/binary-parser-codec)](https://www.npmjs.com/package/binary-parser-codec)
[![MIT license](https://img.shields.io/github/license/kristian/binary-parser-codec)](https://github.com/kristian/binary-parser-codec/blob/master/LICENSE)

binary-parser-codec is a fork of Keichi Takahashi's binary-parser. It keeps the
declarative `Parser` API and extends its runtime code generation to serialization.
One parser tree generates two independent JavaScript functions. `parse(bytes)`
reads structured values, and `serialize(value)` writes binary data. You can use
either direction on its own, or both when the schema preserves enough information.

For parsing alone, use the original binary-parser. Its documentation is also the
reference for building schemas in this fork. [Upstream README](https://github.com/keichi/binary-parser#readme) · [Parsing API for this baseline](https://github.com/keichi/binary-parser/blob/df8d78b54d9e73815221dc0408e93e5a0138ca44/README.md#api)

## Installation

```sh
npm install binary-parser-codec
```

The package ships an ES module and TypeScript declarations. On Node.js it
requires version 22.12 or later. CommonJS callers can use
`const { Parser } = require("binary-parser-codec")`. The library also runs in
modern browsers with typed arrays, the Encoding API and runtime code generation
enabled. Neither direction needs a runtime package dependency.

The inherited parser declarations use Node's `Buffer` type. For strict
TypeScript declaration checking, install `@types/node` as a development
dependency and include `"node"` in `compilerOptions.types`. Browser callers
can pass a `Uint8Array` at runtime.

## Write, read and edit a record

```javascript
import assert from "node:assert/strict";
import { Parser } from "binary-parser-codec";

const samples = new Parser()
  .uint8("count")
  .array("values", { length: "count", type: "uint16be" });

const wire = Uint8Array.of(2, 0, 10, 1, 44);
assert.deepEqual(samples.serialize({ count: 2, values: [10, 300] }), wire);

const record = samples.parse(wire);
assert.deepEqual(samples.serialize(record), wire);

record.values.push(7);
record.count = record.values.length;
assert.deepEqual(samples.serialize(record), Uint8Array.of(3, 0, 10, 1, 44, 0, 7));
```

Here the count is part of the record. Serialization checks it against the array
length. Changing the array alone would raise an error.

## Serialization API

| Method | Behavior |
| --- | --- |
| `serialize(value, options?)` | Encodes the supplied value and returns a fresh `Uint8Array`. Accepts constructed objects, parsed objects and instances with the expected fields. For a schema that reads a single unnamed scalar, pass the scalar itself. |
| `compileSerializer()` | Generates, compiles and caches the serializer on this parser. The first `serialize` call does this automatically. Call explicitly to compile again after changing the schema or a referenced type. |
| `getSerializerCode()` | Returns the generated JavaScript body for inspection. It refers to imported callbacks and internal runtime helpers. |

The parser has its own lazy compilation and cache. The upstream `compile()`,
`getCode()` and `sizeOf()` methods retain their parsing behavior. Either direction
can compile first.

`serialize(value, { maxLength })` bounds the output extent in bytes, including
pointer targets and skips. The default is 64 MiB (67,108,864 bytes). Supply a
nonnegative safe integer. Each wrapped substream has the same limit. Choose a
limit appropriate to the records you expect.

### Field encoders

A `formatter` converts the decoded field to its application representation. An
`encoder(value, context)` converts the application value back to the input
expected by that field's writer. For a selected field with a formatter, supply
an encoder, even if the conversion is an identity (`encoder: value => value`).
An encoder also works on its own. It runs only during serialization.

```javascript
import assert from "node:assert/strict";
import { Parser } from "binary-parser-codec";

const gauge = new Parser().uint8("value", {
  formatter: byte => byte * 10,
  encoder: value => value / 10
});

assert.deepEqual(gauge.parse(Uint8Array.of(5)), { value: 50 });
assert.deepEqual(gauge.serialize({ value: 50 }), Uint8Array.of(5));
assert.throws(() => gauge.serialize({ value: 55 })); // 5.5 cannot fit an integer field
```

For an array field, the encoder receives the entire collection. An encoder on a
nested field runs in that field's containing record. A flattened field receives
the surrounding value, so its encoder can reconstruct the fields that its
formatter combined.

### Callback context

Use a regular function or method when a callback reads `this`. For encoders and
unwrappers, `this` is the enclosing serialization record. The record starts with
the application values supplied to `serialize`. Dynamic lengths, offsets and
choice tags may be field references or functions as in upstream. Use read-only,
deterministic predicates and account for the different inputs available when
reading and writing. In particular, a callback that discovers a boundary by
examining which fields have been parsed can see additional fields when writing.

Later fields can reference an encoder-derived count or tag. If the field
also has a formatter, later fields see its application value, as they do
during parsing. A flattened encoder can return a separate record for the
inner fields. Derived values on that record are local to the inner write.

The writer uses working records for bookkeeping. They retain the input
prototype, but JavaScript private fields belong to the original instance.
If a prototype getter or method relies on those fields, read it on the
original instance and pass its result in a plain record.

With `useContextVars()`, nested records can access `$parent` and `$root` in the
scopes provided by the parser. An item in a counted array also has a zero-based
`$index`. Wrapped substreams start their own cursor at zero.

As in the reader, dynamic length, offset and tag functions receive the local
function's record as their argument and the enclosing record as `this`.
An aliased schema has its own function record. An assertion receives the
decoded field value and uses the function record as `this`.

The writer checks `readUntil` predicates once the remaining bytes are
available. For an array, the predicate sees the entries through the current
element and the bytes following it. Checks preserve the active parent chain
and collection prefixes. Predicates that depend on external mutable state or
object identity across calls can produce different results in each direction.

The second argument of an encoder or unwrapper has the exported TypeScript type
`SerializationContext`. Its `offset` is the current write position. Its
`slice(start, end = offset)` returns a copy of the bytes in the half-open range
`[start, end)`. The requested range must already be covered. For example, an
encoder can compute a checksum from earlier fields. See the [executable checksum example](https://github.com/kristian/binary-parser-codec/blob/master/example/serialize.js).

The writer collects the values for a packed bit group before writing its
bytes. Encoders within that group see the cursor at the start of the group.

### Wrapped fields

For `wrapped`, supply an `unwrapper(bytes, context)` alongside the upstream
`wrapper`. Parsing uses `wrapper` to turn the outer bytes into an inner stream.
Serialization writes the inner schema (a parser or its alias) into a separate
buffer, then calls `unwrapper` with those bytes and the outer cursor. Return
a `Uint8Array` containing the outer representation. Its length or `readUntil`
boundary must agree with the field definition.

```javascript
import assert from "node:assert/strict";
import { Parser } from "binary-parser-codec";

const reverseBytes = bytes => Uint8Array.from(bytes).reverse();
const frame = new Parser().wrapped("payload", {
  length: 2,
  type: new Parser().uint16be("id"),
  wrapper: reverseBytes,
  unwrapper: reverseBytes
});

const value = { payload: { id: 0x1234 } };
assert.deepEqual(frame.serialize(value), Uint8Array.of(0x34, 0x12));
assert.deepEqual(frame.parse(Uint8Array.of(0x34, 0x12)), value);
```

## Writing each kind of field

| Schema construct | What the writer expects |
| --- | --- |
| Integers, floats and endianness | Signed and unsigned 8-, 16-, 24-, 32- and 48-bit fields require integer numbers in range. 64-bit integer fields require a `bigint` in range. Float and double fields take numbers and use IEEE 754 rounding. A finite number that overflows float32 raises an error. Fields follow the schema's byte order. |
| `bit1` through `bit32`, `skipBits` | Supply unsigned values that fit the field width. Adjacent fields follow upstream packing. Unused alignment bits default to zero. To preserve them, include an overlapping raw field. For explicitly skipped bits, supply a numeric encoder or cover them with another field. A trailing empty nest can leave an unfinished bit group in the upstream reader. The writer rejects such a group. |
| `string` | Lengths count bytes. The writer handles UTF-8, UTF-16LE/BE, binary, hex, standard padded base64 and unpadded base64url. For other `TextDecoder` encodings it supports characters with reversible single-byte mappings. A string field can also accept exact encoded bytes, including from an encoder. |
| String boundaries | A fixed length must match the encoded length. Fixed-length `stripNull` also permits zero padding that decodes to removable NUL characters, including complete UTF-16 code units. Hex and base64 representations must describe the full field. A zero-terminated string cannot contain a zero byte in its encoded content. It takes a terminator unless it already fills its declared bound. A greedy string extends to the end of its stream. |
| `buffer`, `clone` | Supply a `Uint8Array` or Node.js `Buffer`. Fixed or dynamic byte lengths must match. `clone` controls parsing. The serializer copies the supplied bytes into the output. |
| `array`, `lengthInBytes` | Supply ordered entries. Element counts and byte extents must match the declared boundary. Each element of a byte-bounded or EOF array must advance the cursor. |
| Keyed arrays | An object can represent entries when each property agrees with its entry's key and the wire order survives. For multiple entries with integer-index keys, supply an ordered array. Likewise, retain ordered entries separately if parsing would overwrite duplicate keys. An array encoder can return these entries. |
| `readUntil` | The writer checks the predicate against the finished bytes. A buffer excludes the byte that satisfies its predicate. Model that byte in a following field if present. A predicate array includes its terminating element. An EOF array consumes the remainder. An EOF buffer describes the remainder and leaves the cursor at its original position. |
| `nest`, `choice`, `defaultChoice`, `namely`, `create` | Supply the fields for the selected type. The tag chooses the branch, including the default when specified. Named fields use child values and flattened fields share the surrounding record. Aliases support recursive structures with a terminating branch. Constructor instances can supply field values. |
| `pointer`, `saveOffset` | A pointer writes at an absolute offset and restores the cursor. Overlapping writes must agree on every modeled bit. A saved offset can be omitted. The serializer computes it for later fields and checks an explicitly supplied value. |
| `seek`, `skip` | Forward movement leaves a gap. Cover its bytes with other fields or supply them explicitly, e.g. `.skip(2, { encoder: () => Uint8Array.of(0, 0) })`. A backward seek may revisit bytes already written. The cursor must stay within the output bound. |
| `assert` | Field assertions check the value in the field's decoded representation before formatting. For example, a numeric field with an encoder validates the resulting number, and a string assertion sees decoded text. |

Invalid inputs throw synchronously, including missing inverses, out-of-range
values, missing choice branches, inconsistent boundaries, uncovered gaps and
conflicting writes. A successful call returns the whole output.

### Limits of round trips

A byte-exact round trip requires the schema and application data to identify
every significant bit. Parsing can discard bytes after the final field, original
text encodings, floating-point NaN payloads, duplicate keyed entries or an
earlier value overwritten by a field of the same name. A formatter can likewise
map several wire values to one application value. To recover a particular
representation, model the relevant bytes in the schema or supply the missing
information through an encoder or unwrapper. Serialization always encodes the
current input.

## Upstream, contributions and versions

Keichi Takahashi's binary-parser is the home of the parser API and its
maintenance. Questions, issues, fixes and pull requests about the original
parser generally belong upstream. We intend to contribute generally applicable
parsing improvements there and regularly incorporate upstream changes by
rebasing or merging. [Upstream repository](https://github.com/keichi/binary-parser) · [Upstream issues](https://github.com/keichi/binary-parser/issues)

Use the fork's issue tracker and pull requests for serialization, interactions
between the reader and writer, and parsing regressions introduced by this fork.
[Codec repository](https://github.com/kristian/binary-parser-codec) · [Codec issues](https://github.com/kristian/binary-parser-codec/issues)

binary-parser-codec uses independent semantic versioning starting at 1.0.0.
Version increments reflect the effect of changes on this package's public API,
including changes incorporated from upstream. The initial baseline is
binary-parser 3.0.0 at `df8d78b`, which includes changes after the upstream
3.0.0 release tag. The `parserVersion` field in `package.json` records the
underlying upstream version. [Baseline source](https://github.com/keichi/binary-parser/tree/df8d78b54d9e73815221dc0408e93e5a0138ca44)

## License

MIT. The upstream copyright notice credits Keichi Takahashi and is preserved in
the [license](https://github.com/kristian/binary-parser-codec/blob/master/LICENSE).
