const ALLOWED_ZOD_METHODS = new Set([
  'min', 'max', 'length', 'email', 'url', 'uuid', 'cuid', 'cuid2',
  'ulid', 'trim', 'toLowerCase', 'toUpperCase',
  'startsWith', 'endsWith', 'includes',
  'datetime', 'ip', 'cidr', 'date', 'time', 'duration',
  'base64', 'nanoid', 'emoji',
  'int', 'positive', 'nonnegative', 'negative', 'nonpositive',
  'finite', 'safe', 'multipleOf', 'step',
  'gt', 'gte', 'lt', 'lte',
  'nonempty',
  'regex',
  'readonly',
  'optional', 'nullable', 'nullish',
  'default', 'catch',
])

const METHOD_ARITY: Record<string, [number, number]> = {
  min: [1, 2], max: [1, 2], length: [1, 2],
  email: [0, 1], url: [0, 1], uuid: [0, 1], cuid: [0, 1], cuid2: [0, 1], ulid: [0, 1],
  trim: [0, 0], toLowerCase: [0, 0], toUpperCase: [0, 0],
  startsWith: [1, 2], endsWith: [1, 2], includes: [1, 2],
  datetime: [0, 1], ip: [0, 1], cidr: [0, 1], date: [0, 1], time: [0, 1], duration: [0, 1],
  base64: [0, 1], nanoid: [0, 1], emoji: [0, 1],
  int: [0, 1], positive: [0, 1], nonnegative: [0, 1], negative: [0, 1], nonpositive: [0, 1],
  finite: [0, 1], safe: [0, 1],
  multipleOf: [1, 2], step: [1, 2],
  gt: [1, 2], gte: [1, 2], lt: [1, 2], lte: [1, 2],
  nonempty: [0, 1],
  regex: [1, 2],
  readonly: [0, 0],
  optional: [0, 0], nullable: [0, 0], nullish: [0, 0],
  default: [1, 1], catch: [1, 1],
}

const MAX_DIRECTIVE_LENGTH = 1024
const MAX_CHAIN_DEPTH = 20

type Invalid = { valid: false; reason: string }

type ValidationResult =
  | { valid: true; methods: string[] }
  | Invalid

type Failure = Invalid | null

interface Cursor {
  input: string
  pos: number
}

function invalid(reason: string): Invalid {
  return { valid: false, reason }
}

function peek(c: Cursor): string {
  return c.input[c.pos] ?? ''
}

function advance(c: Cursor): string {
  return c.input[c.pos++] ?? ''
}

function skipWhitespace(c: Cursor): void {
  while (c.pos < c.input.length && (c.input[c.pos] === ' ' || c.input[c.pos] === '\t')) {
    c.pos++
  }
}

function skipDigits(c: Cursor): void {
  while (c.pos < c.input.length && /[0-9]/.test(peek(c))) advance(c)
}

const STRING_ESCAPES = new Set(["'", '"', '\\'])

function isQuoteChar(ch: string): boolean {
  return ch === '"' || ch === "'"
}

function parseString(c: Cursor): Failure {
  const quote = peek(c)
  if (!isQuoteChar(quote)) return null
  advance(c)
  while (c.pos < c.input.length) {
    const ch = c.input[c.pos]
    if (ch === '\\') {
      const next = c.input[c.pos + 1]
      if (next !== undefined && STRING_ESCAPES.has(next)) {
        c.pos += 2
        continue
      }
      return invalid(`Invalid escape sequence "\\${next ?? ''}" in string`)
    }
    if (ch === quote) {
      advance(c)
      return null
    }
    if (ch.charCodeAt(0) < 32) {
      return invalid('Control character in string')
    }
    advance(c)
  }
  return invalid('Unterminated string')
}

function parseFraction(c: Cursor): Failure {
  if (peek(c) !== '.') return null
  advance(c)
  if (!/[0-9]/.test(peek(c))) {
    return invalid('Invalid number: expected digit after decimal point')
  }
  skipDigits(c)
  return null
}

function parseExponent(c: Cursor): Failure {
  if (peek(c) !== 'e' && peek(c) !== 'E') return null
  advance(c)
  if (peek(c) === '-' || peek(c) === '+') advance(c)
  if (!/[0-9]/.test(peek(c))) {
    return invalid('Invalid number: expected digit in exponent')
  }
  skipDigits(c)
  return null
}

