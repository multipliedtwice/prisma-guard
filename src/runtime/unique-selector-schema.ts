import { z } from 'zod'
import type {
  TypeMap,
  UniqueMap,
  UniqueConstraint,
  EnumMap,
} from '../shared/types.js'
import { ShapeError } from '../shared/errors.js'
import { type ScalarBaseMap } from '../shared/scalar-base.js'
import { isPlainObject } from '../shared/utils.js'
import { formatUniqueConstraints } from '../shared/unique-constraints.js'
import { buildDirectScalarSchema } from './direct-scalar-schema.js'

type SelectorScope = {
  parentModel: string
  parentField: string
  relatedModel: string
  context: string
  modelFields: TypeMap[string]
  constraints: readonly UniqueConstraint[]
  enumMap: EnumMap
  scalarBase: ScalarBaseMap
}

function validateCompoundConfig(
  scope: SelectorScope,
  key: string,
  value: unknown,
  constraint: UniqueConstraint,
): void {
  const { parentModel, parentField, context } = scope
  if (!isPlainObject(value)) {
    throw new ShapeError(
      `Compound unique selector "${key}" in ${context} on "${parentModel}.${parentField}" must be an object with fields: ${constraint.fields.join(', ')}`,
    )
  }

  const allowed = new Set(constraint.fields)
  for (const nestedKey of Object.keys(value)) {
    if (!allowed.has(nestedKey)) {
      throw new ShapeError(
        `Unknown field "${nestedKey}" in compound unique selector "${key}" on "${parentModel}.${parentField}". Allowed: ${constraint.fields.join(', ')}`,
      )
    }
  }

  for (const field of constraint.fields) {
    if (!(field in value)) {
      throw new ShapeError(
        `Missing field "${field}" in compound unique selector "${key}" on "${parentModel}.${parentField}"`,
      )
    }

    if (value[field] !== true) {
      throw new ShapeError(
        `Field "${field}" in compound unique selector "${key}" on "${parentModel}.${parentField}" must be true`,
      )
    }
  }
}

function buildCompoundSelectorSchema(
  scope: SelectorScope,
  key: string,
  value: unknown,
  constraint: UniqueConstraint,
): z.ZodTypeAny {
  validateCompoundConfig(scope, key, value, constraint)

  const nestedSchemas: Record<string, z.ZodTypeAny> = {}
  for (const field of constraint.fields) {
    const fieldMeta = scope.modelFields[field]
    if (!fieldMeta) {
      throw new ShapeError(
        `Unknown field "${field}" on related model "${scope.relatedModel}"`,
      )
    }
    if (fieldMeta.isRelation) {
      throw new ShapeError(
        `Relation field "${field}" cannot be used in compound unique selector`,
      )
    }
    nestedSchemas[field] = buildDirectScalarSchema(
      fieldMeta,
      scope.enumMap,
      scope.scalarBase,
    )
  }

  return z.object(nestedSchemas).strict().optional()
}

function buildSingleSelectorSchema(
  scope: SelectorScope,
  key: string,
  value: unknown,
): z.ZodTypeAny {
  const { parentModel, parentField, relatedModel, context, constraints } = scope
  const singleConstraint = constraints.find(
    (c) => c.fields.length === 1 && c.fields[0] === key && c.selector === key,
  )

  if (!singleConstraint) {
    const available = formatUniqueConstraints(constraints)
    throw new ShapeError(
      `Field "${key}" in ${context} on "${parentModel}.${parentField}" is not a unique selector on model "${relatedModel}". Available: ${available}`,
    )
  }

  if (value !== true) {
    throw new ShapeError(
      `Field "${key}" in ${context} on "${parentModel}.${parentField}" must be true`,
    )
  }

  const fieldMeta = scope.modelFields[key]
  if (!fieldMeta) {
    throw new ShapeError(
      `Unknown field "${key}" on related model "${relatedModel}"`,
    )
  }
  if (fieldMeta.isRelation) {
    throw new ShapeError(
      `Relation field "${key}" cannot be used in unique selector`,
    )
  }

  return buildDirectScalarSchema(
    fieldMeta,
    scope.enumMap,
    scope.scalarBase,
  ).optional()
}

function buildSelectorFieldSchema(
  scope: SelectorScope,
  key: string,
  value: unknown,
): z.ZodTypeAny {
  const compoundConstraint = scope.constraints.find(
    (c) => c.selector === key && c.fields.length > 1,
  )
  if (compoundConstraint) {
    return buildCompoundSelectorSchema(scope, key, value, compoundConstraint)
  }
  return buildSingleSelectorSchema(scope, key, value)
}

export function buildUniqueSelectorSchema(
  parentModel: string,
  parentField: string,
  relatedModel: string,
  config: Record<string, unknown>,
  typeMap: TypeMap,
  uniqueMap: UniqueMap,
  enumMap: EnumMap,
  scalarBase: ScalarBaseMap,
  context: string,
): z.ZodObject<any> {
  const modelFields = typeMap[relatedModel]
  if (!modelFields) {
    throw new ShapeError(
      `Unknown related model "${relatedModel}" for ${context} on "${parentModel}.${parentField}"`,
    )
  }

  const constraints = uniqueMap[relatedModel] ?? []

  if (constraints.length === 0) {
    throw new ShapeError(
      `${context} on "${parentModel}.${parentField}" requires related model "${relatedModel}" to have at least one unique constraint`,
    )
  }

  const configKeys = Object.keys(config)

  if (configKeys.length === 0) {
    throw new ShapeError(
      `${context} on "${parentModel}.${parentField}" must define at least one unique selector. Available: ${formatUniqueConstraints(constraints)}`,
    )
  }

  const scope: SelectorScope = {
    parentModel,
    parentField,
    relatedModel,
    context,
    modelFields,
    constraints,
    enumMap,
    scalarBase,
  }

  const fieldSchemas: Record<string, z.ZodTypeAny> = {}
  const fieldKeys: string[] = []

  for (const [key, value] of Object.entries(config)) {
    fieldSchemas[key] = buildSelectorFieldSchema(scope, key, value)
    fieldKeys.push(key)
  }

  return z
    .object(fieldSchemas)
    .strict()
    .refine(
      (v) =>
        fieldKeys.some((k) => (v as Record<string, unknown>)[k] !== undefined),
      {
        message: `${context} on "${parentModel}.${parentField}" requires at least one unique selector value`,
      },
    ) as unknown as z.ZodObject<any>
}
