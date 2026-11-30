import { z } from 'zod'
import type {
  TypeMap,
  EnumMap,
  ZodChains,
  ZodDefaults,
  InputOpts,
  ModelOpts,
  InputSchema,
  FieldMeta,
} from '../shared/types.js'
import { ShapeError } from '../shared/errors.js'
import { createBaseType } from './zod-type-map.js'
import {
  wrapWithInputCoercion,
  type ScalarBaseMap,
} from '../shared/scalar-base.js'
import {
  schemaProducesValueForUndefined,
  isZodSchema,
} from '../shared/utils.js'

const DEFAULT_MAX_CACHE = 500
const DEFAULT_MAX_DEPTH = 5

function lruGet(
  cache: Map<string, z.ZodTypeAny>,
  key: string,
): z.ZodTypeAny | undefined {
  const value = cache.get(key)
  if (value !== undefined) {
    cache.delete(key)
    cache.set(key, value)
  }
  return value
}

function lruSet(
  cache: Map<string, z.ZodTypeAny>,
  key: string,
  value: z.ZodTypeAny,
  maxSize: number,
): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > maxSize) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export interface NullabilityOptions {
  mode: 'create' | 'update'
  handlesUndefined: boolean
  allowNull?: boolean
}

function applyOptionalCreateNullability(
  fieldSchema: z.ZodTypeAny,
  handlesUndefined: boolean,
  allowNull: boolean,
): z.ZodTypeAny {
  if (handlesUndefined) {
    return allowNull ? fieldSchema.nullable() : fieldSchema
  }
  return allowNull ? fieldSchema.nullable().optional() : fieldSchema.optional()
}

function applyCreateNullability(
  fieldMeta: FieldMeta,
  fieldSchema: z.ZodTypeAny,
  handlesUndefined: boolean,
  allowNull: boolean,
): z.ZodTypeAny {
  if (!fieldMeta.isRequired) {
    return applyOptionalCreateNullability(
      fieldSchema,
      handlesUndefined,
      allowNull,
    )
  }
  if (fieldMeta.hasDefault) {
    return handlesUndefined ? fieldSchema : fieldSchema.optional()
  }
  return fieldSchema
}

export function applyCreateUpdateNullability(
  fieldMeta: FieldMeta,
  fieldSchema: z.ZodTypeAny,
  options: NullabilityOptions,
): z.ZodTypeAny {
  const { mode, handlesUndefined } = options
  const allowNull = options.allowNull ?? true

  if (mode === 'create') {
    return applyCreateNullability(
      fieldMeta,
      fieldSchema,
      handlesUndefined,
      allowNull,
    )
  }

  if (!fieldMeta.isRequired && allowNull) {
    return fieldSchema.nullable().optional()
  }

  return fieldSchema.optional()
}

function requireModelFields(typeMap: TypeMap, model: string) {
  const modelFields = typeMap[model]
  if (!modelFields) throw new ShapeError(`Unknown model: ${model}`)
  return modelFields
}

function validateInputPickField(
  modelFields: TypeMap[string],
  model: string,
  name: string,
): void {
  const meta = modelFields[name]
  if (!meta)
    throw new ShapeError(`Unknown field "${name}" on model "${model}"`)
  if (meta.isRelation)
    throw new ShapeError(
      `Field "${name}" cannot be used in input schema (relation field)`,
    )
  if (meta.isUpdatedAt)
    throw new ShapeError(
      `Field "${name}" cannot be used in input schema (updatedAt field)`,
    )
  if (meta.isUnsupported)
    throw new ShapeError(
      `Field "${name}" on model "${model}" has an Unsupported type and cannot be used in input schema`,
    )
}

function assertKnownFields(
  modelFields: TypeMap[string],
  model: string,
  names: readonly string[],
): void {
  for (const name of names) {
    if (!modelFields[name])
      throw new ShapeError(`Unknown field "${name}" on model "${model}"`)
  }
}

function selectInputFieldNames(
  modelFields: TypeMap[string],
  model: string,
  opts: InputOpts,
): string[] {
  const fieldNames = Object.keys(modelFields).filter((name) => {
    const meta = modelFields[name]
    return !meta.isRelation && !meta.isUpdatedAt && !meta.isUnsupported
  })

  if (opts.pick) {
    const pick = opts.pick
    for (const name of pick) validateInputPickField(modelFields, model, name)
    return fieldNames.filter((n) => pick.includes(n))
  }
  if (opts.omit) {
    const omit = opts.omit
    assertKnownFields(modelFields, model, omit)
    return fieldNames.filter((n) => !omit.includes(n))
  }
  return fieldNames
}

