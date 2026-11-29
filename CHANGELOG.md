# Release notes

## 1.0.1

Correct the Git author and committer email on the fork's nine development
commits so GitHub links them to the maintainer's account.

## 1.0.0

The initial release adds binary serialization to Keichi Takahashi's declarative
binary-parser API. Its baseline is binary-parser 3.0.0 at `df8d78b`, including
changes after the upstream release tag. This fork uses independent semantic
versioning. [Upstream baseline](https://github.com/keichi/binary-parser/tree/df8d78b54d9e73815221dc0408e93e5a0138ca44)

- `parser.serialize(value[, options])` generates a fresh `Uint8Array` from
  a constructed or edited value using the existing parser definition. The
  serializer compiles lazily and has its own cache.
- `compileSerializer()` compiles the writer explicitly. `getSerializerCode()`
  exposes its generated JavaScript for inspection.
- Field encoders and wrapper inverses can reconstruct values, transform inner
  streams, and derive fields from bytes already written. Schemas that discard
  information require an explicit inverse or the missing data.
- Writes validate numeric ranges, lengths, array and string boundaries,
  assertions, output bounds, and agreement between overlapping fields.

See the [serialization guide](https://github.com/kristian/binary-parser-codec#serialization-api) for field behavior, examples and round-trip limitations.
