import { isPlainObject } from './utils.js'

type DecimalLike = {
  equals?: (other: unknown) => unknown
  toFixed: (...args: unknown[]) => unknown
  toNumber: (...args: unknown[]) => unknown
  toString: () => string
}

function isDecimalLike(v: unknown): v is DecimalLike {
  return (
    v !== null &&
    typeof v === 'object' &&
    typeof (v as DecimalLike).toFixed === 'function' &&
    typeof (v as DecimalLike).toNumber === 'function'
  )
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function decimalsEqual(a: DecimalLike, b: DecimalLike): boolean {
  try {
    if (typeof a.equals === 'function') return a.equals(b) === true
    return a.toString() === b.toString()
  } catch {
    return false
  }
}

function arraysEqual(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!deepEqual(a[i], b[i])) return false
  }
  return true
}

function plainObjectsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): boolean {
  const aKeys = Object.keys(a)
  if (aKeys.length !== Object.keys(b).length) return false
  for (const key of aKeys) {
    if (!(key in b)) return false
    if (!deepEqual(a[key], b[key])) return false
  }
  return true
}

function sameKind<T>(
  a: unknown,
  b: unknown,
  test: (v: unknown) => v is T,
  compare: (a: T, b: T) => boolean,
): boolean | undefined {
  const aMatch = test(a)
  const bMatch = test(b)
  if (!aMatch && !bMatch) return undefined
  if (aMatch && bMatch) return compare(a, b)
  return false
}

const isDate = (v: unknown): v is Date => v instanceof Date
const isRegExp = (v: unknown): v is RegExp => v instanceof RegExp
const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array

function compareSpecialObjects(a: object, b: object): boolean | undefined {
  const date = sameKind(a, b, isDate, (x, y) => x.getTime() === y.getTime())
  if (date !== undefined) return date
  const regexp = sameKind(
    a,
    b,
    isRegExp,
    (x, y) => x.source === y.source && x.flags === y.flags,
  )
  if (regexp !== undefined) return regexp
  const bytes = sameKind(a, b, isBytes, bytesEqual)
  if (bytes !== undefined) return bytes
  return sameKind(a, b, isDecimalLike, decimalsEqual)
}

function compareStructured(a: object, b: object): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && arraysEqual(a, b)
  if (Array.isArray(b)) return false
  if (!isPlainObject(a) || !isPlainObject(b)) return false
  return plainObjectsEqual(a, b)
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  if (a === undefined || b === undefined) return false
  if (typeof a !== typeof b) return false
  if (typeof a !== 'object' || typeof b !== 'object') return false

  const special = compareSpecialObjects(a, b)
  if (special !== undefined) return special
  return compareStructured(a, b)
}
