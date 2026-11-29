import type { Parser } from "./binary_parser.js";
import { scope, Writer } from "./writer.js";
import { stringValue, writeString } from "./string_writer.js";

export const serializerRuntime = {
  scope,
  Writer,
  writeString,
  stringValue,
  setField(obj: object, key: string, value: unknown) {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  },
};

export class Serializer {
  private lines: string[] = [];
  private counter = 0;
  constructor(
    private sizes: Readonly<Record<string, number>>,
    private sanitize: (reference: string) => string,
    private imported: (value: unknown) => string,
  ) {}

  generate(parser: Parser): string {
    this.line("const w = new runtime.Writer(limit);");
    this.line(
      `const vars = runtime.scope(value, ${this.acceptsValue(parser)}, null);`,
    );
    this.fields(parser, "vars");
    this.line("return w.finish();");
    return this.lines.join("\n");
  }

  // An unnamed value field can replace the entire parsed record.
  private acceptsValue(schema: Parser) {
    for (let p: Parser | undefined = schema; p; p = p.next) {
      if (
        !p.varName &&
        p.type &&
        !p.options.skip &&
        (p.options.formatter ||
          Object.hasOwn(this.sizes, p.type) ||
          ["buffer", "string", "saveOffset"].includes(p.type))
      )
        return true;
    }
    return false;
  }

  private line(code: string) {
    this.lines.push(code);
  }

  private temp(expr: string): string {
    const id = `v${this.counter++}`;
    this.line(`const ${id} = ${expr};`);
    return id;
  }

  private option(value: Parser["options"]["length"], obj: string): string {
    if (typeof value === "string") return `${obj}.${this.sanitize(value)}`;
    if (typeof value === "function")
      return `${this.imported(value)}.call(${obj}, vars)`;
    if (typeof value === "number") return String(value);
    throw new TypeError("Expected a number, field reference or callback");
  }

  private fields(parser: Parser, obj: string) {
    let result = obj;
    for (let field: Parser | undefined = parser; field; field = field.next) {
      if (field.type) {
        const replacement = this.field(field, obj);
        if (replacement !== undefined) result = replacement;
      }
    }
    return result;
  }

  private value(field: Parser, obj: string, expr: string): string {
    const { formatter, encoder } = field.options;
    if (encoder)
      return this.temp(`${this.imported(encoder)}.call(${obj}, ${expr}, w)`);
    if (formatter) {
      this.line(
        `throw new Error(${JSON.stringify(`Missing encoder for formatted field ${field.varName || field.type}`)});`,
      );
    }
    return expr;
  }

  private assert(field: Parser, value: string, obj: string) {
    const rule = field.options.assert;
    if (rule == null) return;
    if (!["number", "string", "function"].includes(typeof rule))
      throw new TypeError("assert must be a number, string or function");
    const ok =
      typeof rule === "function"
        ? `${this.imported(rule)}.call(vars, ${value})`
        : `${value} === ${typeof rule === "number" ? String(rule) : JSON.stringify(rule)}`;
    // A reader asserts before applying the formatter. Expose that same
    // value during the assertion, then restore the application representation.
    const name = JSON.stringify(field.varName);
    const original =
      field.varName && field.options.formatter && typeof rule === "function"
        ? this.temp(`${obj}[${name}]`)
        : undefined;
    if (original) this.line(`runtime.setField(${obj}, ${name}, ${value});`);
    this.line(
      `if (!(${ok})) throw new Error(${JSON.stringify(`Assertion failed for ${field.varName}`)});`,
    );
    if (original) this.line(`runtime.setField(${obj}, ${name}, ${original});`);
  }

  private primitive(type: string, value: string, name: string) {
    const size = this.sizes[type];
    const little = type.endsWith("le");
    const signed = type.startsWith("int");
    if (type.startsWith("float") || type.startsWith("double")) {
      this.line(`w.float(${value}, ${size}, ${little}, ${name});`);
    } else if (size === 8) {
      this.line(`w.bigint(${value}, ${little}, ${signed}, ${name});`);
    } else {
      this.line(`w.integer(${value}, ${size}, ${little}, ${signed}, ${name});`);
    }
  }

