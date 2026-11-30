import { z } from 'zod'
import type {
  FieldMeta,
  TypeMap,
  EnumMap,
  NestedArgs,
  OrderByFieldConfig,
} from '../shared/types.js'
import { ShapeError } from '../shared/errors.js'
import { isPlainObject } from '../shared/utils.js'
import { deepClone } from '../shared/deep-clone.js'
import { buildRelationArgsSkeleton } from '../shared/projection-defaults.js'
import type { WhereForced, ForcedTree } from './query-builder-forced.js'
import { hasWhereForced } from './query-builder-forced.js'
import type { WhereBuiltResult } from './query-builder-where.js'
import {
  strictObjectRequiringOne,
  assertAllowedKeys,
} from '../shared/zod-helpers.js'

type ProjectionMode = 'include' | 'select'

const KNOWN_NESTED_KEYS: Record<ProjectionMode, Set<string>> = {
  include: new Set([
    'where',
    'include',
    'select',
    'orderBy',
    'cursor',
    'take',
    'skip',
  ]),
  select: new Set([
    'select',
    'include',
    'where',
    'orderBy',
    'cursor',
    'take',
    'skip',
  ]),
}

const KNOWN_COUNT_SELECT_ENTRY_KEYS = new Set(['where'])
const MAX_PROJECTION_DEPTH = 10

export interface BuiltProjectionResult {
  schema: z.ZodTypeAny
  forcedTree: Record<string, ForcedTree>
  forcedCountWhere: Record<string, WhereForced>
}

export type BuiltIncludeResult = BuiltProjectionResult
export type BuiltSelectResult = BuiltProjectionResult

interface ProjectionDeps {
  buildWhereSchema(
    model: string,
    config: Record<string, unknown>,
  ): WhereBuiltResult
  buildOrderBySchema(
    model: string,
    config: Record<string, OrderByFieldConfig>,
  ): z.ZodTypeAny
  buildCursorSchema(
    model: string,
    config: Record<string, unknown>,
  ): z.ZodTypeAny
  buildTakeSchema(
    config: number | { max: number; default?: number },
  ): z.ZodTypeAny
}

function hasDefinedKeys(v: Record<string, unknown>): boolean {
  return Object.values(v).some((value) => value !== undefined)
}

function wrapRelationSchema(
  nestedObj: z.ZodTypeAny,
  skeleton: Record<string, unknown>,
): z.ZodTypeAny {
  const collapsed = nestedObj.transform((v) =>
    isPlainObject(v) && !hasDefinedKeys(v) ? true : v,
  )

  return z.preprocess(
    (v) => (v === true ? deepClone(skeleton) : v),
    collapsed,
  )
}

function buildRelationWhere(
  relatedType: string,
  whereConfig: Record<string, unknown>,
  context: string,
  buildWhereSchema: ProjectionDeps['buildWhereSchema'],
): { schema: z.ZodTypeAny | null; forced: WhereForced } {
  if (Object.keys(whereConfig).length === 0) {
    throw new ShapeError(
      `Empty "where" in ${context}. Define at least one field.`,
    )
  }

  const { schema, forced } = buildWhereSchema(relatedType, whereConfig)

  if (!schema && !hasWhereForced(forced)) {
    throw new ShapeError(
      `"where" in ${context} produced no schema and no forced conditions. Define at least one field.`,
    )
  }

  return { schema, forced }
}

type CountSelectConfig = Record<string, true | Record<string, unknown>>

function readCountSelect(
  model: string,
  config: true | Record<string, unknown>,
): CountSelectConfig {
  if (!isPlainObject(config) || !('select' in config)) {
    throw new ShapeError(
      `Invalid _count config on model "${model}". Expected true or { select: { ... } }`,
    )
  }

  assertAllowedKeys(
    config,
    new Set(['select']),
    (key) =>
      `Unknown key "${key}" in _count config on model "${model}". Only "select" is allowed.`,
  )

  if (!isPlainObject(config.select)) {
    throw new ShapeError(
      `Invalid _count.select on model "${model}". Expected a plain object with relation field keys.`,
    )
  }

  const selectObj = config.select as CountSelectConfig

  if (Object.keys(selectObj).length === 0) {
    throw new ShapeError(
      `Empty _count.select on model "${model}". Define at least one relation field.`,
    )
  }

  return selectObj
}

