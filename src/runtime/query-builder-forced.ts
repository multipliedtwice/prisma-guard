import { z } from 'zod'
import type { UniqueMap } from '../shared/types.js'
import { isPlainObject } from '../shared/utils.js'
import { deepClone } from '../shared/deep-clone.js'
import { ShapeError, wrapParseError } from '../shared/errors.js'
import { isForcedValue } from '../shared/constants.js'
import { deepEqual } from '../shared/deep-equal.js'
import {
  formatUniqueConstraints,
  type UniqueConstraintMeta,
} from '../shared/unique-constraints.js'

export interface WhereForced {
  conditions: Record<string, unknown>
  relations: Record<string, Record<string, WhereForced>>
}

export const EMPTY_WHERE_FORCED: WhereForced = {
  conditions: {},
  relations: {},
}

export function hasWhereForced(f: WhereForced): boolean {
  return (
    Object.keys(f.conditions).length > 0 || Object.keys(f.relations).length > 0
  )
}

export interface ForcedTree {
  where?: WhereForced
  include?: Record<string, ForcedTree>
  select?: Record<string, ForcedTree>
  _countWhere?: Record<string, WhereForced>
  _countWherePlacement?: 'include' | 'select'
}

export interface BuiltShape {
  zodSchema: z.ZodObject<any>
  forcedWhere: WhereForced
  forcedOnlyWhereKeys: Set<string>
  forcedIncludeTree: Record<string, ForcedTree>
  forcedSelectTree: Record<string, ForcedTree>
  forcedIncludeCountWhere: Record<string, WhereForced>
  forcedSelectCountWhere: Record<string, WhereForced>
}

type UniqueConstraintLike =
  | UniqueConstraintMeta
  | { readonly selector: string; readonly fields: readonly string[] }

function tryInlineForcedField(
  result: Record<string, unknown>,
  field: string,
  forcedValue: unknown,
): boolean {
  if (!(field in result)) return false
  if (!isPlainObject(forcedValue)) return false

  const existing = result[field]

  if (!isPlainObject(existing)) {
    const merged: Record<string, unknown> = { equals: existing }
    for (const [op, value] of Object.entries(forcedValue)) {
      merged[op] = deepClone(value)
    }
    result[field] = merged
    return true
  }

  const merged: Record<string, unknown> = { ...existing }

  for (const [op, value] of Object.entries(forcedValue)) {
    if (op in merged) {
      if (!deepEqual(merged[op], value)) {
        throw new ShapeError(
          `Conflicting where values for "${field}.${op}": client provided a different value than the forced shape`,
        )
      }
      continue
    }
    merged[op] = deepClone(value)
  }

  result[field] = merged
  return true
}

function mergeForcedRelations(
  result: Record<string, unknown>,
  relations: Record<string, Record<string, WhereForced>>,
): void {
  for (const [relName, opMap] of Object.entries(relations)) {
    if (!result[relName] || typeof result[relName] !== 'object') {
      result[relName] = {}
    }

    const relObj = result[relName] as Record<string, unknown>

    for (const [op, nestedForced] of Object.entries(opMap)) {
      relObj[op] = mergeWhereForced(
        relObj[op] as Record<string, unknown> | undefined,
        nestedForced,
      )
    }
  }
}

function mergeForcedNot(
  result: Record<string, unknown>,
  forcedValue: unknown,
): void {
  const existing = result.NOT
  const forcedArr = Array.isArray(forcedValue)
    ? forcedValue.map(deepClone)
    : [deepClone(forcedValue)]

  if (existing === undefined) {
    result.NOT = forcedArr.length === 1 ? forcedArr[0] : forcedArr
    return
  }

  const existingArr = Array.isArray(existing) ? existing : [existing]
  result.NOT = [...existingArr, ...forcedArr]
}

function mergeForcedConditions(
  result: Record<string, unknown>,
  conditions: Record<string, unknown>,
): Record<string, unknown> {
  const remaining: Record<string, unknown> = {}

  for (const [field, forcedValue] of Object.entries(conditions)) {
    if (field === 'NOT') {
      mergeForcedNot(result, forcedValue)
      continue
    }

    const inlined = tryInlineForcedField(result, field, forcedValue)
    if (!inlined) {
      remaining[field] = deepClone(forcedValue)
    }
  }

  return remaining
}

