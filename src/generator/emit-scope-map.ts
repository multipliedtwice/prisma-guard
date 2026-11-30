import type { DMMF } from '@prisma/generator-helper'

function isScopeRoot(documentation: string | undefined): boolean {
  if (!documentation) return false
  const tokens = documentation.split(/\s+/)
  return tokens.some(t => t === '@scope-root')
}

interface RelationEntry {
  fks: string[]
  root: string
  relationName: string
}

type IssueMode = 'error' | 'warn' | 'ignore'

function reportScopeIssue(
  mode: IssueMode,
  errorMsg: string,
  warnMsg: string,
): void {
  if (mode === 'error') throw new Error(`prisma-guard: ${errorMsg}`)
  if (mode === 'warn') console.warn(`prisma-guard: ${warnMsg}`)
}

interface ScopeEntry {
  fk: string
  root: string
  relationName: string
}

function collectRootModels(dmmf: Pick<DMMF.Document, 'datamodel'>): Set<string> {
  const rootModels = new Set<string>()
  for (const model of dmmf.datamodel.models) {
    if (isScopeRoot(model.documentation)) rootModels.add(model.name)
  }
  return rootModels
}

function collectModelRelations(
  model: DMMF.Model,
  rootModels: Set<string>,
  onAmbiguousScope: IssueMode,
): RelationEntry[] {
  const relations: RelationEntry[] = []

  for (const field of model.fields) {
    if (!field.relationFromFields || field.relationFromFields.length === 0) continue
    if (!rootModels.has(field.type)) continue

    if (field.relationFromFields.length > 1) {
      const compositeMsg =
        `Model "${model.name}" has a composite foreign key to scope root "${field.type}" via relation "${field.name}" ` +
        `(fields: ${field.relationFromFields.join(', ')}). Composite scope relations are not supported.`
      const excludeMsg =
        `${compositeMsg} Excluding relation "${field.name}" to scope root "${field.type}" from scope map for model "${model.name}".`

      reportScopeIssue(onAmbiguousScope, compositeMsg, excludeMsg)
      continue
    }

    relations.push({
      fks: [...field.relationFromFields],
      root: field.type,
      relationName: field.name,
    })
  }

  return relations
}

function groupRelationsByRoot(
  relations: RelationEntry[],
): Record<string, RelationEntry[]> {
  const relationsByRoot: Record<string, RelationEntry[]> = {}
  for (const rel of relations) {
    if (!relationsByRoot[rel.root]) relationsByRoot[rel.root] = []
    relationsByRoot[rel.root].push(rel)
  }
  return relationsByRoot
}

function reportAmbiguousRoot(
  modelName: string,
  root: string,
  rels: RelationEntry[],
  onAmbiguousScope: IssueMode,
): void {
  const relNames = rels.map(r => r.relationName)
  const ambiguousMsg =
    `Model "${modelName}" has multiple relations to scope root "${root}" (${relNames.join(', ')}).`
  const errorMsg =
    `Ambiguous scope detected. Resolve these or set onAmbiguousScope to "warn" or "ignore":\n  - ${ambiguousMsg}`
  const warnMsg =
    `${ambiguousMsg} Excluding relations to scope root "${root}" from scope map for model "${modelName}".`

  reportScopeIssue(onAmbiguousScope, errorMsg, warnMsg)
}

function resolveScopeEntries(
  modelName: string,
  relations: RelationEntry[],
  onAmbiguousScope: IssueMode,
): ScopeEntry[] {
  const entries: ScopeEntry[] = []

  for (const [root, rels] of Object.entries(groupRelationsByRoot(relations))) {
    if (rels.length > 1) {
      reportAmbiguousRoot(modelName, root, rels, onAmbiguousScope)
      continue
    }

    entries.push({
      fk: rels[0].fks[0],
      root: rels[0].root,
      relationName: rels[0].relationName,
    })
  }

  return entries
}

function buildScopeMap(
  dmmf: Pick<DMMF.Document, 'datamodel'>,
  rootModels: Set<string>,
  onAmbiguousScope: IssueMode,
): Record<string, ScopeEntry[]> {
  const scopeMap: Record<string, ScopeEntry[]> = {}

  for (const model of dmmf.datamodel.models) {
    if (rootModels.has(model.name)) continue

    const relations = collectModelRelations(model, rootModels, onAmbiguousScope)
    if (relations.length === 0) continue

    const entries = resolveScopeEntries(model.name, relations, onAmbiguousScope)
    if (entries.length > 0) scopeMap[model.name] = entries
  }

  return scopeMap
}

const formatEntry = (e: ScopeEntry) =>
  `{ fk: ${JSON.stringify(e.fk)}, root: ${JSON.stringify(e.root)}, relationName: ${JSON.stringify(e.relationName)} }`

export function emitScopeMap(
  dmmf: Pick<DMMF.Document, 'datamodel'>,
  onAmbiguousScope: IssueMode,
): { source: string } {
  const rootModels = collectRootModels(dmmf)
  const scopeMap = buildScopeMap(dmmf, rootModels, onAmbiguousScope)

  const roots = Array.from(rootModels).sort()

  const mapEntries = Object.entries(scopeMap)
    .map(([model, entries]) => {
      const entriesStr = entries.map(formatEntry).join(', ')
      return `  ${model}: [${entriesStr}],`
    })
    .join('\n')

  const scopeRootType = roots.length > 0
    ? roots.map(r => `'${r}'`).join(' | ')
    : 'never'

  const source = `export const SCOPE_MAP = {\n${mapEntries}\n} as const\n\nexport type ScopeRoot = ${scopeRootType}\n`

  return { source }
}