function assertCountRelationField(
  model: string,
  fieldName: string,
  fieldMeta: FieldMeta | undefined,
): FieldMeta {
  if (!fieldMeta)
    throw new ShapeError(
      `Unknown field "${fieldName}" on model "${model}" in _count.select`,
    )
  if (!fieldMeta.isRelation)
    throw new ShapeError(
      `Field "${fieldName}" is not a relation on model "${model}" in _count.select`,
    )
  if (!fieldMeta.isList)
    throw new ShapeError(
      `Field "${fieldName}" is a to-one relation on model "${model}" in _count.select. Only to-many relations support _count.`,
    )

  return fieldMeta
}

function buildCountEntry(
  model: string,
  fieldName: string,
  fieldMeta: FieldMeta,
  fieldConfig: true | Record<string, unknown>,
  buildWhereSchema: ProjectionDeps['buildWhereSchema'],
): { schema: z.ZodTypeAny; forced?: WhereForced } {
  if (fieldConfig === true) {
    return { schema: z.literal(true).optional() }
  }

  if (!isPlainObject(fieldConfig)) {
    throw new ShapeError(
      `Invalid config for _count.select.${fieldName} on model "${model}". Expected true or { where: { ... } }`,
    )
  }

  if (Object.keys(fieldConfig).length === 0) {
    throw new ShapeError(
      `Empty config for _count.select.${fieldName} on model "${model}". Use true or { where: { ... } }.`,
    )
  }

  assertAllowedKeys(
    fieldConfig,
    KNOWN_COUNT_SELECT_ENTRY_KEYS,
    (key) =>
      `Unknown key "${key}" in _count.select.${fieldName} on model "${model}". Allowed: ${[...KNOWN_COUNT_SELECT_ENTRY_KEYS].join(', ')}`,
  )

  if (!fieldConfig.where) {
    return { schema: z.literal(true).optional() }
  }

  const { schema: whereSchema, forced } = buildRelationWhere(
    fieldMeta.type,
    fieldConfig.where as Record<string, unknown>,
    `_count.select.${fieldName} on model "${model}"`,
    buildWhereSchema,
  )
  const nestedSchemas: Record<string, z.ZodTypeAny> = {}
  if (whereSchema) nestedSchemas['where'] = whereSchema
  const nestedObj = z.object(nestedSchemas).strict()

  return {
    schema: z.union([z.literal(true), nestedObj]).optional(),
    forced: hasWhereForced(forced) ? forced : undefined,
  }
}

function assertProjectionLimits(
  mode: ProjectionMode,
  model: string,
  projectionConfig: Record<string, true | NestedArgs>,
  currentDepth: number,
): void {
  if (currentDepth > MAX_PROJECTION_DEPTH) {
    throw new ShapeError(
      `${mode === 'include' ? 'Include' : 'Select'} schema for model "${model}" exceeds maximum nesting depth (${MAX_PROJECTION_DEPTH}). Check for circular relation references in the shape.`,
    )
  }

  if (Object.keys(projectionConfig).length === 0) {
    throw new ShapeError(
      `Empty ${mode} config on model "${model}". Define at least one ${mode === 'include' ? 'relation' : 'field'}.`,
    )
  }
}

function resolveProjectionField(
  mode: ProjectionMode,
  model: string,
  fieldName: string,
  fieldMeta: FieldMeta | undefined,
): FieldMeta {
  if (!fieldMeta)
    throw new ShapeError(`Unknown field "${fieldName}" on model "${model}"`)

  if (mode === 'include' && !fieldMeta.isRelation) {
    throw new ShapeError(
      `Field "${fieldName}" is not a relation on model "${model}"`,
    )
  }

  return fieldMeta
}

