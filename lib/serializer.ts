import type { Parser } from "./binary_parser.js";
import { completed, scope, setField, Writer } from "./writer.js";
import { stringValue, writeString } from "./string_writer.js";

function orderedKeys(value: unknown) {
  if (Array.isArray(value)) return undefined;
  if (value === null || typeof value !== "object" || ArrayBuffer.isView(value))
    throw new TypeError(
      "Expected an object or ordered entries for keyed array",
    );
  const keys = Object.keys(value);
  if (
    keys.length > 1 &&
    keys.some((k) => String(Number(k) >>> 0) === k && k !== "4294967295")
  )
    throw new Error("Keyed array needs ordered entries for integer keys");
  return keys;
}

function entryKey(value: unknown) {
  if (value === "__proto__") throw new Error("Invalid keyed array entry");
  if (!["string", "number", "bigint", "boolean"].includes(typeof value))
    throw new Error("Keyed array requires scalar keys");
  return String(value);
}

// Lookahead is checked after the output exists. Preserve the active parent
// chain and the prefix of any enclosing array that is still being assembled.
function predicateScope(record: object, growing: Map<object, unknown[]>) {
  // Unboxed byte views have no parser-created parent chain. Enumerating their
  // index properties would allocate one descriptor per input byte.
  if (ArrayBuffer.isView(record)) return record;
  const copies = new Map<object, object>();
  for (
    let obj: unknown = record;
    obj != null && typeof obj === "object" && !copies.has(obj);
    obj = Object.getOwnPropertyDescriptor(obj, "$parent")?.value
  ) {
    copies.set(obj, scope(obj, true));
  }
  for (const copy of copies.values()) {
    for (const key of Reflect.ownKeys(copy)) {
      const value = Object.getOwnPropertyDescriptor(copy, key)?.value;
      if (copies.has(value)) setField(copy, key, copies.get(value));
      else {
        const entries = growing.get(value);
        if (!entries) continue;
        const length = entries.length;
        Object.defineProperty(copy, key, {
          configurable: true,
          enumerable: true,
          get() {
            const prefix = entries.slice(0, length);
            const result = Array.isArray(value)
              ? prefix
              : Object.fromEntries(prefix as [string, unknown][]);
            setField(copy, key, result);
            return result;
          },
        });
      }
    }
  }
  return copies.get(record) ?? record;
}

export const serializerRuntime = {
  scope,
  completed,
  Writer,
  writeString,
  stringValue,
  orderedKeys,
  entryKey,
  setField,
  predicateScope,
};

export class Serializer {
  private lines: string[] = [];
  private counter = 0;
  private bits: { width: number; value?: string }[] = [];
  private aliases = new Map<Parser, string>();
  private contextVars = false;
  private hasPredicates = false;
  private collectionTracking = new Set<number>();

  constructor(
    private registry: ReadonlyMap<string, Parser>,
    private sizes: Readonly<Record<string, number>>,
    private sanitize: (reference: string) => string,
    private imported: (value: unknown) => string,
  ) {}

  generate(parser: Parser): string {
    this.contextVars = parser.useContextVariables;
    this.track("const growing = new Map();");
    this.line("let w = new runtime.Writer(limit);");
    this.line(
      `const vars = runtime.scope(value, ${this.acceptsValue(parser)}, null);`,
    );
    this.fields(parser, "vars");
    this.checkBits();
    this.line("return w.finish();");
    // Map iteration includes aliases discovered while emitting earlier functions.
    for (const [schema, name] of this.aliases) {
      this.line(`function ${name}(vars) {`);
      const result = this.fields(schema, "vars");
      this.checkBits();
      this.line(`return ${result};`);
      this.line("}");
    }
    return this.lines
      .filter((_, i) => this.hasPredicates || !this.collectionTracking.has(i))
      .join("\n");
  }

