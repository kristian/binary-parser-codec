/** The cursor and already encoded bytes available to inverse callbacks. */
export interface SerializationContext {
  readonly offset: number;
  slice(start: number, end?: number): Uint8Array;
}

export class Writer implements SerializationContext {
  offset = 0;
  private extent = 0;
  private data = new Uint8Array(0);
  // Low bits record supplied values. High bits mark positions consumed by
  // bit fields, including explicit skips. Alignment alone cannot cover a skip.
  private coverage = new Uint16Array(0);
  private scratch = new DataView(new ArrayBuffer(8));
  private checks: ((bytes: Uint8Array) => void)[] = [];

  constructor(readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError("maxLength must be a nonnegative safe integer");
    }
  }

  position(offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.limit) {
      throw new RangeError(
        `Invalid output offset ${offset} (maxLength ${this.limit})`,
      );
    }
    this.offset = offset;
  }

  seek(distance: number) {
    if (!Number.isSafeInteger(distance))
      throw new RangeError("Invalid seek distance");
    this.position(this.offset + distance);
    this.extent = Math.max(this.extent, this.offset);
  }

  private reserve(count: number) {
    const start = this.offset;
    this.seek(count);
    if (this.offset > this.data.length) {
      const capacity = Math.min(
        this.limit,
        Math.max(this.offset, this.data.length * 2, 64),
      );
      const data = new Uint8Array(capacity);
      const coverage = new Uint16Array(capacity);
      data.set(this.data);
      coverage.set(this.coverage);
      this.data = data;
      this.coverage = coverage;
    }
    return start;
  }

  zeros(length: number) {
    const start = this.reserve(length);
    for (let i = start; i < this.offset; i++) this.merge(i, 0, 255);
  }

  // A packed word is always read in network byte order by the upstream bit reader.
  word(size: number, value: number, mask: number, padding: number) {
    const start = this.reserve(size);
    for (let n = size - 1; n >= 0; n--) {
      this.merge(start + n, value, mask & 255);
      this.coverage[start + n] |= (~padding & 255) << 8;
      value >>>= 8;
      mask >>>= 8;
      padding >>>= 8;
    }
  }

  bits(value: number, width: number, field: string) {
    if (!Number.isInteger(value) || value < 0 || value >= 2 ** width) {
      throw new RangeError(`${field} is outside its ${width}-bit range`);
    }
    return value;
  }

  private merge(offset: number, value: number, mask: number) {
    if (((this.data[offset] ^ value) & this.coverage[offset] & mask) !== 0) {
      throw new Error(`Conflicting writes at byte ${offset}`);
    }
    this.data[offset] |= value & mask;
    this.coverage[offset] |= mask;
  }

  bytes(value: Uint8Array, length: number, field: string) {
    if (!(value instanceof Uint8Array))
      throw new TypeError(`${field} requires a Uint8Array`);
    this.length(value.length, length, field);
    const end = this.extent;
    const start = this.reserve(length);
    if (start >= end) {
      this.data.set(value, start);
      this.coverage.fill(255, start, this.offset);
    } else {
      for (let i = 0; i < length; i++) this.merge(start + i, value[i], 255);
    }
  }

  count(value: number, field: string) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError(`Invalid length for ${field}`);
    return value;
  }

  length(actual: number, expected: number, field: string) {
    if (
      !Number.isSafeInteger(expected) ||
      expected < 0 ||
      actual !== expected
    ) {
      throw new RangeError(
        `${field}: expected length ${expected}, got ${actual}`,
      );
    }
  }

  integer(
    value: number,
    size: number,
    little: boolean,
    signed: boolean,
    field: string,
  ) {
    const range = 2 ** (size * 8);
    const min = signed ? -range / 2 : 0;
    if (!Number.isInteger(value) || value < min || value >= min + range) {
      throw new RangeError(
        `${field} is outside its ${size * 8}-bit integer range`,
      );
    }
    const start = this.reserve(size);
    let n = value < 0 ? value + range : value;
    for (let i = 0; i < size; i++) {
      this.merge(start + (little ? i : size - 1 - i), n % 256, 255);
      n = Math.floor(n / 256);
    }
  }

  bigint(value: bigint, little: boolean, signed: boolean, field: string) {
    if (
      typeof value !== "bigint" ||
      (signed ? BigInt.asIntN(64, value) : BigInt.asUintN(64, value)) !== value
    ) {
      throw new RangeError(`${field} requires a 64-bit bigint in range`);
    }
    this.scratch.setBigUint64(0, value, little);
    this.bytes(new Uint8Array(this.scratch.buffer), 8, field);
  }

  float(value: number, size: number, little: boolean, field: string) {
    if (typeof value !== "number")
      throw new TypeError(`${field} requires a number`);
    if (size === 4) {
      if (Number.isFinite(value) && !Number.isFinite(Math.fround(value))) {
        throw new RangeError(`${field} overflows float32`);
      }
      this.scratch.setFloat32(0, value, little);
    } else {
      this.scratch.setFloat64(0, value, little);
    }
    this.bytes(new Uint8Array(this.scratch.buffer, 0, size), size, field);
  }

  slice(start: number, end = this.offset): Uint8Array {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      end > this.extent
    ) {
      throw new RangeError("Invalid output slice");
    }
    for (let i = start; i < end; i++) {
      const bits = this.coverage[i] ?? 0;
      if (bits === 0 || ((bits >> 8) & ~bits) !== 0) {
        throw new Error(
          `Missing bytes or bits at offset ${i}; supply skipped data or a covering field`,
        );
      }
    }
    return this.data.slice(start, end);
  }

  check(fn: (bytes: Uint8Array) => void) {
    this.checks.push(fn);
  }

  finish() {
    const bytes = this.slice(0, this.extent);
    if (this.checks.length > 0) {
      const view =
        typeof Buffer === "undefined"
          ? bytes
          : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
      for (const check of this.checks) check(view);
    }
    return bytes;
  }
}

