import { z } from 'zod'
import { inspect } from 'node:util'
import type {
  TypeMap,
  EnumMap,
  FieldMeta,
  UniqueMap,
  UniqueConstraint,
} from '../shared/types.js'
import { ShapeError } from '../shared/errors.js'
import {
  COMBINATOR_KEYS,
  TO_MANY_RELATION_OPS,
  TO_ONE_RELATION_OPS,
} from '../shared/constants.js'
import { isForcedValue } from '../shared/constants.js'
import { createOperatorSchema } from './zod-type-map.js'
import { isPlainObject, coerceToArray } from '../shared/utils.js'
import type { WhereForced } from './query-builder-forced.js'
import { hasWhereForced, mergeWhereForced } from './query-builder-forced.js'
import { type ScalarBaseMap } from '../shared/scalar-base.js'
import { deepEqual } from '../shared/deep-equal.js'
import { buildDirectScalarSchema } from './direct-scalar-schema.js'

const UNSUPPORTED_WHERE_TYPES = new Set(['Bytes'])
const STRING_MODE_OPS = new Set([
  'contains',
  'startsWith',
  'endsWith',
  'equals',
])
const JSON_STRING_MODE_OPS = new Set([
  'string_contains',
  'string_starts_with',
  'string_ends_with',
])
const NEGATIVE_RELATION_OPS = new Set(['none', 'isNot'])
const MAX_WHERE_DEPTH = 10

export interface WhereBuiltResult {
  schema: z.ZodTypeAny | null
  forced: WhereForced
  forcedOnlyKeys: Set<string>
}

export interface UniqueWhereBuiltResult {
  // Usually a ZodObject, but a multi-selector unique where is refined to
  // "at least one selector present", which yields a ZodEffects wrapper.
  schema: z.ZodTypeAny | null
  forced: WhereForced
  forcedOnlyKeys: Set<string>
}

function formatValue(value: unknown): string {
  return inspect(value, { depth: 3, breakLength: Infinity })
}

function assertNoOperatorConflict(
  field: string,
  existing: Record<string, unknown>,
  ops: Record<string, unknown>,
): void {
  for (const [op, val] of Object.entries(ops)) {
    if (!(op in existing)) continue

    const existingVal = existing[op]
    if (!deepEqual(existingVal, val)) {
      throw new ShapeError(
        `Conflicting forced where values for "${field}.${op}": ` +
          `shape defines both ${formatValue(existingVal)} and ${formatValue(val)}`,
      )
    }
  }
}

function mergeScalarCondition(
  target: Record<string, unknown>,
  field: string,
  ops: unknown,
): void {
  const existing = target[field]

  if (existing === undefined) {
    target[field] = ops
    return
  }

  if (field === 'NOT') {
    const existingArr = Array.isArray(existing) ? existing : [existing]
    const sourceArr = Array.isArray(ops) ? ops : [ops]
    target[field] = [...existingArr, ...sourceArr]
    return
  }

  if (isPlainObject(existing) && isPlainObject(ops)) {
    assertNoOperatorConflict(field, existing, ops)
    Object.assign(existing, ops)
    return
  }

  if (!deepEqual(existing, ops)) {
    throw new ShapeError(`Conflicting forced where values for "${field}"`)
  }
}

function mergeScalarConditions(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  for (const [field, ops] of Object.entries(source)) {
    mergeScalarCondition(target, field, ops)
  }
}

function mergeRelationForcedMaps(
  target: Record<string, Record<string, WhereForced>>,
  source: Record<string, Record<string, WhereForced>>,
): void {
  for (const [relName, ops] of Object.entries(source)) {
    if (!target[relName]) {
      target[relName] = ops
      continue
    }
    for (const [op, forced] of Object.entries(ops)) {
      if (!target[relName][op]) {
        target[relName][op] = forced
      } else {
        mergeScalarConditions(
          target[relName][op].conditions,
          forced.conditions,
        )
        mergeRelationForcedMaps(
          target[relName][op].relations,
          forced.relations,
        )
      }
    }
  }
}

