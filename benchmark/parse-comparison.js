import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Parser } from "../dist/binary_parser.js";

// Pass an upstream module so both parsers run in the same process and environment.
const { Parser: Upstream } = await import(
  pathToFileURL(resolve(process.argv[2])).href
);
const pointBytes = Buffer.alloc(6004, 1);
pointBytes.writeUInt32LE(1000);
const forkFirst = process.argv.includes("--fork-first");
const cases = [
  {
    name: "1,000 points",
    schema: (P) =>
      new P().uint32le("len").array("points", {
        type: new P().uint16le("x").uint16le("y").uint16le("z"),
        length: "len",
      }),
    bytes: pointBytes,
    iterations: 10000,
  },
  {
    name: "packed header and choice",
    schema: (P) =>
      new P()
        .bit4("tag")
        .bit4("n")
        .choice("body", {
          tag: "tag",
          choices: {
            1: new P().array("data", { type: "uint16le", length: "$parent.n" }),
          },
        })
        .useContextVars(),
    bytes: Buffer.from([0x12, 1, 0, 2, 0]),
    iterations: 200000,
  },
];
for (const { name, schema, bytes, iterations } of cases) {
  const parsers = (forkFirst ? [Parser, Upstream] : [Upstream, Parser]).map(
    schema,
  );
  assert.equal(parsers[0].getCode(), parsers[1].getCode());
  const rates = [[], []];
  for (const p of parsers) for (let i = 0; i < 2000; i++) p.parse(bytes);
  for (let sample = 0; sample < 9; sample++) {
    for (const index of sample % 2 === 0 ? [0, 1] : [1, 0]) {
      const p = parsers[index];
      const start = performance.now();
      for (let i = 0; i < iterations; i++) p.parse(bytes);
      rates[index].push((iterations * 1000) / (performance.now() - start));
    }
  }
  const [before, after] = (forkFirst ? rates.toReversed() : rates).map((r) =>
    Math.round(r.sort((a, b) => a - b)[4]),
  );
  console.log(
    `${name}: ${before} upstream, ${after} fork parses/s (${((after / before - 1) * 100).toFixed(1)}%)`,
  );
}