export function mergeWhereForced(
  where: Record<string, unknown> | undefined,
  forced: WhereForced,
): Record<string, unknown> {
  if (!hasWhereForced(forced)) return where ?? {}

  const result: Record<string, unknown> = where ? deepClone(where) : {}

  mergeForcedRelations(result, forced.relations)

  if (Object.keys(forced.conditions).length === 0) return result

  const remaining = mergeForcedConditions(result, forced.conditions)

  if (Object.keys(remaining).length === 0) return result
  if (Object.keys(result).length === 0) return remaining

  return { AND: [result, remaining] }
}

function mergeUniqueValue(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  const cloned = deepClone(value)

  if (!(key in target)) {
    target[key] = cloned
    return
  }

  const existing = target[key]

  if (isPlainObject(existing) && isPlainObject(cloned)) {
    const merged = { ...existing }

    for (const [nestedKey, nestedValue] of Object.entries(cloned)) {
      if (
        nestedKey in merged &&
        !deepEqual(merged[nestedKey], nestedValue)
      ) {
        throw new ShapeError(
          `Conflicting unique where value for "${key}.${nestedKey}"`,
        )
      }

      merged[nestedKey] = nestedValue
    }

    target[key] = merged
    return
  }

  if (!deepEqual(existing, cloned)) {
    throw new ShapeError(`Conflicting unique where value for "${key}"`)
  }
}

export function mergeUniqueWhereForced(
  where: Record<string, unknown> | undefined,
  forced: WhereForced,
): Record<string, unknown> {
  if (!hasWhereForced(forced)) return where ?? {}

  if (Object.keys(forced.relations).length > 0) {
    throw new ShapeError(
      'Unique where forced conditions cannot contain relation filters',
    )
  }

  const result: Record<string, unknown> = where ? deepClone(where) : {}

  for (const [key, value] of Object.entries(forced.conditions)) {
    mergeUniqueValue(result, key, value)
  }

  return result
}

function omitWhere(bodyObj: Record<string, unknown>): Record<string, unknown> {
  const { where: _, ...rest } = bodyObj
  return rest
}

function resolveForcedOnlyWhereBody(
  bodyObj: Record<string, unknown>,
  built: BuiltShape,
  modelName?: string,
): Record<string, unknown> {
  const context = modelName ? ` on model "${modelName}"` : ''

  if (!hasWhereForced(built.forcedWhere)) {
    throw new ShapeError(`Guard shape does not allow "where"${context}`)
  }

  if (!isPlainObject(bodyObj.where)) {
    throw new ShapeError(`Invalid "where"${context}: must be a plain object`)
  }

  const remaining = stripUniqueWhereForcedInput(
    bodyObj.where as Record<string, unknown>,
    built.forcedWhere,
  )

  if (Object.keys(remaining).length > 0) {
    throw new ShapeError(
      `Guard shape where${context} contains only forced conditions. Client where input is not accepted.`,
    )
  }

  return omitWhere(bodyObj)
}

function resolveUniqueForcedWhereBody(
  bodyObj: Record<string, unknown>,
  built: BuiltShape,
): Record<string, unknown> {
  const where = stripUniqueWhereForcedInput(
    bodyObj.where as Record<string, unknown>,
    built.forcedWhere,
  )

  if (Object.keys(where).length === 0) return omitWhere(bodyObj)

  return { ...bodyObj, where }
}

function resolveForcedOnlyKeysWhereBody(
  bodyObj: Record<string, unknown>,
  built: BuiltShape,
): Record<string, unknown> {
  const where = { ...(bodyObj.where as Record<string, unknown>) }

  for (const key of built.forcedOnlyWhereKeys) {
    delete where[key]
  }

  if (Object.keys(where).length === 0 && hasWhereForced(built.forcedWhere)) {
    return omitWhere(bodyObj)
  }

  return { ...bodyObj, where }
}