function parseNumber(c: Cursor): Failure {
  const start = c.pos
  if (peek(c) === '-') advance(c)
  if (c.pos >= c.input.length || !/[0-9]/.test(peek(c))) {
    c.pos = start
    return null
  }
  if (peek(c) === '0' && c.pos + 1 < c.input.length && /[0-9]/.test(c.input[c.pos + 1])) {
    return invalid('Leading zeros not allowed in numbers')
  }
  skipDigits(c)
  return parseFraction(c) ?? parseExponent(c)
}

function regexCharClassState(ch: string, inCharClass: boolean): boolean {
  if (ch === '[' && !inCharClass) return true
  if (ch === ']' && inCharClass) return false
  return inCharClass
}

function skipRegexFlags(c: Cursor): void {
  while (c.pos < c.input.length && /[gimsuydv]/.test(peek(c))) {
    advance(c)
  }
}

function isRegexControlChar(ch: string): boolean {
  return ch.charCodeAt(0) < 32 && ch !== '\t'
}

function parseRegex(c: Cursor): Failure {
  advance(c)
  if (peek(c) === '/' || peek(c) === '*') {
    return invalid('Empty or comment-like regex pattern')
  }
  let inCharClass = false
  while (c.pos < c.input.length) {
    const ch = c.input[c.pos]
    if (ch === '\\') {
      if (c.pos + 1 >= c.input.length) {
        return invalid('Unterminated escape in regex')
      }
      c.pos += 2
      continue
    }
    if (ch === '/' && !inCharClass) {
      advance(c)
      skipRegexFlags(c)
      return null
    }
    if (isRegexControlChar(ch)) {
      return invalid('Control character in regex')
    }
    inCharClass = regexCharClassState(ch, inCharClass)
    c.pos++
  }
  return invalid('Unterminated regex literal')
}

function parseObjectKey(c: Cursor): Failure {
  skipWhitespace(c)
  const ch = peek(c)
  if (isQuoteChar(ch)) {
    return parseString(c)
  }
  if (/[a-zA-Z_]/.test(ch)) {
    while (c.pos < c.input.length && /[a-zA-Z0-9_]/.test(peek(c))) {
      advance(c)
    }
    return null
  }
  return invalid('Expected object key (identifier or string)')
}

function parseObjectEntry(c: Cursor): Failure {
  const keyErr = parseObjectKey(c)
  if (keyErr) return keyErr
  skipWhitespace(c)
  if (peek(c) !== ':') {
    return invalid('Expected ":" after object key')
  }
  advance(c)
  return parseArg(c)
}

function parseTrailingItems(
  c: Cursor,
  close: string,
  parseItem: (c: Cursor) => Failure,
): Failure {
  while (peek(c) === ',') {
    advance(c)
    skipWhitespace(c)
    if (peek(c) === close) break
    const err = parseItem(c)
    if (err) return err
    skipWhitespace(c)
  }
  return null
}

function parseDelimited(
  c: Cursor,
  close: string,
  parseItem: (c: Cursor) => Failure,
  closeReason: string,
): Failure {
  advance(c)
  skipWhitespace(c)
  if (peek(c) === close) {
    advance(c)
    return null
  }
  const firstErr = parseItem(c)
  if (firstErr) return firstErr
  skipWhitespace(c)
  const restErr = parseTrailingItems(c, close, parseItem)
  if (restErr) return restErr
  if (peek(c) !== close) {
    return invalid(closeReason)
  }
  advance(c)
  return null
}

function parseObject(c: Cursor): Failure {
  return parseDelimited(c, '}', parseObjectEntry, 'Expected "}" to close object')
}

function parseArray(c: Cursor): Failure {
  return parseDelimited(c, ']', parseArg, 'Expected "]" to close array')
}

function checkArgPrefix(ch: string): Failure {
  if (ch === '}') {
    return invalid('Unexpected "}" in directive args')
  }
  if (ch === '`') {
    return invalid('Template literals not allowed in directive args')
  }
  if (ch !== '' && ch.charCodeAt(0) < 32) {
    return invalid('Control character not allowed outside strings')
  }
  return null
}

const BOOLEAN_LITERALS = ['true', 'false']

const REJECTED_KEYWORDS: Array<[string, string]> = [
  ['NaN', 'NaN not allowed'],
  ['Infinity', 'Infinity not allowed'],
  ['null', 'null not allowed as argument value'],
]

function matchBooleanLiteral(c: Cursor): number {
  for (const word of BOOLEAN_LITERALS) {
    if (!c.input.startsWith(word, c.pos)) continue
    const after = c.input[c.pos + word.length]
    if (!after || !/[a-zA-Z0-9_]/.test(after)) return word.length
  }
  return 0
}