function validateModelPick(
  modelFields: TypeMap[string],
  model: string,
  pick: readonly string[],
  includeKeys: ReadonlySet<string>,
): void {
  for (const name of pick) {
    const meta = modelFields[name]
    if (!meta)
      throw new ShapeError(`Unknown field "${name}" on model "${model}"`)
    if (meta.isRelation && !includeKeys.has(name)) {
      throw new ShapeError(
        `Field "${name}" is a relation on model "${model}". Use include: { ${name}: ... } instead of pick.`,
      )
    }
    if (meta.isUnsupported)
      throw new ShapeError(
        `Field "${name}" on model "${model}" has an Unsupported type and cannot be used in output schema`,
      )
  }
}

function selectModelScalarNames(
  modelFields: TypeMap[string],
  opts: ModelOpts,
): string[] {
  const scalarNames = Object.keys(modelFields).filter((name) => {
    const meta = modelFields[name]
    return !meta.isRelation && !meta.isUnsupported
  })

  if (opts.pick) {
    const pick = opts.pick
    return scalarNames.filter((n) => pick.includes(n))
  }
  if (opts.omit) {
    const omit = opts.omit
    return scalarNames.filter((n) => !omit.includes(n))
  }
  return scalarNames
}

function resolveModelDepth(
  opts: ModelOpts,
  depth: number,
  maxDepth: number | undefined,
): number {
  if (opts.pick && opts.omit) {
    throw new ShapeError('ModelOpts cannot define both "pick" and "omit"')
  }

  const effectiveMaxDepth = maxDepth ?? opts.maxDepth ?? DEFAULT_MAX_DEPTH
  if (depth > effectiveMaxDepth) {
    throw new ShapeError(
      `Maximum include depth (${effectiveMaxDepth}) exceeded`,
    )
  }
  return effectiveMaxDepth
}

const countSchema = () => z.number().int().min(0)

function validateCountRelation(
  modelFields: TypeMap[string],
  model: string,
  relName: string,
): void {
  const meta = modelFields[relName]
  if (!meta)
    throw new ShapeError(
      `Unknown field "${relName}" on model "${model}" in _count`,
    )
  if (!meta.isRelation)
    throw new ShapeError(
      `Field "${relName}" is not a relation on model "${model}" in _count`,
    )
  if (!meta.isList)
    throw new ShapeError(
      `Field "${relName}" is a to-one relation on model "${model}" in _count. Only to-many relations support _count.`,
    )
}

function buildCountObjectSchema(
  modelFields: TypeMap[string],
  model: string,
  count: NonNullable<ModelOpts['_count']>,
): z.ZodTypeAny {
  const countFields: Record<string, z.ZodTypeAny> = {}
  if (count === true) {
    const listRelationNames = Object.keys(modelFields).filter(
      (n) => modelFields[n].isRelation && modelFields[n].isList,
    )
    for (const relName of listRelationNames) {
      countFields[relName] = countSchema()
    }
  } else {
    for (const relName of Object.keys(count)) {
      validateCountRelation(modelFields, model, relName)
      countFields[relName] = countSchema()
    }
  }
  return z.object(countFields)
}