function resolveWhereBody(
  bodyObj: Record<string, unknown>,
  built: BuiltShape,
  isUniqueMethod: boolean,
  modelName?: string,
): unknown {
  if (bodyObj.where === undefined || bodyObj.where === null) {
    return omitWhere(bodyObj)
  }

  if (!('where' in built.zodSchema.shape)) {
    return resolveForcedOnlyWhereBody(bodyObj, built, modelName)
  }

  const whereIsObject = isPlainObject(bodyObj.where)

  if (isUniqueMethod && hasWhereForced(built.forcedWhere) && whereIsObject) {
    return resolveUniqueForcedWhereBody(bodyObj, built)
  }

  if (built.forcedOnlyWhereKeys.size > 0 && whereIsObject) {
    return resolveForcedOnlyKeysWhereBody(bodyObj, built)
  }

  return bodyObj
}

function resolveParseableBody(
  built: BuiltShape,
  body: unknown,
  isUniqueMethod: boolean,
  modelName?: string,
): unknown {
  if (!isPlainObject(body)) return body

  const bodyObj = body as Record<string, unknown>

  if ('select' in bodyObj && 'include' in bodyObj) {
    throw new ShapeError('Request cannot define both "include" and "select"')
  }

  if (!('where' in bodyObj)) return body

  return resolveWhereBody(bodyObj, built, isUniqueMethod, modelName)
}

function parseBuiltShape(
  built: BuiltShape,
  parseable: unknown,
  modelName?: string,
): Record<string, unknown> {
  try {
    return built.zodSchema.parse(parseable) as Record<string, unknown>
  } catch (err) {
    return wrapParseError(
      err,
      modelName ? `Invalid query on model "${modelName}"` : 'Invalid query',
    )
  }
}

function applyForcedCountWhereAt(
  validated: Record<string, unknown>,
  key: 'include' | 'select',
  countWhere: Record<string, WhereForced>,
): void {
  if (Object.keys(countWhere).length === 0) return

  const container = validated[key] as Record<string, unknown> | undefined
  if (container) applyForcedCountWhere(container, countWhere)
}

function applyForcedParts(
  validated: Record<string, unknown>,
  built: BuiltShape,
  isUniqueMethod: boolean,
): void {
  if (hasWhereForced(built.forcedWhere)) {
    const where = validated.where as Record<string, unknown> | undefined
    validated.where = isUniqueMethod
      ? mergeUniqueWhereForced(where, built.forcedWhere)
      : mergeWhereForced(where, built.forcedWhere)
  }

  if (Object.keys(built.forcedIncludeTree).length > 0) {
    applyForcedTree(validated, 'include', built.forcedIncludeTree)
  }

  if (Object.keys(built.forcedSelectTree).length > 0) {
    applyForcedTree(validated, 'select', built.forcedSelectTree)
  }

  applyForcedCountWhereAt(validated, 'include', built.forcedIncludeCountWhere)
  applyForcedCountWhereAt(validated, 'select', built.forcedSelectCountWhere)
}

export function applyBuiltShape(
  built: BuiltShape,
  body: unknown,
  isUniqueMethod: boolean,
  modelName?: string,
): Record<string, unknown> {
  const parseable = resolveParseableBody(
    built,
    body,
    isUniqueMethod,
    modelName,
  )
  const validated = parseBuiltShape(built, parseable, modelName)

  applyForcedParts(validated, built, isUniqueMethod)

  return validated
}

function buildCountForPlacement(
  countWhere: Record<string, WhereForced>,
): Record<string, unknown> {
  const countSelect: Record<string, unknown> = {}

  for (const [countRel, countForced] of Object.entries(countWhere)) {
    countSelect[countRel] = { where: mergeWhereForced(undefined, countForced) }
  }

  return { _count: { select: countSelect } }
}

function collectSubtree(
  forced: ForcedTree,
): Record<string, unknown> {
  const nested: Record<string, unknown> = {}

  if (forced.where && hasWhereForced(forced.where)) {
    nested.where = mergeWhereForced(undefined, forced.where)
  }

  if (forced.include) {
    nested.include = buildForcedOnlyContainer(forced.include)
  }

  if (forced.select) {
    nested.select = buildForcedOnlyContainer(forced.select)
  }

  if (forced._countWhere && Object.keys(forced._countWhere).length > 0) {
    const placement = forced._countWherePlacement ?? 'include'
    if (!nested[placement]) nested[placement] = {}
    const placementObj = nested[placement] as Record<string, unknown>
    Object.assign(placementObj, buildCountForPlacement(forced._countWhere))
  }

  return nested
}