function isModeCompatibleOp(fieldType: string, op: string): boolean {
  if (fieldType === 'String') return STRING_MODE_OPS.has(op)
  if (fieldType === 'Json') return JSON_STRING_MODE_OPS.has(op)
  return false
}

function fillForcedPlaceholders(
  whereConfig: Record<string, unknown>,
  fieldSchemas: Record<string, z.ZodTypeAny>,
  scalarConditions: Record<string, unknown>,
  relationForced: Record<string, Record<string, WhereForced>>,
): Set<string> {
  const forcedOnlyKeys = new Set<string>()
  for (const key of Object.keys(whereConfig)) {
    if (COMBINATOR_KEYS.has(key)) continue
    if (!(key in fieldSchemas)) {
      forcedOnlyKeys.add(key)
    }
  }

  for (const key of Object.keys(scalarConditions)) {
    if (COMBINATOR_KEYS.has(key)) continue
    if (!(key in fieldSchemas)) {
      fieldSchemas[key] = z.object({}).strict().optional()
    }
  }

  for (const key of Object.keys(relationForced)) {
    if (!(key in fieldSchemas)) {
      fieldSchemas[key] = z.object({}).strict().optional()
    }
  }

  return forcedOnlyKeys
}

function buildCombinatorElementSchema(
  key: string,
  schema: z.ZodTypeAny,
  forced: WhereForced,
): z.ZodTypeAny {
  if (hasWhereForced(forced)) return schema

  return schema.refine(
    (v: any) =>
      v !== undefined &&
      v !== null &&
      Object.keys(v).some((k) => v[k] !== undefined),
    { message: `"${key}" member must specify at least one condition` },
  )
}

function buildCombinatorFieldSchema(
  key: string,
  elementSchema: z.ZodTypeAny,
): z.ZodTypeAny {
  if (key === 'NOT') {
    return z
      .union([
        elementSchema,
        z.preprocess(coerceToArray, z.array(elementSchema).min(1)),
      ])
      .optional()
  }

  return z
    .preprocess(coerceToArray, z.array(elementSchema).min(1))
    .optional()
}

function mergeCombinatorForced(
  key: 'AND' | 'OR' | 'NOT',
  forced: WhereForced,
  parentConditions: Record<string, unknown>,
  parentRelations: Record<string, Record<string, WhereForced>>,
): void {
  if (!hasWhereForced(forced)) return

  if (key === 'AND' || key === 'OR') {
    mergeScalarConditions(parentConditions, forced.conditions)
    mergeRelationForcedMaps(parentRelations, forced.relations)
    return
  }

  const notWhere = mergeWhereForced(undefined, forced)
  if (Object.keys(notWhere).length === 0) return

  const existing = parentConditions[key]
  if (!existing) {
    parentConditions[key] = notWhere
    return
  }

  parentConditions[key] = Array.isArray(existing)
    ? [...existing, notWhere]
    : [existing, notWhere]
}

function assertRelationFilterValue(
  key: string,
  value: unknown,
  model: string,
  allowedOps: ReadonlySet<string>,
): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ShapeError(
      `Relation filter for "${key}" must be an object with operators (some, every, none, is, isNot)`,
    )
  }

  if (Object.keys(value).length === 0) {
    throw new ShapeError(
      `Empty relation filter for "${key}" on model "${model}". Define at least one operator: ${[...allowedOps].join(', ')}`,
    )
  }
}

function assertRelationOpAllowed(
  key: string,
  op: string,
  fieldMeta: FieldMeta,
  allowedOps: ReadonlySet<string>,
): void {
  if (allowedOps.has(op)) return

  const allowed = [...allowedOps].join(', ')
  throw new ShapeError(
    `Operator "${op}" not supported for ${fieldMeta.isList ? 'to-many' : 'to-one'} relation "${key}". Allowed: ${allowed}`,
  )
}

function applyForcedNullOp(
  parentConditions: Record<string, unknown>,
  key: string,
  op: string,
): void {
  if (!TO_ONE_RELATION_OPS.has(op)) {
    throw new ShapeError(
      `Null value for operator "${op}" is only valid on to-one relation operators (is, isNot), not on "${key}"`,
    )
  }
  const existing = parentConditions[key]
  if (existing && isPlainObject(existing)) {
    existing[op] = null
  } else {
    parentConditions[key] = { [op]: null }
  }
}

