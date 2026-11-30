import type { ZodError, ZodIssue } from 'zod'

export class PolicyError extends Error {
  readonly status = 403
  readonly code = 'POLICY_DENIED'
  constructor(message = 'Access denied', options?: ErrorOptions) {
    super(message, options)
    this.name = 'PolicyError'
  }
}

export class ShapeError extends Error {
  readonly status = 400
  readonly code = 'SHAPE_INVALID'
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ShapeError'
  }
}

export class CallerError extends Error {
  readonly status = 400
  readonly code = 'CALLER_UNKNOWN'
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CallerError'
  }
}

type IssueFields = Record<string, unknown>
type IssueFormatter = (
  path: string,
  raw: IssueFields,
  issue: ZodIssue,
) => string | undefined

function readUnionBranches(raw: IssueFields): ZodIssue[][] | null {
  const errors = raw.errors as ZodIssue[][] | undefined
  const unionErrors = raw.unionErrors as ZodError[] | undefined
  if (Array.isArray(errors) && errors.length > 0) return errors
  if (Array.isArray(unionErrors) && unionErrors.length > 0) {
    return unionErrors.map((ue) => ue.issues)
  }
  return null
}

const formatUnion: IssueFormatter = (path, raw) => {
  const branchIssues = readUnionBranches(raw)
  if (!branchIssues) return `${path}No matching variant`
  const branches = branchIssues
    .map((issues, i) => {
      const nested = issues.map(formatIssue).join(', ')
      return `branch ${i + 1}: [${nested}]`
    })
    .join(' | ')
  return `${path}No matching variant (${branches})`
}

const formatUnrecognizedKeys: IssueFormatter = (path, raw) => {
  const keys = raw.keys as string[] | undefined
  if (keys && keys.length > 0) {
    return `${path}Unrecognized key(s): ${keys.join(', ')}`
  }
  return undefined
}

const formatInvalidType: IssueFormatter = (path, raw) => {
  const { expected, received } = raw
  if (expected && received) {
    return `${path}Expected ${expected}, received ${received}`
  }
  if (expected) return `${path}Expected ${expected}`
  return undefined
}

const formatInvalidEnum: IssueFormatter = (path, raw) => {
  const options = raw.options as string[] | undefined
  if (options) {
    return `${path}Invalid value. Expected one of: ${options.join(', ')}`
  }
  return undefined
}

const formatInvalidFormat: IssueFormatter = (path, raw) => {
  if (raw.format) return `${path}Invalid ${raw.format} format`
  return undefined
}

const formatInvalidValue: IssueFormatter = (path, raw) => {
  const values = raw.values as string[] | undefined
  if (values) {
    return `${path}Invalid value. Expected one of: ${values.join(', ')}`
  }
  return undefined
}

function boundFormatter(
  field: 'minimum' | 'maximum',
  messages: Record<string, (bound: unknown) => string>,
): IssueFormatter {
  return (path, raw, issue) => {
    const bound = raw[field]
    const origin = raw.origin ?? raw.type
    const message =
      typeof origin === 'string' && Object.hasOwn(messages, origin)
        ? messages[origin]
        : undefined
    if (message && bound !== undefined) return `${path}${message(bound)}`
    return `${path}${issue.message}`
  }
}

const formatTooSmall = boundFormatter('minimum', {
  string: (n) => `String must contain at least ${n} character(s)`,
  array: (n) => `Array must contain at least ${n} element(s)`,
  number: (n) => `Number must be >= ${n}`,
})

const formatTooBig = boundFormatter('maximum', {
  string: (n) => `String must contain at most ${n} character(s)`,
  array: (n) => `Array must contain at most ${n} element(s)`,
  number: (n) => `Number must be <= ${n}`,
})

const ISSUE_FORMATTERS: Record<string, IssueFormatter> = {
  invalid_union: formatUnion,
  unrecognized_keys: formatUnrecognizedKeys,
  invalid_type: formatInvalidType,
  invalid_enum_value: formatInvalidEnum,
  too_small: formatTooSmall,
  too_big: formatTooBig,
  invalid_format: formatInvalidFormat,
  invalid_value: formatInvalidValue,
}

function formatIssue(issue: ZodIssue): string {
  const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
  const code: string = issue.code
  const formatter = Object.hasOwn(ISSUE_FORMATTERS, code)
    ? ISSUE_FORMATTERS[code]
    : undefined
  const formatted = formatter?.(path, { ...issue }, issue)
  return formatted ?? `${path}${issue.message}`
}

export function formatZodError(err: ZodError): string {
  return err.issues.map(formatIssue).join('; ')
}

function isZodErrorLike(err: unknown): err is ZodError {
  return !!err && typeof err === 'object' && 'issues' in err
}

export function wrapZod(err: unknown, context: string): never {
  if (err instanceof ShapeError) {
    throw new ShapeError(`${context}: ${err.message}`, { cause: err })
  }
  if (isZodErrorLike(err)) {
    throw new ShapeError(`${context}: ${formatZodError(err)}`, { cause: err })
  }
  throw err
}

export function wrapParseError(err: unknown, context: string): never {
  return wrapZod(err, context)
}

export function toShapeError(err: unknown, prefix = 'Validation failed'): Error {
  if (isZodErrorLike(err)) {
    return new ShapeError(`${prefix}: ${formatZodError(err)}`, { cause: err })
  }
  return err as Error
}