export function createSchemaBuilder(
  typeMap: TypeMap,
  zodChains: ZodChains,
  enumMap: EnumMap,
  scalarBase: ScalarBaseMap,
  zodDefaults: ZodDefaults,
) {
  const chainCache = new Map<string, z.ZodTypeAny>()

  function applyZodChain(
    model: string,
    field: string,
    fieldMeta: FieldMeta,
    base: z.ZodTypeAny,
  ): z.ZodTypeAny {
    const chainFn = zodChains[model]?.[field]
    if (!chainFn) return base
    try {
      return chainFn(base)
    } catch (err: any) {
      throw new ShapeError(
        `Invalid @zod directive on ${model}.${field} (${fieldMeta.type}): ${err.message}`,
        { cause: err },
      )
    }
  }

  function buildFieldSchema(model: string, field: string): z.ZodTypeAny {
    const cacheKey = `${model}.${field}`

    const cached = lruGet(chainCache, cacheKey)
    if (cached) return cached

    const modelFields = requireModelFields(typeMap, model)

    const fieldMeta = modelFields[field]
    if (!fieldMeta)
      throw new ShapeError(`Unknown field "${field}" on model "${model}"`)

    const base = createBaseType(fieldMeta, enumMap, scalarBase)

    let result = applyZodChain(model, field, fieldMeta, base)

    if (
      !fieldMeta.isEnum &&
      !fieldMeta.isRelation &&
      !fieldMeta.isUnsupported
    ) {
      result = wrapWithInputCoercion(fieldMeta.type, fieldMeta.isList, result)
    }

    lruSet(chainCache, cacheKey, result, DEFAULT_MAX_CACHE)
    return result
  }

  function buildBaseFieldSchema(model: string, field: string): z.ZodTypeAny {
    const modelFields = requireModelFields(typeMap, model)

    const fieldMeta = modelFields[field]
    if (!fieldMeta)
      throw new ShapeError(`Unknown field "${field}" on model "${model}"`)

    return createBaseType(fieldMeta, enumMap, scalarBase)
  }

  function resolveInputField(
    model: string,
    name: string,
    opts: InputOpts,
    zodDefaultSet: ReadonlySet<string> | undefined,
  ): { baseSchema: z.ZodTypeAny; handlesUndefined: boolean } {
    const refine = opts.refine
    if (!refine?.[name]) {
      return {
        baseSchema: buildFieldSchema(model, name),
        handlesUndefined:
          zodDefaultSet !== undefined && zodDefaultSet.has(name),
      }
    }

    let refined: unknown
    try {
      refined = refine[name](buildBaseFieldSchema(model, name))
    } catch (err: any) {
      throw new ShapeError(
        `Refine function for "${model}.${name}" threw: ${err.message}`,
        { cause: err },
      )
    }
    if (!isZodSchema(refined)) {
      throw new ShapeError(
        `Refine function for "${model}.${name}" must return a Zod schema`,
      )
    }
    return {
      baseSchema: refined,
      handlesUndefined: schemaProducesValueForUndefined(refined),
    }
  }

  function buildInputSchema(model: string, opts: InputOpts): InputSchema {
    if (opts.pick && opts.omit) {
      throw new ShapeError('InputOpts cannot define both "pick" and "omit"')
    }

    const mode = opts.mode ?? 'create'
    const allowNull = opts.allowNull ?? true

    const modelFields = requireModelFields(typeMap, model)

    const zodDefaultFields = zodDefaults[model]
    const zodDefaultSet = zodDefaultFields
      ? new Set(zodDefaultFields)
      : undefined

    const fieldNames = selectInputFieldNames(modelFields, model, opts)

    const schemaMap: Record<string, z.ZodTypeAny> = {}

    for (const name of fieldNames) {
      const { baseSchema, handlesUndefined } = resolveInputField(
        model,
        name,
        opts,
        zodDefaultSet,
      )

      schemaMap[name] = applyCreateUpdateNullability(
        modelFields[name],
        baseSchema,
        { mode, handlesUndefined, allowNull },
      )
    }

    let schema = z.object(schemaMap).strict()

    if (opts.partial) {
      schema = schema.partial() as any
    }

    return {
      schema,
      parse(data: unknown): Record<string, unknown> {
        return schema.parse(data) as Record<string, unknown>
      },
    }
  }

  function buildOutputScalarSchema(fieldMeta: FieldMeta): z.ZodTypeAny {
    const fieldSchema = createBaseType(fieldMeta, enumMap, scalarBase)
    return fieldMeta.isRequired ? fieldSchema : fieldSchema.nullable()
  }

  function buildIncludeSchema(
    model: string,
    modelFields: TypeMap[string],
    relName: string,
    relOpts: ModelOpts,
    depth: number,
    effectiveMaxDepth: number,
  ): z.ZodTypeAny {
    const fieldMeta = modelFields[relName]
    if (!fieldMeta)
      throw new ShapeError(`Unknown field "${relName}" on model "${model}"`)
    if (!fieldMeta.isRelation)
      throw new ShapeError(
        `Field "${relName}" is not a relation on model "${model}"`,
      )

    const relatedModel = fieldMeta.type
    if (!typeMap[relatedModel]) {
      throw new ShapeError(
        `Related model "${relatedModel}" not found in type map`,
      )
    }
    const relSchema: z.ZodTypeAny = buildModelSchema(
      relatedModel,
      relOpts,
      depth + 1,
      effectiveMaxDepth,
    )
    if (fieldMeta.isList) return z.array(relSchema)
    if (!fieldMeta.isRequired) return relSchema.nullable()
    return relSchema
  }

  function buildModelSchema(
    model: string,
    opts: ModelOpts,
    depth = 0,
    maxDepth?: number,
  ): z.ZodObject<any> {
    const effectiveMaxDepth = resolveModelDepth(opts, depth, maxDepth)

    const modelFields = requireModelFields(typeMap, model)

    const includeKeys = new Set(Object.keys(opts.include ?? {}))

    if (opts.pick) validateModelPick(modelFields, model, opts.pick, includeKeys)
    if (opts.omit) assertKnownFields(modelFields, model, opts.omit)

    const schemaMap: Record<string, z.ZodTypeAny> = {}

    for (const name of selectModelScalarNames(modelFields, opts)) {
      schemaMap[name] = buildOutputScalarSchema(modelFields[name])
    }

    for (const [relName, relOpts] of Object.entries(opts.include ?? {})) {
      schemaMap[relName] = buildIncludeSchema(
        model,
        modelFields,
        relName,
        relOpts,
        depth,
        effectiveMaxDepth,
      )
    }

    if (opts._count) {
      schemaMap['_count'] = buildCountObjectSchema(
        modelFields,
        model,
        opts._count,
      )
    }

    let schema = z.object(schemaMap)
    if (opts.strict) {
      schema = schema.strict() as any
    }
    return schema
  }

  return {
    buildFieldSchema,
    buildBaseFieldSchema,
    buildInputSchema,
    buildModelSchema,
  }
}