function refineRelationOpSchema(
  key: string,
  op: string,
  schema: z.ZodTypeAny,
  forced: WhereForced,
): z.ZodTypeAny {
  if (hasWhereForced(forced)) return schema

  return schema.refine(
    (v: any) => v === undefined || Object.keys(v).length > 0,
    {
      message: `Relation filter "${key}.${op}" requires at least one condition`,
    },
  )
}

function buildRelationOpObjectSchema(
  key: string,
  opSchemas: Record<string, z.ZodTypeAny>,
  requireOne: boolean,
): z.ZodTypeAny {
  const clientOpKeys = Object.keys(opSchemas)
  const opObjSchema = z.object(opSchemas).strict()

  if (!requireOne) return opObjSchema.optional()

  return opObjSchema
    .refine(
      (v) =>
        clientOpKeys.some(
          (k) => (v as Record<string, unknown>)[k] !== undefined,
        ),
      { message: `At least one relation operator required for "${key}"` },
    )
    .optional()
}

interface ScalarOpState {
  opSchemas: Record<string, z.ZodTypeAny>
  fieldForced: Record<string, unknown>
  clientOpKeys: string[]
  hasModeCompatibleOp: boolean
  hasModeConfig: boolean
  modeConfigValue: unknown
}

function assertScalarOpsPresent(
  state: ScalarOpState,
  model: string,
  fieldName: string,
): void {
  if (state.clientOpKeys.length > 0) return
  if (Object.keys(state.fieldForced).length > 0) return

  if (state.hasModeConfig) {
    throw new ShapeError(
      `Where field "${fieldName}" on model "${model}" has "mode" but no operators. Add at least one compatible operator.`,
    )
  }
  throw new ShapeError(
    `Empty operator config for where field "${fieldName}" on model "${model}". Define at least one operator.`,
  )
}

function parseForcedMode(
  model: string,
  fieldName: string,
  modeConfigValue: unknown,
): unknown {
  const actualModeValue = isForcedValue(modeConfigValue)
    ? modeConfigValue.value
    : modeConfigValue
  const modeSchema = z.enum(['default', 'insensitive'])
  try {
    return modeSchema.parse(actualModeValue)
  } catch (err: any) {
    throw new ShapeError(
      `Invalid forced value for "${model}.${fieldName}.mode": ${err.message}`,
    )
  }
}

function applyScalarMode(
  state: ScalarOpState,
  model: string,
  fieldName: string,
): void {
  if (!state.hasModeConfig) {
    if (state.hasModeCompatibleOp) {
      state.opSchemas.mode = z.enum(['default', 'insensitive']).optional()
    }
    return
  }

  if (!state.hasModeCompatibleOp) {
    throw new ShapeError(
      `"mode" on where field "${fieldName}" on model "${model}" requires a compatible operator (String: contains, startsWith, endsWith, equals; Json: string_contains, string_starts_with, string_ends_with)`,
    )
  }

  if (state.modeConfigValue === true) {
    state.opSchemas.mode = z.enum(['default', 'insensitive']).optional()
    return
  }

  state.fieldForced.mode = parseForcedMode(
    model,
    fieldName,
    state.modeConfigValue,
  )
}

function combineUniqueSelectorSchema(
  model: string,
  fieldSchemas: Record<string, z.ZodTypeAny>,
  hasForcedConditions: boolean,
): z.ZodTypeAny | null {
  const selectorKeys = Object.keys(fieldSchemas)
  if (selectorKeys.length === 0) return null
  if (selectorKeys.length === 1) return z.object(fieldSchemas).strict()

  // Multiple unique selectors: Prisma's WhereUniqueInput accepts any one of
  // them, so each is optional and the client must provide at least one
  // (unless a forced selector already covers the constraint server-side).
  const optionalSchemas: Record<string, z.ZodTypeAny> = {}
  for (const [k, s] of Object.entries(fieldSchemas)) {
    optionalSchemas[k] = s.optional()
  }
  const objectSchema = z.object(optionalSchemas).strict()

  if (hasForcedConditions) return objectSchema

  return objectSchema.refine(
    (v: Record<string, unknown>) =>
      selectorKeys.some((k) => v[k] !== undefined),
    {
      message: `Unique where for model "${model}" must specify at least one selector: ${selectorKeys.join(', ')}`,
    },
  )
}