function assertNestedArgsConfig(
  mode: ProjectionMode,
  model: string,
  fieldName: string,
  fieldMeta: FieldMeta,
  config: NestedArgs,
  contextLabel: string,
): void {
  const allowedNestedKeys = KNOWN_NESTED_KEYS[mode]

  assertAllowedKeys(
    config,
    allowedNestedKeys,
    (key) =>
      `Unknown key "${key}" in ${contextLabel}. Allowed: ${[...allowedNestedKeys].join(', ')}`,
  )

  if (config.select && config.include) {
    throw new ShapeError(
      `Nested ${mode} for "${fieldName}" cannot define both "select" and "include".`,
    )
  }

  if (
    !fieldMeta.isList &&
    (config.where ||
      config.orderBy ||
      config.cursor ||
      config.take ||
      config.skip)
  ) {
    throw new ShapeError(
      `Relation "${fieldName}" on model "${model}" is to-one. Only "select" and "include" are supported for to-one nested reads, not where/orderBy/cursor/take/skip.`,
    )
  }
}

export function createProjectionBuilder(
  typeMap: TypeMap,
  _enumMap: EnumMap,
  deps: ProjectionDeps,
) {
  function buildIncludeCountSchema(
    model: string,
    config: true | Record<string, unknown>,
  ): {
    schema: z.ZodTypeAny
    forcedCountWhere: Record<string, WhereForced>
  } {
    const modelFields = typeMap[model]
    if (!modelFields) throw new ShapeError(`Unknown model: ${model}`)

    if (config === true) {
      return { schema: z.literal(true).optional(), forcedCountWhere: {} }
    }

    const selectObj = readCountSelect(model, config)

    const countSelectFields: Record<string, z.ZodTypeAny> = {}
    const forcedCountWhere: Record<string, WhereForced> = {}

    for (const [fieldName, fieldConfig] of Object.entries(selectObj)) {
      const fieldMeta = assertCountRelationField(
        model,
        fieldName,
        modelFields[fieldName],
      )
      const entry = buildCountEntry(
        model,
        fieldName,
        fieldMeta,
        fieldConfig,
        deps.buildWhereSchema,
      )

      countSelectFields[fieldName] = entry.schema
      if (entry.forced) forcedCountWhere[fieldName] = entry.forced
    }

    const selectSchema = strictObjectRequiringOne(
      countSelectFields,
      '_count.select must specify at least one field',
    )

    return {
      schema: z.object({ select: selectSchema }).strict().optional(),
      forcedCountWhere,
    }
  }

  function applyNestedProjection(
    mode: ProjectionMode,
    relatedType: string,
    projectionConfig: Record<string, true | NestedArgs>,
    depth: number,
    nestedSchemas: Record<string, z.ZodTypeAny>,
    relForced: ForcedTree,
  ): void {
    const nested = buildProjectionSchema(
      mode,
      relatedType,
      projectionConfig,
      depth + 1,
    )
    nestedSchemas[mode] = nested.schema
    if (Object.keys(nested.forcedTree).length > 0)
      relForced[mode] = nested.forcedTree
    if (Object.keys(nested.forcedCountWhere).length > 0) {
      relForced._countWhere = nested.forcedCountWhere
      relForced._countWherePlacement = mode
    }
  }

  function applyNestedListArgs(
    relatedType: string,
    config: NestedArgs,
    context: string,
    nestedSchemas: Record<string, z.ZodTypeAny>,
  ): void {
    if (config.orderBy) {
      nestedSchemas['orderBy'] = deps.buildOrderBySchema(
        relatedType,
        config.orderBy,
      )
    }

    if (config.cursor) {
      nestedSchemas['cursor'] = deps.buildCursorSchema(
        relatedType,
        config.cursor,
      )
    }

    if ('take' in config && config.take !== undefined) {
      nestedSchemas['take'] = deps.buildTakeSchema(config.take)
    }

    if ('skip' in config && config.skip !== undefined) {
      if (config.skip !== true) {
        throw new ShapeError(`Nested "skip" in ${context} must be true`)
      }
      nestedSchemas['skip'] = z.number().int().min(0).optional()
    }
  }

  function buildNestedRelSchemas(
    relatedType: string,
    config: NestedArgs,
    depth: number,
    context: string,
  ): {
    nestedSchemas: Record<string, z.ZodTypeAny>
    relForced: ForcedTree
  } {
    const nestedSchemas: Record<string, z.ZodTypeAny> = {}
    const relForced: ForcedTree = {}

    if (config.where) {
      const { schema: whereSchema, forced } = buildRelationWhere(
        relatedType,
        config.where as Record<string, unknown>,
        context,
        deps.buildWhereSchema,
      )
      if (whereSchema) nestedSchemas['where'] = whereSchema
      if (hasWhereForced(forced)) relForced.where = forced
    }

    if (config.include) {
      applyNestedProjection(
        'include',
        relatedType,
        config.include,
        depth,
        nestedSchemas,
        relForced,
      )
    }

    if (config.select) {
      applyNestedProjection(
        'select',
        relatedType,
        config.select,
        depth,
        nestedSchemas,
        relForced,
      )
    }

    applyNestedListArgs(relatedType, config, context, nestedSchemas)

    return { nestedSchemas, relForced }
  }

  function buildProjectionEntry(
    mode: ProjectionMode,
    model: string,
    fieldName: string,
    fieldMeta: FieldMeta,
    config: true | NestedArgs,
    currentDepth: number,
  ): { schema: z.ZodTypeAny; forced?: ForcedTree } {
    if (config === true) {
      return { schema: z.literal(true).optional() }
    }

    if (mode === 'select' && !fieldMeta.isRelation) {
      throw new ShapeError(
        `Nested select args only valid for relations, not scalar "${fieldName}" on model "${model}"`,
      )
    }

    const contextLabel = `nested ${mode} for "${fieldName}" on model "${model}"`

    assertNestedArgsConfig(
      mode,
      model,
      fieldName,
      fieldMeta,
      config,
      contextLabel,
    )

    const { nestedSchemas, relForced } = buildNestedRelSchemas(
      fieldMeta.type,
      config,
      currentDepth,
      contextLabel,
    )
    const nestedObj = z.object(nestedSchemas).strict()

    return {
      schema: wrapRelationSchema(
        nestedObj,
        buildRelationArgsSkeleton(config),
      ).optional(),
      forced: Object.keys(relForced).length > 0 ? relForced : undefined,
    }
  }

  function buildProjectionSchema(
    mode: ProjectionMode,
    model: string,
    projectionConfig: Record<string, true | NestedArgs>,
    depth?: number,
  ): BuiltProjectionResult {
    const currentDepth = depth ?? 0
    assertProjectionLimits(mode, model, projectionConfig, currentDepth)

    const modelFields = typeMap[model]
    if (!modelFields) throw new ShapeError(`Unknown model: ${model}`)

    const fieldSchemas: Record<string, z.ZodTypeAny> = {}
    const forcedTree: Record<string, ForcedTree> = {}
    let topLevelForcedCountWhere: Record<string, WhereForced> = {}

    for (const [fieldName, config] of Object.entries(projectionConfig)) {
      if (fieldName === '_count') {
        const countResult = buildIncludeCountSchema(
          model,
          config as true | Record<string, unknown>,
        )
        fieldSchemas['_count'] = countResult.schema
        topLevelForcedCountWhere = countResult.forcedCountWhere
        continue
      }

      const fieldMeta = resolveProjectionField(
        mode,
        model,
        fieldName,
        modelFields[fieldName],
      )
      const entry = buildProjectionEntry(
        mode,
        model,
        fieldName,
        fieldMeta,
        config,
        currentDepth,
      )

      fieldSchemas[fieldName] = entry.schema
      if (entry.forced) forcedTree[fieldName] = entry.forced
    }

    const schema =
      Object.keys(fieldSchemas).length > 0
        ? strictObjectRequiringOne(
            fieldSchemas,
            `${mode} must specify at least one field`,
          ).optional()
        : z.object(fieldSchemas).strict().optional()

    return {
      schema,
      forcedTree,
      forcedCountWhere: topLevelForcedCountWhere,
    }
  }

  function buildIncludeSchema(
    model: string,
    includeConfig: Record<string, true | NestedArgs>,
    depth?: number,
  ): BuiltIncludeResult {
    return buildProjectionSchema('include', model, includeConfig, depth)
  }

  function buildSelectSchema(
    model: string,
    selectConfig: Record<string, true | NestedArgs>,
    depth?: number,
  ): BuiltSelectResult {
    return buildProjectionSchema('select', model, selectConfig, depth)
  }

  return {
    buildIncludeSchema,
    buildSelectSchema,
    buildIncludeCountSchema,
    buildProjectionSchema,
  }
}