export function setField(obj: object, key: PropertyKey, value: unknown) {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// A callback may retain its working record. Expose a copy without context
// variables to later fields, as the reader does after finishing a child.
export function completed(value: unknown) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ArrayBuffer.isView(value)
  )
    return value;
  const properties = Object.getOwnPropertyDescriptors(value);
  delete properties.$root;
  delete properties.$parent;
  delete properties.$index;
  return Object.create(Object.getPrototypeOf(value), properties);
}

export function scope(
  value: unknown,
  acceptsValue: boolean,
  parent?: object | null,
  root?: object,
  index?: number,
) {
  if (acceptsValue) {
    if (value === null || typeof value !== "object") return value;
    // An unnamed field may replace the record with a collection. Keep its
    // array/typed-array behavior and metadata while isolating later fields.
    if (Array.isArray(value))
      return Object.setPrototypeOf(value.slice(), value);
    if (ArrayBuffer.isView(value)) {
      const view =
        value instanceof DataView
          ? new DataView(value.buffer, value.byteOffset, value.byteLength)
          : (value as Uint8Array).subarray();
      return Object.setPrototypeOf(view, value);
    }
  }
  if (value === null || typeof value !== "object")
    throw new TypeError("Expected an object for a parser");
  // Copy descriptors so constructing a callback scope doesn't invoke getters.
  // Generated writes can replace frozen fields without touching the source.
  const result = Object.create(Object.getPrototypeOf(value));
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    descriptor.configurable = true;
    if ("value" in descriptor) descriptor.writable = true;
    else {
      descriptor.get = descriptor.get?.bind(value);
      delete descriptor.set;
    }
    Object.defineProperty(result, key, descriptor);
  }
  if (parent !== undefined) {
    setField(result, "$parent", parent);
    setField(result, "$root", root ?? result);
    if (index !== undefined) setField(result, "$index", index);
  }
  return result;
}
