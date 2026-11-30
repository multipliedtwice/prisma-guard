function cloneBinary(value: Uint8Array): Uint8Array {
  // Buffer.prototype.slice returns a view over shared memory (unlike
  // Uint8Array.prototype.slice, which copies). Force a real copy so the
  // clone never aliases the source's backing buffer.
  if (
    typeof Buffer !== 'undefined' &&
    (Buffer as { isBuffer?: (v: unknown) => boolean }).isBuffer?.(value)
  ) {
    return Buffer.from(value)
  }
  return value.slice()
}

function cloneEntries(source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(source)) {
    const cloned = deepClone(v)
    if (k === '__proto__') {
      // Assigning result["__proto__"] would invoke the prototype setter
      // instead of creating an own property, silently dropping the data.
      Object.defineProperty(result, k, {
        value: cloned,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    } else {
      result[k] = cloned
    }
  }
  return result
}

function cloneObject<T extends object>(value: T): T {
  if (value instanceof Date) return new Date(value.getTime()) as T
  if (value instanceof Uint8Array) return cloneBinary(value) as T
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as T
  if (Array.isArray(value)) return value.map(deepClone) as T
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  return cloneEntries(value as Record<string, unknown>) as T
}

export function deepClone<T>(value: T): T {
  if (value === null || value === undefined) return value
  if (typeof value === 'object') return cloneObject(value)
  return value
}