function assertCompoundFieldMeta(
  model: string,
  key: string,
  fieldName: string,
  fieldMeta: FieldMeta | undefined,
): FieldMeta {
  if (!fieldMeta) {
    throw new ShapeError(
      `Unknown field "${fieldName}" in compound unique selector "${model}.${key}"`,
    )
  }

  if (fieldMeta.isRelation) {
    throw new ShapeError(
      `Relation field "${fieldName}" cannot be used in compound unique selector "${model}.${key}"`,
    )
  }

  return fieldMeta
}

function assertCompoundFieldValue(
  model: string,
  key: string,
  fieldName: string,
  fieldValue: unknown,
): void {
  if (isForcedValue(fieldValue) || !isPlainObject(fieldValue)) return

  const operators = Object.keys(fieldValue)
  throw new ShapeError(
    `Invalid compound unique where shape for "${model}.${key}.${fieldName}". Prisma compound unique selectors do not accept filter operator objects${operators.length ? `: ${operators.join(', ')}` : ''}. Use direct values only.`,
  )
}

function resolveSingleUniqueField(
  model: string,
  key: string,
  fieldMeta: FieldMeta | undefined,
  uniqueMap: UniqueMap,
): FieldMeta {
  if (!fieldMeta) {
    const selectors = (uniqueMap[model] ?? [])
      .map((constraint) => constraint.selector)
      .join(', ')
    throw new ShapeError(
      `Unknown unique field or selector "${key}" on model "${model}"${selectors ? `. Unique selectors: ${selectors}` : ''}`,
    )
  }

  if (fieldMeta.isRelation) {
    throw new ShapeError(
      `Relation field "${key}" cannot be used in unique where for model "${model}"`,
    )
  }

  return fieldMeta
}

function assertSingleUniqueValue(
  model: string,
  key: string,
  value: unknown,
): void {
  if (isForcedValue(value) || !isPlainObject(value)) return

  const keys = Object.keys(value)

  if (keys.includes('equals')) {
    throw new ShapeError(
      `Invalid unique where shape for "${model}.${key}". Prisma WhereUniqueInput does not accept filter operator objects. Use { ${key}: true } instead of { ${key}: { equals: true } }.`,
    )
  }

  throw new ShapeError(
    `Invalid unique where shape for "${model}.${key}". Prisma WhereUniqueInput does not accept operators: ${keys.join(', ')}. Use a direct unique value shape, for example { ${key}: true }.`,
  )
}

function applyRelationFilterResult(
  key: string,
  model: string,
  opSchemas: Record<string, z.ZodTypeAny>,
  opForced: Record<string, WhereForced>,
  hasForcedNull: boolean,
  fieldSchemas: Record<string, z.ZodTypeAny>,
  parentRelations: Record<string, Record<string, WhereForced>>,
): void {
  const hasClientOps = Object.keys(opSchemas).length > 0
  const hasForcedOps = Object.keys(opForced).length > 0

  if (!hasClientOps && !hasForcedOps && !hasForcedNull) {
    throw new ShapeError(
      `Relation filter for "${key}" on model "${model}" produced no conditions. Define at least one nested field in the operator shape.`,
    )
  }

  if (hasClientOps) {
    fieldSchemas[key] = buildRelationOpObjectSchema(
      key,
      opSchemas,
      !hasForcedOps && !hasForcedNull,
    )
  }

  if (hasForcedOps) {
    parentRelations[key] = opForced
  }
}

function recordCompoundUniqueEntry(
  key: string,
  entry: { schema?: z.ZodTypeAny; forced?: Record<string, unknown> },
  fieldSchemas: Record<string, z.ZodTypeAny>,
  forcedConditions: Record<string, unknown>,
  forcedOnlyKeys: Set<string>,
): void {
  if (entry.schema) fieldSchemas[key] = entry.schema
  else forcedOnlyKeys.add(key)

  if (entry.forced) forcedConditions[key] = entry.forced
}