function expandForcedRelTrue(
  relName: string,
  forced: ForcedTree,
): unknown {
  const expanded = collectSubtree(forced)

  if (forced.include) {
    applyForcedTree(expanded, 'include', forced.include)
  }
  if (forced.select) {
    applyForcedTree(expanded, 'select', forced.select)
  }

  if (expanded.include && expanded.select) {
    throw new ShapeError(
      `Forced tree for relation "${relName}" produces both "include" and "select". Prisma does not allow both at the same level.`,
    )
  }

  return Object.keys(expanded).length > 0 ? expanded : true
}

function mergeForcedContainer(
  relObj: Record<string, unknown>,
  key: 'include' | 'select',
  tree: Record<string, ForcedTree>,
): void {
  if (!relObj[key]) {
    relObj[key] = buildForcedOnlyContainer(tree)
  }
  applyForcedTree(relObj, key, tree)
}

function mergeForcedRelCountWhere(
  relObj: Record<string, unknown>,
  forced: ForcedTree,
): void {
  const countWhere = forced._countWhere
  if (!countWhere || Object.keys(countWhere).length === 0) return

  const placement = forced._countWherePlacement ?? 'include'
  const existing = relObj[placement]
  let placementObj: Record<string, unknown>

  if (!isPlainObject(existing)) {
    placementObj = {}
    relObj[placement] = placementObj
  } else {
    placementObj = existing as Record<string, unknown>
  }

  if (!('_count' in placementObj)) {
    Object.assign(placementObj, buildCountForPlacement(countWhere))
  } else {
    applyForcedCountWhere(placementObj, countWhere)
  }
}

function applyForcedToRelValue(
  relName: string,
  relVal: unknown,
  forced: ForcedTree,
): unknown {
  if (relVal === true) return expandForcedRelTrue(relName, forced)

  if (!isPlainObject(relVal)) return relVal

  const relObj = relVal as Record<string, unknown>

  if (forced.where && hasWhereForced(forced.where)) {
    relObj.where = mergeWhereForced(
      relObj.where as Record<string, unknown> | undefined,
      forced.where,
    )
  }

  if (forced.include) mergeForcedContainer(relObj, 'include', forced.include)
  if (forced.select) mergeForcedContainer(relObj, 'select', forced.select)

  mergeForcedRelCountWhere(relObj, forced)

  if (relObj.include && relObj.select) {
    throw new ShapeError(
      `Relation "${relName}" has both "include" and "select" after forced tree merge. Prisma does not allow both at the same level.`,
    )
  }

  return relObj
}

export function applyForcedTree(
  validated: Record<string, unknown>,
  key: 'include' | 'select',
  tree: Record<string, ForcedTree>,
): void {
  const container = validated[key] as Record<string, unknown> | undefined
  if (!container) return

  for (const [relName, forced] of Object.entries(tree)) {
    const relVal = container[relName]
    if (relVal === undefined) continue

    container[relName] = applyForcedToRelValue(relName, relVal, forced)
  }
}

function buildForcedOnlyContainer(
  tree: Record<string, ForcedTree>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}

  for (const [relName, forced] of Object.entries(tree)) {
    const nested = collectSubtree(forced)
    result[relName] = Object.keys(nested).length > 0 ? nested : true
  }

  return result
}