  private buffer(field: Parser, value: string, obj: string, name: string) {
    const until = field.options.readUntil;
    if (until === undefined) {
      this.line(
        `w.bytes(${value}, ${this.option(field.options.length, obj)}, ${name});`,
      );
      return;
    }
    const start = this.temp("w.offset");
    this.line(`w.bytes(${value}, ${value}.length, ${name});`);
    const end = this.temp("w.offset");
    if (until === "eof") {
      this.eof(end, name);
      this.line(`w.position(${start});`);
    } else {
      this.line(`w.check(bytes => {
        let pos = ${start};
        while (pos < bytes.length && !${this.imported(until)}.call(${obj}, bytes[pos], bytes.subarray(pos))) pos++;
        if (pos !== ${end}) throw new Error("Incorrect readUntil boundary for " + ${name});
      });`);
    }
  }

  private eof(end: string, name: string) {
    this.line(
      `w.check(bytes => { if (bytes.length !== ${end}) throw new Error("Incorrect EOF for " + ${name}); });`,
    );
  }

  private field(field: Parser, obj: string): string | undefined {
    const expr = field.varName ? `${obj}.${this.sanitize(field.varName)}` : obj;
    const name = JSON.stringify(field.varName || field.type);
    const target = field.varName && !field.options.formatter ? name : undefined;
    if (
      field.type === "saveOffset" &&
      !field.options.formatter &&
      !field.options.encoder
    ) {
      this.line(
        `if (${expr} !== undefined && ${expr} !== w.offset) throw new Error("Incorrect saved offset for " + ${name});`,
      );
      if (field.varName)
        this.line(`runtime.setField(${obj}, ${name}, w.offset);`);
    }
    let value = this.value(field, obj, expr);
    if (Object.hasOwn(this.sizes, field.type)) {
      this.primitive(field.type, value, name);
      if (field.type.startsWith("float")) value = `Math.fround(${value})`;
    } else if (field.type === "saveOffset") {
      this.line(
        `if (${value} !== w.offset) throw new Error("Incorrect saved offset for " + ${name});`,
      );
    } else if (field.type === "seek") {
      const distance = this.temp(this.option(field.options.length, obj));
      if (field.options.encoder) {
        this.line(`w.bytes(${value}, ${distance}, ${name});`);
      } else {
        this.line(`w.seek(${distance});`);
      }
    } else if (field.type === "buffer") {
      this.buffer(field, value, obj, name);
    } else if (field.type === "string") {
      const o = field.options;
      const size =
        o.length == null
          ? "undefined"
          : `w.count(${this.option(o.length, obj)}, ${name})`;
      this.line(
        `runtime.writeString(w, ${value}, ${JSON.stringify(o.encoding)}, ${this.imported(o.decoder)}, ${size}, ${!!o.zeroTerminated}, ${!!o.stripNull}, ${name});`,
      );
      if (o.assert != null || !o.formatter) {
        value = this.temp(
          `runtime.stringValue(${value}, ${JSON.stringify(o.encoding)}, ${this.imported(o.decoder)}, ${!!o.stripNull})`,
        );
      }
      if (o.greedy) this.eof(this.temp("w.offset"), name);
    } else {
      this.line(
        `throw new Error("Unsupported serialization field: " + ${name});`,
      );
    }
    if (
      target &&
      (field.type.startsWith("float") ||
        field.type === "string" ||
        (field.options.encoder &&
          (Object.hasOwn(this.sizes, field.type) ||
            field.type === "buffer" ||
            field.type === "saveOffset")))
    )
      this.line(`runtime.setField(${obj}, ${target}, ${value});`);
    this.assert(field, value, obj);
    return !field.varName && !field.options.formatter && field.type !== "seek"
      ? value
      : undefined;
  }
}