function parseBareArg(c: Cursor, ch: string): Failure {
  const boolLength = matchBooleanLiteral(c)
  if (boolLength > 0) {
    c.pos += boolLength
    return null
  }

  const rejected = REJECTED_KEYWORDS.find(([word]) => c.input.startsWith(word, c.pos))
  if (rejected) return invalid(rejected[1])

  if (ch === '+') {
    return invalid('"+" prefix not allowed on numbers')
  }

  if (/[a-zA-Z_]/.test(ch)) {
    return invalid('Identifiers not allowed as argument values')
  }

  return invalid(`Unexpected character "${ch}"`)
}

const ARG_PARSERS = new Map<string, (c: Cursor) => Failure>([
  ['"', parseString],
  ["'", parseString],
  ['/', parseRegex],
  ['{', parseObject],
  ['[', parseArray],
  ['-', parseNumber],
])

function parseArg(c: Cursor): Failure {
  skipWhitespace(c)
  const ch = peek(c)

  const prefixErr = checkArgPrefix(ch)
  if (prefixErr) return prefixErr

  const parser = ARG_PARSERS.get(ch)
  if (parser) return parser(c)

  if (/[0-9]/.test(ch)) return parseNumber(c)

  return parseBareArg(c, ch)
}

function readMethodName(c: Cursor): string | Invalid {
  if (peek(c) !== '.') {
    return invalid(`Expected "." at position ${c.pos}, got "${peek(c)}"`)
  }
  advance(c)

  if (!/[a-zA-Z_]/.test(peek(c))) {
    return invalid(`Expected method name after "." at position ${c.pos}`)
  }

  let ident = ''
  while (c.pos < c.input.length && /[a-zA-Z0-9_]/.test(peek(c))) {
    ident += advance(c)
  }

  if (!ALLOWED_ZOD_METHODS.has(ident)) {
    return invalid(`Unknown zod method: ${ident}`)
  }
  return ident
}

function parseCallArgs(c: Cursor, ident: string): number | Invalid {
  skipWhitespace(c)

  if (peek(c) !== '(') {
    return invalid(`Expected "(" after method "${ident}"`)
  }
  advance(c)

  skipWhitespace(c)

  let argCount = 0
  const countedArg = (cur: Cursor): Failure => {
    const err = parseArg(cur)
    if (!err) argCount++
    return err
  }

  if (peek(c) !== ')') {
    const argErr = countedArg(c)
    if (argErr) return argErr
    skipWhitespace(c)
    const restErr = parseTrailingItems(c, ')', countedArg)
    if (restErr) return restErr
  }

  if (peek(c) !== ')') {
    return invalid(`Expected ")" to close method "${ident}"`)
  }
  advance(c)
  return argCount
}

function checkArity(ident: string, argCount: number): Failure {
  const arity = METHOD_ARITY[ident]
  if (!arity) return null
  const [minArgs, maxArgs] = arity
  if (argCount >= minArgs && argCount <= maxArgs) return null
  if (minArgs === maxArgs) {
    return invalid(`Method "${ident}" expects ${minArgs} argument(s), got ${argCount}`)
  }
  return invalid(`Method "${ident}" expects ${minArgs}-${maxArgs} arguments, got ${argCount}`)
}

function parseMethodCall(c: Cursor): string | Invalid {
  const ident = readMethodName(c)
  if (typeof ident !== 'string') return ident

  const argCount = parseCallArgs(c, ident)
  if (typeof argCount !== 'number') return argCount

  return checkArity(ident, argCount) ?? ident
}

function checkDirectiveInput(raw: string): Failure {
  if (raw.length > MAX_DIRECTIVE_LENGTH) {
    return invalid('Directive exceeds maximum length')
  }
  const input = raw.trim()
  if (input.length === 0) {
    return invalid('Empty directive')
  }
  if (input[0] !== '.') {
    return invalid('Directive must start with "."')
  }
  return null
}

export function validateDirective(raw: string): ValidationResult {
  const inputErr = checkDirectiveInput(raw)
  if (inputErr) return inputErr

  const c: Cursor = { input: raw.trim(), pos: 0 }
  const methods: string[] = []

  while (c.pos < c.input.length) {
    skipWhitespace(c)
    if (c.pos >= c.input.length) break

    const method = parseMethodCall(c)
    if (typeof method !== 'string') return method

    methods.push(method)
    if (methods.length > MAX_CHAIN_DEPTH) {
      return invalid('Directive exceeds maximum chain depth')
    }
  }

  if (methods.length === 0) {
    return invalid('No method calls found')
  }

  return { valid: true, methods }
}