export function applyForcedCountWhere(
  container: Record<string, unknown>,
  forcedCountWhere: Record<string, WhereForced>,
): void {
  const countVal = container._count
  if (!countVal || countVal === true || !isPlainObject(countVal)) return

  const countObj = countVal as Record<string, unknown>
  const selectVal = countObj.select

  if (!selectVal || !isPlainObject(selectVal)) return

  const selectObj = selectVal as Record<string, unknown>

  for (const [relName, forced] of Object.entries(forcedCountWhere)) {
    const relVal = selectObj[relName]

    if (relVal === undefined) {
      selectObj[relName] = { where: mergeWhereForced(undefined, forced) }
      continue
    }

    if (relVal === true) {
      selectObj[relName] = { where: mergeWhereForced(undefined, forced) }
      continue
    }

    if (isPlainObject(relVal)) {
      const relObj = relVal as Record<string, unknown>

      relObj.where = mergeWhereForced(
        relObj.where as Record<string, unknown> | undefined,
        forced,
      )
    }
  }
}

function collectAndFieldKeys(value: unknown, keys: Set<string>): void {
  const items = Array.isArray(value) ? value : [value]

  for (const item of items) {
    if (!isPlainObject(item)) continue

    for (const k of collectWhereFieldKeys(item)) {
      keys.add(k)
    }
  }
}

function collectWhereFieldKeys(
  where: Record<string, unknown>,
): Set<string> {
  const keys = new Set<string>()

  for (const [key, value] of Object.entries(where)) {
    if (key === 'AND') {
      collectAndFieldKeys(value, keys)
    } else if (key !== 'OR' && key !== 'NOT') {
      keys.add(key)
    }
  }

  return keys
}

function resolvedWhereCoversConstraint(
  where: Record<string, unknown>,
  constraint: UniqueConstraintLike,
): boolean {
  if (constraint.fields.length === 1) {
    const value = where[constraint.fields[0]]
    return value !== null && value !== undefined
  }

  const value = where[constraint.selector]
  if (!isPlainObject(value)) return false

  return constraint.fields.every(
    (field) => value[field] !== null && value[field] !== undefined,
  )
}

export function validateResolvedUniqueWhere(
  model: string,
  where: Record<string, unknown>,
  method: string,
  uniqueMap: UniqueMap,
): void {
  const constraints = uniqueMap[model]
  if (!constraints || constraints.length === 0) return

  const covered = constraints.some((constraint) =>
    resolvedWhereCoversConstraint(where, constraint),
  )

  if (!covered) {
    throw new ShapeError(
      `${method} on model "${model}" requires resolved where to cover a unique constraint: ${formatUniqueConstraints(constraints)}`,
    )
  }
}

function assertUniqueFieldMeta(
  model: string,
  field: string,
  typeMap: Record<string, Record<string, { isRelation: boolean }>>,
): void {
  const fieldMeta = typeMap[model]?.[field]

  if (!fieldMeta) {
    throw new ShapeError(`Unknown unique where field "${model}.${field}"`)
  }

  if (fieldMeta.isRelation) {
    throw new ShapeError(
      `Relation field "${model}.${field}" cannot be used in unique where`,
    )
  }
}

function assertDirectUniqueShapeValue(
  model: string | undefined,
  field: string,
  value: unknown,
  typeMap?: Record<string, Record<string, { isRelation: boolean }>>,
): void {
  if (typeMap && model) assertUniqueFieldMeta(model, field, typeMap)

  const actual = isForcedValue(value) ? value.value : value
  const label = `${model ?? 'unknown'}.${field}`

  if (isPlainObject(actual)) {
    const keys = Object.keys(actual)

    throw new ShapeError(
      `Invalid unique where shape for "${label}". Prisma WhereUniqueInput does not accept filter operator objects${keys.length ? `: ${keys.join(', ')}` : ''}. Use { ${field}: true } in guard shape and { ${field}: value } in request args.`,
    )
  }

  if (actual === null || actual === undefined) {
    throw new ShapeError(
      `Invalid unique where shape for "${label}". Unique fields must use true or a forced non-null value.`,
    )
  }
}

function assertCompoundSelectorKeys(
  selectorValue: Record<string, unknown>,
  constraint: UniqueConstraintLike,
  model: string,
): void {
  const allowed = new Set(constraint.fields)

  for (const key of Object.keys(selectorValue)) {
    if (!allowed.has(key)) {
      throw new ShapeError(
        `Unknown field "${key}" in compound unique selector "${model}.${constraint.selector}". Allowed fields: ${constraint.fields.join(', ')}`,
      )
    }
  }
}

