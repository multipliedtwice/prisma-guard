import type { DMMF } from '@prisma/generator-helper'
import { z } from 'zod'
import { validateDirective } from './validate-directive.js'
import { SCALAR_BASE } from '../shared/scalar-base.js'

function buildGenerationBase(
  fieldType: string,
  isList: boolean,
  isEnum: boolean,
  enumValues?: readonly string[],
): z.ZodTypeAny | null {
  const base = isEnum
    ? buildEnumBase(enumValues)
    : buildScalarBase(fieldType)
  if (!base) return null
  return isList ? z.array(base) : base
}

function buildEnumBase(enumValues?: readonly string[]): z.ZodTypeAny {
  const values = enumValues && enumValues.length > 0 ? enumValues : ['__placeholder__']
  return z.enum(values as [string, ...string[]])
}

function buildScalarBase(fieldType: string): z.ZodTypeAny | null {
  const factory = SCALAR_BASE[fieldType]
  return factory ? factory() : null
}

type ChainFn = (base: z.ZodTypeAny) => z.ZodTypeAny

function compileChain(chainStr: string): ChainFn | string {
  try {
    return new Function('base', `'use strict'; return base${chainStr}`) as ChainFn
  } catch (err: any) {
    return `syntax error: ${err.message}`
  }
}

function isZodSchema(result: unknown): boolean {
  return (
    result !== null &&
    result !== undefined &&
    typeof result === 'object' &&
    typeof (result as any).parse === 'function'
  )
}

function runChain(fn: ChainFn, base: z.ZodTypeAny): string | null {
  try {
    if (!isZodSchema(fn(base))) return 'chain did not produce a valid Zod schema'
  } catch (err: any) {
    return err.message
  }
  return null
}

function verifyChainExecution(
  fieldType: string,
  isList: boolean,
  isEnum: boolean,
  enumValues: readonly string[] | undefined,
  chainStr: string,
): string | null {
  const base = buildGenerationBase(fieldType, isList, isEnum, enumValues)
  if (!base) {
    return `Unsupported field type "${fieldType}" for @zod directive`
  }

  const fn = compileChain(chainStr)
  if (typeof fn === 'string') return fn

  return runChain(fn, base)
}

function findZodInDoc(documentation: string): string[] {
  return documentation.split('\n').filter(line => {
    const trimmed = line.trim()
    return /^@zod(?:\s|$|\.)/.test(trimmed)
  })
}

interface ChainContext {
  enumNames: Set<string>
  enumValues: Record<string, readonly string[]>
  fail: (msg: string) => void
}

interface FieldChain {
  chainStr: string
  methods: string[]
}

function resolveFieldChain(
  model: DMMF.Model,
  field: DMMF.Field,
  ctx: ChainContext,
): FieldChain | null {
  if (!field.documentation) return null

  const zodLines = findZodInDoc(field.documentation)

  if (zodLines.length === 0) return null

  if (zodLines.length > 1) {
    ctx.fail(`prisma-guard: Multiple @zod directives on ${model.name}.${field.name}. Only one @zod per field allowed.`)
    return null
  }

  const line = zodLines[0]
  const idx = line.indexOf('@zod')
  const chainStr = line.slice(idx + 4).trim()

  if (chainStr.length === 0) {
    ctx.fail(`prisma-guard: Empty @zod directive on ${model.name}.${field.name}. Add a method chain (e.g. @zod .min(1)) or remove the directive.`)
    return null
  }

  const result = validateDirective(chainStr)

  if (result.valid === false) {
    ctx.fail(`prisma-guard: Invalid @zod directive on ${model.name}.${field.name}: ${result.reason}`)
    return null
  }

  const isEnum = ctx.enumNames.has(field.type)

  const execError = verifyChainExecution(
    field.type,
    field.isList,
    isEnum,
    isEnum ? ctx.enumValues[field.type] : undefined,
    chainStr,
  )
  if (execError) {
    ctx.fail(`prisma-guard: @zod directive on ${model.name}.${field.name} fails at schema construction: ${execError}`)
    return null
  }

  return { chainStr, methods: result.methods }
}

function hasDefaultingMethod(methods: string[]): boolean {
  return methods.includes('default') || methods.includes('catch')
}

function formatChainEntries(modelChains: Record<string, Record<string, string>>): string {
  return Object.entries(modelChains)
    .map(([model, fields]) => {
      const fieldEntries = Object.entries(fields)
        .map(([field, chain]) => `    ${JSON.stringify(field)}: (base: any) => base${chain},`)
        .join('\n')
      return `  ${JSON.stringify(model)}: {\n${fieldEntries}\n  },`
    })
    .join('\n')
}

function recordFieldChain(
  modelChains: Record<string, Record<string, string>>,
  defaults: Record<string, string[]>,
  modelName: string,
  fieldName: string,
  resolved: FieldChain,
): void {
  if (!modelChains[modelName]) modelChains[modelName] = {}
  modelChains[modelName][fieldName] = resolved.chainStr

  if (!hasDefaultingMethod(resolved.methods)) return

  if (!defaults[modelName]) defaults[modelName] = []
  defaults[modelName].push(fieldName)
}

export function emitZodChains(
  dmmf: Pick<DMMF.Document, 'datamodel'>,
  onInvalidZod: 'error' | 'warn',
): { source: string; hasChains: boolean; defaults: Record<string, string[]> } {
  const enumNames = new Set(dmmf.datamodel.enums.map(e => e.name))
  const enumValues: Record<string, readonly string[]> = {}
  for (const e of dmmf.datamodel.enums) {
    enumValues[e.name] = e.values.map(v => v.name)
  }

  const modelChains: Record<string, Record<string, string>> = {}
  const defaults: Record<string, string[]> = {}

  const ctx: ChainContext = {
    enumNames,
    enumValues,
    fail(msg: string): void {
      if (onInvalidZod === 'error') throw new Error(msg)
      console.warn(msg)
    },
  }

  for (const model of dmmf.datamodel.models) {
    for (const field of model.fields) {
      const resolved = resolveFieldChain(model, field, ctx)
      if (!resolved) continue

      recordFieldChain(modelChains, defaults, model.name, field.name, resolved)
    }
  }

  if (Object.keys(modelChains).length === 0) {
    return { source: 'export const ZOD_CHAINS = {}\n', hasChains: false, defaults }
  }

  return {
    source: `export const ZOD_CHAINS = {\n${formatChainEntries(modelChains)}\n}\n`,
    hasChains: true,
    defaults,
  }
}

export function emitZodDefaults(defaults: Record<string, string[]>): string {
  const entries = Object.entries(defaults)

  if (entries.length === 0) {
    return `export const ZOD_DEFAULTS: Record<string, readonly string[]> = {}\n`
  }

  const mapEntries = entries
    .map(([model, fields]) => {
      const fieldsStr = fields.map((field) => JSON.stringify(field)).join(', ')
      return `  ${JSON.stringify(model)}: [${fieldsStr}],`
    })
    .join('\n')

  return `export const ZOD_DEFAULTS: Record<string, readonly string[]> = {\n${mapEntries}\n}\n`
}