  private checkBits() {
    if (this.bits.length > 0)
      throw new Error("Unterminated packed fields before an empty nest");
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
          [
            "bit",
            "array",
            "buffer",
            "string",
            "pointer",
            "saveOffset",
          ].includes(p.type) ||
          (["nest", "wrapper"].includes(p.type) &&
            typeof p.options.type === "object" &&
            this.acceptsValue(p.options.type)) ||
          p.type === "choice")
      )
        return true;
    }
    return false;
  }

  private line(code: string) {
    this.lines.push(code);
  }

  private track(code: string) {
    this.collectionTracking.add(this.lines.length);
    this.line(code);
  }

  private predicate(obj: string) {
    this.hasPredicates = true;
    const id = `v${this.counter++}`;
    this.line(`let ${id} = runtime.predicateScope(${obj}, growing);`);
    return id;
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

  private bit(field: Parser, obj: string, expr: string) {
    const fieldWidth = field.options.length as number;
    if (!Number.isInteger(fieldWidth) || fieldWidth < 1 || fieldWidth > 32)
      throw new RangeError("Invalid packed field width");
    let value: string | undefined;
    if (!field.options.skip || field.options.encoder) {
      value = this.value(field, obj, expr);
      if (field.varName && field.options.encoder && !field.options.formatter)
        this.line(
          `runtime.setField(${obj}, ${JSON.stringify(field.varName)}, ${value});`,
        );
      this.assert(field, value, obj);
      value = this.temp(
        `w.bits(${value}, ${fieldWidth}, ${JSON.stringify(field.varName || "skipBits")})`,
      );
    }
    this.bits.push({ width: fieldWidth, value });

    // Match Parser.generateBit/nextNotBit, including a run continuing into a nest.
    const next = field.next;
    if (
      next?.type === "bit" ||
      (next?.type === "nest" &&
        typeof next.options.type === "object" &&
        (!next.options.type.next || next.options.type.next.type === "bit"))
    )
      return !field.varName && !field.options.formatter ? value : undefined;

    let wordSize = 0,
      remaining = 0,
      used = 0,
      mask = 0;
    let packed = "";
    const flush = () => {
      if (wordSize > 0)
        this.line(
          `w.word(${wordSize / 8}, ${packed}, ${mask >>> 0}, ${~used >>> 0});`,
        );
    };
    const segment = (
      v: string | undefined,
      width: number,
      shift: number,
      sourceShift: number,
    ) => {
      const low = 2 ** width - 1;
      const partMask = low << shift;
      used |= partMask;
      if (v === undefined) return;
      const part = `(((${v} >>> ${sourceShift}) & ${low}) << ${shift})`;
      if ((mask & partMask) !== 0) {
        this.line(
          `if (((${packed} ^ ${part}) & ${mask & partMask}) !== 0) throw new Error("Conflicting bit fields");`,
        );
      }
      this.line(`${packed} |= ${part};`);
      mask |= partMask;
    };
    this.bits.forEach((bit, i) => {
      let width = bit.width;
      if (width > remaining) {
        if (remaining > 0) segment(bit.value, remaining, 0, width - remaining);
        width -= remaining;
        flush();
        let total = 0;
        for (
          let j = i;
          j < this.bits.length && total + this.bits[j].width <= 32;
          j++
        )
          total += this.bits[j].width;
        wordSize = Math.ceil((total - remaining) / 8) * 8;
        remaining = wordSize;
        used = mask = 0;
        packed = `v${this.counter++}`;
        this.line(`let ${packed} = 0;`);
      }
      segment(
        bit.value,
        width,
        field.endian === "be" ? remaining - width : wordSize - remaining,
        0,
      );
      remaining -= width;
    });
    flush();
    this.bits = [];
    return !field.varName && !field.options.formatter ? value : undefined;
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
      const context = this.predicate(obj);
      this.line(`w.check(bytes => {
        let pos = ${start};
        while (pos < bytes.length && !${this.imported(until)}.call(${context}, bytes[pos], bytes.subarray(pos))) pos++;
        ${context} = null;
        if (pos !== ${end}) throw new Error("Incorrect readUntil boundary for " + ${name});
      });`);
    }
  }

  private eof(end: string, name: string) {
    this.line(
      `w.check(bytes => { if (bytes.length !== ${end}) throw new Error("Incorrect EOF for " + ${name}); });`,
    );
  }

  private type(
    type: string | Parser,
    value: string,
    obj: string,
    name: string,
    {
      named = false,
      index,
      target,
      wrapped = false,
    }: {
      named?: boolean;
      index?: string;
      target?: string;
      wrapped?: boolean;
    } = {},
  ): string {
    if (typeof type === "string" && !this.registry.has(type)) {
      if (!Object.hasOwn(this.sizes, type))
        throw new Error(`Unknown serialization type ${type}`);
      this.primitive(type, value, name);
      const decoded = type.startsWith("float")
        ? `Math.fround(${value})`
        : value;
      if (target) this.line(`runtime.setField(${obj}, ${target}, ${decoded});`);
      return decoded;
    }
    const context =
      this.contextVars && !wrapped
        ? `, ${obj}, ${obj}.$root${index ? ", " + index : ""}`
        : "";
    if (typeof type === "string") {
      const schema = this.registry.get(type)!;
      let alias = this.aliases.get(schema);
      if (!alias) {
        alias = `serialize${this.aliases.size}`;
        this.aliases.set(schema, alias);
      }
      const child = this.temp(
        `runtime.scope(${value}, ${this.acceptsValue(schema)}${context || ", null"})`,
      );
      if (target) this.line(`runtime.setField(${obj}, ${target}, ${child});`);
      const result = this.temp(`${alias}(${child})`);
      return this.expose(result, obj, target);
    } else {
      const child = named
        ? this.temp(
            `runtime.scope(${value}, ${this.acceptsValue(type)}${context})`,
          )
        : value;
      if (target) this.line(`runtime.setField(${obj}, ${target}, ${child});`);
      const result = this.fields(type, child);
      if (context && named) return this.expose(result, obj, target);
      if (target && result !== child)
        this.line(`runtime.setField(${obj}, ${target}, ${result});`);
      return result;
    }
  }

  private expose(child: string, obj: string, target?: string) {
    const result = `runtime.completed(${child})`;
    if (!target) return result;
    const exposed = this.temp(result);
    this.line(`runtime.setField(${obj}, ${target}, ${exposed});`);
    return exposed;
  }

  private array(field: Parser, value: string, obj: string, name: string) {
    const { key, lengthInBytes, readUntil, type } = field.options;
    const counted = readUntil === undefined && lengthInBytes === undefined;
    const collection = this.temp(value);
    const keys = key
      ? this.temp(`runtime.orderedKeys(${collection})`)
      : undefined;
    const entries = keys
      ? this.temp(
          `${keys} ? ${keys}.map(k => ${collection}[k]) : ${collection}`,
        )
      : collection;
    this.line(
      `if (!Array.isArray(${entries})) throw new TypeError("Expected array for " + ${name});`,
    );
    if (counted)
      this.line(
        `w.length(${entries}.length, ${this.option(field.options.length, obj)}, ${name});`,
      );
    const boundaries =
      typeof readUntil === "function" ? this.temp("[]") : undefined;
    const start =
      lengthInBytes !== undefined ? this.temp("w.offset") : undefined;
    const size =
      readUntil === undefined && lengthInBytes !== undefined
        ? this.temp(this.option(lengthInBytes, obj))
        : undefined;
    if (typeof readUntil === "function")
      this.line(
        `if (!${entries}.length) throw new Error("readUntil array requires a terminating element");`,
      );
    const original =
      field.varName && field.options.formatter
        ? this.temp(`${obj}[${name}]`)
        : undefined;
    const target =
      field.varName || !field.options.formatter || field.options.assert != null
        ? this.temp(key ? "{}" : "[]")
        : undefined;
    if (field.varName)
      this.line(`runtime.setField(${obj}, ${name}, ${target});`);
    if (target) this.track(`growing.set(${target}, ${key ? "[]" : target});`);
    this.line(`for (let i = 0; i < ${entries}.length; i++) {`);
    const item = this.temp(`${entries}[i]`);
    const previous =
      readUntil === "eof" || lengthInBytes !== undefined
        ? this.temp("w.offset")
        : undefined;
    const childValue = this.type(type!, item, obj, name, {
      named: true,
      index: counted ? "i" : undefined,
    });
    this.checkBits();
    const child = boundaries || key ? this.temp(childValue) : childValue;
    const mapKey = key
      ? this.temp(`runtime.entryKey(${child}.${this.sanitize(key)})`)
      : undefined;
    if (keys)
      this.line(
        `if (${keys} && ${mapKey} !== ${keys}[i]) throw new Error("Keyed array entry has inconsistent key");`,
      );
    if (target) {
      this.line(
        key ? `${target}[${mapKey}] = ${child};` : `${target}.push(${child});`,
      );
      if (key)
        this.track(`growing.get(${target}).push([${mapKey}, ${child}]);`);
    }
    if (previous)
      this.line(
        `if (w.offset <= ${previous}) throw new Error("Array element did not consume any bytes");`,
      );
    if (boundaries) this.line(`${boundaries}.push([${child}, w.offset]);`);
    this.line("}");
    if (target) this.track(`growing.delete(${target});`);
    if (original) this.line(`runtime.setField(${obj}, ${name}, ${original});`);
    if (typeof readUntil === "function") {
      this.hasPredicates = true;
      const context = field.varName ? this.predicate(obj) : undefined;
      const collect = key
        ? `seen[entry.${this.sanitize(key)}] = entry;`
        : "seen.push(entry);";
      this.line(`w.check(bytes => {
        const seen = ${key ? "{}" : "[]"};
        const context = ${context ?? "seen"};
        ${field.varName ? `runtime.setField(context, ${name}, seen);` : ""}
        for (let i = 0; i < ${boundaries}.length; i++) {
          const [entry, offset] = ${boundaries}[i];
          ${collect}
          if (Boolean(${this.imported(readUntil)}.call(context, entry, bytes.subarray(offset))) !== (i === ${boundaries}.length - 1))
            throw new Error("Incorrect readUntil boundary for " + ${name});
        }
        ${context ? `${context} = null;` : ""}
      });`);
    }
    if (size) this.line(`w.length(w.offset - ${start}, ${size}, ${name});`);
    if (readUntil === "eof") this.eof(this.temp("w.offset"), name);
    return target || value;
  }

  private field(field: Parser, obj: string): string | undefined {
    const expr = field.varName ? `${obj}.${this.sanitize(field.varName)}` : obj;
    const name = JSON.stringify(field.varName || field.type);
    if (field.type === "bit") return this.bit(field, obj, expr);
    if (field.type !== "nest") this.checkBits();
    const composite = ["nest", "choice", "pointer", "wrapper"].includes(
      field.type,
    );
    const target =
      field.varName && (!field.options.formatter || composite)
        ? name
        : undefined;
    const original =
      target && field.options.formatter ? this.temp(expr) : undefined;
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
    if (
      !field.varName &&
      field.options.encoder &&
      ["nest", "choice", "wrapper"].includes(field.type)
    ) {
      value = this.temp(
        `${value} === ${obj} ? ${obj} : runtime.scope(${value}, true, ${obj}?.$parent, ${obj}?.$root, ${obj}?.$index)`,
      );
    }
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
    } else if (field.type === "array") {
      value = this.array(field, value, obj, name);
    } else if (field.type === "nest") {
      value = this.type(field.options.type!, value, obj, name, {
        named: !!field.varName,
        target,
      });
    } else if (field.type === "pointer") {
      const start = this.temp("w.offset");
      this.line(`w.position(${this.option(field.options.offset, obj)});`);
      value = this.type(field.options.type!, value, obj, name, {
        named: true,
        target,
      });
      this.line(`w.position(${start});`);
      this.checkBits();
    } else if (field.type === "choice") {
      const tag = this.temp(this.option(field.options.tag, obj));
      const result =
        field.options.assert != null || !field.varName
          ? `v${this.counter++}`
          : undefined;
      if (result) this.line(`let ${result};`);
      const branch = (type: string | Parser) => {
        const child = this.type(type, value, obj, name, {
          named: !!field.varName,
          target,
        });
        this.checkBits();
        if (result) this.line(`${result} = ${child};`);
      };
      this.line(`switch (${tag}) {`);
      for (const [key, type] of Object.entries(field.options.choices!)) {
        const number = parseInt(key, 10);
        if (!Number.isInteger(number) || String(number) !== key)
          throw new Error(`Invalid choice key: ${key}`);
        this.line(`case ${number}: {`);
        branch(type);
        this.line("break; }");
      }
      this.line("default: {");
      if (field.options.defaultChoice !== undefined)
        branch(field.options.defaultChoice);
      else
        this.line(
          `throw new Error("Undefined choice tag " + ${tag} + " at " + ${name});`,
        );
      this.line("} }");
      if (result) value = result;
    } else if (field.type === "wrapper") {
      if (
        typeof field.options.type === "string" &&
        !this.registry.has(field.options.type)
      ) {
        this.line(
          'throw new Error("Wrapped type must be a parser or a known alias");',
        );
      } else if (!field.options.unwrapper) {
        this.line(`throw new Error("Missing unwrapper for " + ${name});`);
      } else {
        const outer = this.temp("w");
        this.line("w = new runtime.Writer(limit);");
        value = this.type(field.options.type!, value, obj, name, {
          named: !!field.varName,
          target,
          wrapped: true,
        });
        if (original)
          this.line(`runtime.setField(${obj}, ${name}, ${original});`);
        this.checkBits();
        const inner = this.temp("w.finish()");
        this.line(`w = ${outer};`);
        const bytes = this.temp(
          `${this.imported(field.options.unwrapper)}.call(${obj}, ${inner}, w)`,
        );
        this.buffer(field, bytes, obj, name);
      }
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
    if (original && field.type !== "wrapper")
      this.line(`runtime.setField(${obj}, ${name}, ${original});`);
    this.assert(field, value, obj);
    return !field.varName && !field.options.formatter && field.type !== "seek"
      ? value
      : undefined;
  }
}