function assertCompoundSelectorFields(
  selectorValue: Record<string, unknown>,
  constraint: UniqueConstraintLike,
  model: string,
  typeMap?: Record<string, Record<string, { isRelation: boolean }>>,
): void {
  for (const field of constraint.fields) {
    if (!(field in selectorValue)) {
      throw new ShapeError(
        `Missing field "${field}" in compound unique selector "${model}.${constraint.selector}"`,
      )
    }

    assertDirectUniqueShapeValue(model, field, selectorValue[field], typeMap)
  }
}

function compoundShapeCoversConstraint(
  where: Record<string, unknown>,
  constraint: UniqueConstraintLike,
  model: string,
  typeMap?: Record<string, Record<string, { isRelation: boolean }>>,
): boolean {
  if (!(constraint.selector in where)) return false

  const rawSelectorValue = where[constraint.selector]
  const selectorValue = isForcedValue(rawSelectorValue)
    ? rawSelectorValue.value
    : rawSelectorValue

  if (!isPlainObject(selectorValue)) {
    throw new ShapeError(
      `Compound unique selector "${model}.${constraint.selector}" must be an object with fields: ${constraint.fields.join(', ')}`,
    )
  }

  assertCompoundSelectorKeys(selectorValue, constraint, model)
  assertCompoundSelectorFields(selectorValue, constraint, model, typeMap)

  return true
}

function shapeCoversConstraint(
  where: Record<string, unknown>,
  constraint: UniqueConstraintLike,
  model: string,
  typeMap?: Record<string, Record<string, { isRelation: boolean }>>,
): boolean {
  if (constraint.fields.length !== 1) {
    return compoundShapeCoversConstraint(where, constraint, model, typeMap)
  }

  const field = constraint.fields[0]

  if (!(field in where)) return false

  assertDirectUniqueShapeValue(model, field, where[field], typeMap)

  return true
}

export function validateUniqueEquality(
  model: string,
  where: Record<string, unknown>,
  method: string,
  uniqueMap: UniqueMap,
  typeMap?: Record<string, Record<string, { isRelation: boolean }>>,
): void {
  const constraints = uniqueMap[model]
  if (!constraints || constraints.length === 0) return

  const valid = constraints.some((constraint) =>
    shapeCoversConstraint(where, constraint, model, typeMap),
  )

  if (!valid) {
    throw new ShapeError(
      `${method} on model "${model}" requires unique where shape to cover a unique constraint using Prisma unique selector syntax: ${formatUniqueConstraints(constraints)}`,
    )
  }
}

function stripForcedNestedValue(
  key: string,
  currentValue: Record<string, unknown>,
  forcedValue: Record<string, unknown>,
): Record<string, unknown> {
  const nested = { ...currentValue }

  for (const [nestedKey, nestedForcedValue] of Object.entries(forcedValue)) {
    if (nestedKey in nested && !deepEqual(nested[nestedKey], nestedForcedValue)) {
      throw new ShapeError(
        `Client unique where value for "${key}.${nestedKey}" conflicts with forced value`,
      )
    }

    delete nested[nestedKey]
  }

  return nested
}

function stripForcedUniqueKey(
  result: Record<string, unknown>,
  key: string,
  forcedValue: unknown,
): void {
  const currentValue = result[key]

  if (isPlainObject(currentValue) && isPlainObject(forcedValue)) {
    const nested = stripForcedNestedValue(key, currentValue, forcedValue)

    if (Object.keys(nested).length === 0) {
      delete result[key]
    } else {
      result[key] = nested
    }

    return
  }

  if (!deepEqual(currentValue, forcedValue)) {
    throw new ShapeError(
      `Client unique where value for "${key}" conflicts with forced value`,
    )
  }

  delete result[key]
}

export function stripUniqueWhereForcedInput(
  where: Record<string, unknown>,
  forced: WhereForced,
): Record<string, unknown> {
  const result = deepClone(where)

  for (const [key, forcedValue] of Object.entries(forced.conditions)) {
    if (!(key in result)) continue

    stripForcedUniqueKey(result, key, forcedValue)
  }

  return result
}