export function createWhereBuilder(
  typeMap: TypeMap,
  enumMap: EnumMap,
  scalarBase: ScalarBaseMap,
  uniqueMap: UniqueMap = {},
) {
  function processWhereEntry(
    key: string,
    value: unknown,
    model: string,
    modelFields: Record<string, FieldMeta>,
    fieldSchemas: Record<string, z.ZodTypeAny>,
    scalarConditions: Record<string, unknown>,
    relationForced: Record<string, Record<string, WhereForced>>,
    currentDepth: number,
  ): void {
    if (COMBINATOR_KEYS.has(key)) {
      processCombinator(
        key as 'AND' | 'OR' | 'NOT',
        value,
        model,
        fieldSchemas,
        scalarConditions,
        relationForced,
        currentDepth,
      )
      return
    }

    const fieldMeta = modelFields[key]
    if (!fieldMeta)
      throw new ShapeError(`Unknown field "${key}" on model "${model}"`)

    if (fieldMeta.isRelation) {
      processRelationFilter(
        key,
        value,
        fieldMeta,
        model,
        fieldSchemas,
        relationForced,
        currentDepth,
        scalarConditions,
      )
      return
    }

    if (UNSUPPORTED_WHERE_TYPES.has(fieldMeta.type) && !fieldMeta.isList) {
      throw new ShapeError(
        `${fieldMeta.type} field "${key}" cannot be used in where filters`,
      )
    }

    processScalarField(
      key,
      value,
      model,
      fieldMeta,
      fieldSchemas,
      scalarConditions,
    )
  }

  function buildWhereSchema(
    model: string,
    whereConfig: Record<string, unknown>,
    depth?: number,
  ): WhereBuiltResult {
    const currentDepth = depth ?? 0
    if (currentDepth > MAX_WHERE_DEPTH) {
      throw new ShapeError(
        `Where schema for model "${model}" exceeds maximum nesting depth (${MAX_WHERE_DEPTH}). Check for circular relation references in the shape.`,
      )
    }

    const modelFields = typeMap[model]
    if (!modelFields) throw new ShapeError(`Unknown model: ${model}`)

    const fieldSchemas: Record<string, z.ZodTypeAny> = {}
    const scalarConditions: Record<string, unknown> = {}
    const relationForced: Record<string, Record<string, WhereForced>> = {}

    for (const [key, value] of Object.entries(whereConfig)) {
      processWhereEntry(
        key,
        value,
        model,
        modelFields,
        fieldSchemas,
        scalarConditions,
        relationForced,
        currentDepth,
      )
    }

    const forcedOnlyKeys = fillForcedPlaceholders(
      whereConfig,
      fieldSchemas,
      scalarConditions,
      relationForced,
    )

    const schema =
      Object.keys(fieldSchemas).length > 0
        ? z.object(fieldSchemas).strict().optional()
        : null

    return {
      schema,
      forced: {
        conditions: scalarConditions,
        relations: relationForced,
      },
      forcedOnlyKeys,
    }
  }

  function processCombinator(
    key: 'AND' | 'OR' | 'NOT',
    value: unknown,
    model: string,
    fieldSchemas: Record<string, z.ZodTypeAny>,
    parentConditions: Record<string, unknown>,
    parentRelations: Record<string, Record<string, WhereForced>>,
    depth: number,
  ): void {
    if (!isPlainObject(value)) {
      throw new ShapeError(
        `"${key}" in where shape must be an object defining allowed fields`,
      )
    }

    const result = buildWhereSchema(model, value, depth + 1)

    if (!result.schema && !hasWhereForced(result.forced)) {
      throw new ShapeError(
        `Empty "${key}" combinator in where shape for model "${model}". Define at least one field.`,
      )
    }

    if (result.schema) {
      const elementSchema = buildCombinatorElementSchema(
        key,
        result.schema,
        result.forced,
      )
      fieldSchemas[key] = buildCombinatorFieldSchema(key, elementSchema)
    }

    mergeCombinatorForced(
      key,
      result.forced,
      parentConditions,
      parentRelations,
    )
  }

  function buildRelationOp(
    key: string,
    op: string,
    opValue: unknown,
    fieldMeta: FieldMeta,
    model: string,
    depth: number,
  ): { schema: z.ZodTypeAny | null; forced: WhereForced | null } {
    if (!isPlainObject(opValue)) {
      throw new ShapeError(
        `Relation filter operator "${op}" on "${key}" must be an object defining nested where fields, or null for to-one existence checks`,
      )
    }

    const nested = buildWhereSchema(fieldMeta.type, opValue, depth + 1)
    const nestedHasForced = hasWhereForced(nested.forced)

    if (!nested.schema && !nestedHasForced) {
      throw new ShapeError(
        `Empty nested where for relation "${key}.${op}" on model "${model}". Define at least one field.`,
      )
    }

    if (NEGATIVE_RELATION_OPS.has(op) && nested.schema && nestedHasForced) {
      throw new ShapeError(
        `Relation filter "${key}.${op}" on model "${model}" mixes client-controlled and forced conditions. ` +
          `Under negative relation operators (none, isNot), merging weakens the filter. ` +
          `Either move forced conditions to a separate top-level "${op}" branch, ` +
          `or make all conditions under this operator client-controlled or all forced.`,
      )
    }

    return {
      schema: nested.schema
        ? refineRelationOpSchema(key, op, nested.schema, nested.forced)
        : null,
      forced: nestedHasForced ? nested.forced : null,
    }
  }

  function processRelationFilter(
    key: string,
    value: unknown,
    fieldMeta: FieldMeta,
    model: string,
    fieldSchemas: Record<string, z.ZodTypeAny>,
    parentRelations: Record<string, Record<string, WhereForced>>,
    depth: number,
    parentConditions: Record<string, unknown>,
  ): void {
    const allowedOps = fieldMeta.isList
      ? TO_MANY_RELATION_OPS
      : TO_ONE_RELATION_OPS

    assertRelationFilterValue(key, value, model, allowedOps)

    const opSchemas: Record<string, z.ZodTypeAny> = {}
    const opForced: Record<string, WhereForced> = {}
    let hasForcedNull = false

    for (const [op, opValue] of Object.entries(value)) {
      assertRelationOpAllowed(key, op, fieldMeta, allowedOps)

      if (opValue === null) {
        applyForcedNullOp(parentConditions, key, op)
        hasForcedNull = true
        continue
      }

      const built = buildRelationOp(key, op, opValue, fieldMeta, model, depth)
      if (built.schema) opSchemas[op] = built.schema
      if (built.forced) opForced[op] = built.forced
    }

    applyRelationFilterResult(
      key,
      model,
      opSchemas,
      opForced,
      hasForcedNull,
      fieldSchemas,
      parentRelations,
    )
  }

  function parseForcedScalarOp(
    model: string,
    fieldName: string,
    fieldMeta: FieldMeta,
    op: string,
    opValue: unknown,
  ): unknown {
    const actualOpValue = isForcedValue(opValue) ? opValue.value : opValue
    const opSchema = createOperatorSchema(fieldMeta, op, enumMap, scalarBase)
    try {
      return opSchema.parse(actualOpValue)
    } catch (err: any) {
      throw new ShapeError(
        `Invalid forced value for "${model}.${fieldName}.${op}": ${err.message}`,
      )
    }
  }

  function collectScalarOps(
    model: string,
    fieldName: string,
    fieldMeta: FieldMeta,
    operators: Record<string, unknown>,
  ): ScalarOpState {
    const state: ScalarOpState = {
      opSchemas: {},
      fieldForced: {},
      clientOpKeys: [],
      hasModeCompatibleOp: false,
      hasModeConfig: false,
      modeConfigValue: undefined,
    }

    for (const [op, opValue] of Object.entries(operators)) {
      if (op === 'mode') {
        state.hasModeConfig = true
        state.modeConfigValue = opValue
        continue
      }

      if (opValue === true) {
        state.opSchemas[op] = createOperatorSchema(
          fieldMeta,
          op,
          enumMap,
          scalarBase,
        ).optional()
        state.clientOpKeys.push(op)
      } else {
        state.fieldForced[op] = parseForcedScalarOp(
          model,
          fieldName,
          fieldMeta,
          op,
          opValue,
        )
      }

      if (!fieldMeta.isList && isModeCompatibleOp(fieldMeta.type, op)) {
        state.hasModeCompatibleOp = true
      }
    }

    return state
  }

  function buildClientScalarSchema(
    fieldName: string,
    fieldMeta: FieldMeta,
    opSchemas: Record<string, z.ZodTypeAny>,
    clientOpKeys: string[],
  ): z.ZodTypeAny {
    const opObj = z.object(opSchemas).strict()
    const refined = opObj.refine(
      (v) =>
        clientOpKeys.some(
          (k) => (v as Record<string, unknown>)[k] !== undefined,
        ),
      {
        message: `At least one operator required for where field "${fieldName}"`,
      },
    )

    if ('equals' in opSchemas && fieldMeta.type !== 'Json') {
      const equalsBase = createOperatorSchema(
        fieldMeta,
        'equals',
        enumMap,
        scalarBase,
      )
      return z.union([refined, equalsBase]).optional()
    }

    return refined.optional()
  }

  function processScalarField(
    fieldName: string,
    operators: unknown,
    model: string,
    fieldMeta: FieldMeta,
    fieldSchemas: Record<string, z.ZodTypeAny>,
    scalarConditions: Record<string, unknown>,
  ): void {
    if (!isPlainObject(operators)) {
      throw new ShapeError(
        `Where config for scalar field "${fieldName}" on model "${model}" must be an object of operators`,
      )
    }

    const state = collectScalarOps(model, fieldName, fieldMeta, operators)

    assertScalarOpsPresent(state, model, fieldName)
    applyScalarMode(state, model, fieldName)

    if (state.clientOpKeys.length > 0) {
      fieldSchemas[fieldName] = buildClientScalarSchema(
        fieldName,
        fieldMeta,
        state.opSchemas,
        state.clientOpKeys,
      )
    }

    if (Object.keys(state.fieldForced).length > 0) {
      scalarConditions[fieldName] = state.fieldForced
    }
  }

  function getUniqueConstraint(
    model: string,
    selector: string,
  ): UniqueConstraint | null {
    return (
      (uniqueMap[model] ?? []).find(
        (constraint) => constraint.selector === selector,
      ) ?? null
    )
  }

  function buildUniqueWhereFieldSchema(
    fieldMeta: FieldMeta,
    allowNullableFilter: boolean,
  ): z.ZodTypeAny {
    const schema = buildDirectScalarSchema(fieldMeta, enumMap, scalarBase)

    if (allowNullableFilter && !fieldMeta.isRequired) {
      return schema.nullable()
    }

    return schema
  }

  function parseForcedUniqueValue(
    model: string,
    fieldName: string,
    fieldMeta: FieldMeta,
    value: unknown,
    allowNullableFilter: boolean,
  ): unknown {
    const schema = buildUniqueWhereFieldSchema(
      fieldMeta,
      allowNullableFilter,
    )
    const actual = isForcedValue(value) ? value.value : value

    try {
      return schema.parse(actual)
    } catch (err: any) {
      throw new ShapeError(
        `Invalid forced value for unique where "${model}.${fieldName}": ${err.message}`,
      )
    }
  }

  function assertCompoundSelectorConfig(
    model: string,
    selector: string,
    constraint: UniqueConstraint,
    value: unknown,
  ): Record<string, unknown> {
    const actual = isForcedValue(value) ? value.value : value

    if (!isPlainObject(actual)) {
      throw new ShapeError(
        `Compound unique selector "${model}.${selector}" must be an object with fields: ${constraint.fields.join(', ')}`,
      )
    }

    const allowed = new Set(constraint.fields)
    const keys = Object.keys(actual)

    for (const key of keys) {
      if (!allowed.has(key)) {
        throw new ShapeError(
          `Unknown field "${key}" in compound unique selector "${model}.${selector}". Allowed fields: ${constraint.fields.join(', ')}`,
        )
      }
    }

    for (const field of constraint.fields) {
      if (!(field in actual)) {
        throw new ShapeError(
          `Missing field "${field}" in compound unique selector "${model}.${selector}"`,
        )
      }
    }

    return actual
  }

  function buildCompoundUniqueEntry(
    model: string,
    key: string,
    constraint: UniqueConstraint,
    value: unknown,
    modelFields: Record<string, FieldMeta>,
  ): { schema?: z.ZodTypeAny; forced?: Record<string, unknown> } {
    const compoundConfig = assertCompoundSelectorConfig(
      model,
      key,
      constraint,
      value,
    )

    const nestedSchemas: Record<string, z.ZodTypeAny> = {}
    const forcedCompound: Record<string, unknown> = {}

    for (const fieldName of constraint.fields) {
      const fieldMeta = assertCompoundFieldMeta(
        model,
        key,
        fieldName,
        modelFields[fieldName],
      )
      const fieldValue = compoundConfig[fieldName]

      assertCompoundFieldValue(model, key, fieldName, fieldValue)

      if (fieldValue === true) {
        nestedSchemas[fieldName] = buildUniqueWhereFieldSchema(fieldMeta, false)
      } else {
        forcedCompound[fieldName] = parseForcedUniqueValue(
          model,
          fieldName,
          fieldMeta,
          fieldValue,
          false,
        )
      }
    }

    return {
      schema:
        Object.keys(nestedSchemas).length > 0
          ? z.object(nestedSchemas).strict()
          : undefined,
      forced:
        Object.keys(forcedCompound).length > 0 ? forcedCompound : undefined,
    }
  }

  function processUniqueWhereEntry(
    model: string,
    key: string,
    value: unknown,
    modelFields: Record<string, FieldMeta>,
    fieldSchemas: Record<string, z.ZodTypeAny>,
    forcedConditions: Record<string, unknown>,
    forcedOnlyKeys: Set<string>,
  ): void {
    if (COMBINATOR_KEYS.has(key)) {
      throw new ShapeError(
        `Combinator "${key}" is not supported in unique where for model "${model}"`,
      )
    }

    const constraint = getUniqueConstraint(model, key)

    if (constraint && constraint.fields.length > 1) {
      const entry = buildCompoundUniqueEntry(
        model,
        key,
        constraint,
        value,
        modelFields,
      )

      recordCompoundUniqueEntry(
        key,
        entry,
        fieldSchemas,
        forcedConditions,
        forcedOnlyKeys,
      )
      return
    }

    const fieldMeta = resolveSingleUniqueField(
      model,
      key,
      modelFields[key],
      uniqueMap,
    )

    assertSingleUniqueValue(model, key, value)

    if (value === true) {
      fieldSchemas[key] = buildUniqueWhereFieldSchema(fieldMeta, true)
      return
    }

    forcedConditions[key] = parseForcedUniqueValue(
      model,
      key,
      fieldMeta,
      value,
      true,
    )
    forcedOnlyKeys.add(key)
  }

  function buildUniqueWhereSchema(
    model: string,
    whereConfig: Record<string, unknown>,
  ): UniqueWhereBuiltResult {
    const modelFields = typeMap[model]
    if (!modelFields) throw new ShapeError(`Unknown model: ${model}`)

    const fieldSchemas: Record<string, z.ZodTypeAny> = {}
    const forcedConditions: Record<string, unknown> = {}
    const forcedOnlyKeys = new Set<string>()

    for (const [key, value] of Object.entries(whereConfig)) {
      processUniqueWhereEntry(
        model,
        key,
        value,
        modelFields,
        fieldSchemas,
        forcedConditions,
        forcedOnlyKeys,
      )
    }

    return {
      schema: combineUniqueSelectorSchema(
        model,
        fieldSchemas,
        Object.keys(forcedConditions).length > 0,
      ),
      forced: {
        conditions: forcedConditions,
        relations: {},
      },
      forcedOnlyKeys,
    }
  }

  return { buildWhereSchema, buildUniqueWhereSchema }
}