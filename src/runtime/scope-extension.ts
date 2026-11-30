import type {
  ScopeMap,
  GuardGeneratedConfig,
  GuardLogger,
} from "../shared/types.js";
import { PolicyError, ShapeError } from "../shared/errors.js";

const READ_OPS = new Set([
  "findMany",
  "findFirst",
  "findFirstOrThrow",
  "count",
]);

const AGGREGATE_OPS = new Set(["aggregate", "groupBy"]);

const FIND_UNIQUE_OPS = new Set(["findUnique", "findUniqueOrThrow"]);

const CREATE_OPS = new Set(["create", "createMany", "createManyAndReturn"]);

const UNIQUE_MUTATION_OPS = new Set(["update", "delete"]);

const MULTI_MUTATION_OPS = new Set([
  "updateMany",
  "updateManyAndReturn",
  "deleteMany",
]);

function buildAndConditions(
  existingWhere: Record<string, unknown> | undefined,
  conditions: Record<string, unknown>[],
): Record<string, unknown> {
  if (existingWhere) return { AND: [existingWhere, ...conditions] };
  if (conditions.length === 1) return conditions[0];
  return { AND: conditions };
}

function stripScopeFksFromWhere(
  where: Record<string, unknown>,
  scopeFks: Set<string>,
  log: GuardLogger,
  model: string,
  scopeValues?: Record<string, unknown>,
): Record<string, unknown> {
  let result = where;
  for (const fk of scopeFks) {
    if (fk in result) {
      if (result === where) result = { ...where };
      /**
       * Only a DISAGREEMENT is worth a line.
       *
       * A caller that also names the scope column with the value the context
       * already carries has written the predicate twice — which is what
       * defence-in-depth looks like, and warning about it trains people to
       * ignore this logger. A caller naming a DIFFERENT value is trying to leave
       * its scope, and that stays loud.
       */
      const expected = scopeValues?.[fk];
      const supplied = result[fk];
      /**
       * `scopeValuesEqual`, not `!==`: the same scope can arrive as `1n` from
       * the context and `1` from a caller, and strict inequality calls that a
       * disagreement — a warning on every correct request, which is the noise
       * this comparison exists to remove.
       */
      if (expected === undefined || !scopeValuesEqual(supplied, expected)) {
        log.warn(
          `prisma-guard: Scope FK "${fk}" found in where for model "${model}". Stripped in favor of scope context.`,
        );
      }
      delete result[fk];
    }
  }
  return result;
}

function buildScopedUniqueWhere(
  existingWhere: Record<string, unknown> | undefined,
  conditions: Record<string, unknown>[],
  scopeFks: Set<string>,
  log: GuardLogger,
  model: string,
): Record<string, unknown> {
  let cleaned = existingWhere;
  if (cleaned) {
    // The conditions ARE the scope values, flattened, so the strip can tell a
    // duplicated predicate from a contradicting one.
    const scopeValues = Object.assign({}, ...conditions) as Record<string, unknown>;
    cleaned = stripScopeFksFromWhere(cleaned, scopeFks, log, model, scopeValues);
  }
  if (!cleaned || Object.keys(cleaned).length === 0) {
    return conditions.length === 1 ? conditions[0] : { AND: conditions };
  }
  const { AND: existingAnd, ...topLevel } = cleaned;
  const allConditions: unknown[] = [];
  if (existingAnd !== undefined) {
    if (Array.isArray(existingAnd)) {
      allConditions.push(...existingAnd);
    } else {
      allConditions.push(existingAnd);
    }
  }
  allConditions.push(...conditions);
  return { ...topLevel, AND: allConditions };
}

function scopeValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true

  const aIsBig = typeof a === "bigint"
  const bIsBig = typeof b === "bigint"

  /**
   * SAFE integers only, and that is a tenancy boundary rather than a nicety.
   *
   * A `number` past 2^53 is not the integer it was written as: the literal
   * `9007199254740993` IS the double `9007199254740992`, so `Number.isInteger`
   * says yes and `BigInt(...)` yields a value equal to a DIFFERENT scope id.
   * A caller supplying that number would compare equal to tenant
   * `9007199254740992n` and be handed its rows.
   *
   * `Number.isSafeInteger` refuses every value in the range where a number can
   * no longer name exactly one integer, so an out-of-range scope fails closed
   * instead of aliasing onto a neighbour.
   */
  if (aIsBig && typeof b === "number") {
    return Number.isSafeInteger(b) && a === BigInt(b)
  }
  if (bIsBig && typeof a === "number") {
    return Number.isSafeInteger(a) && b === BigInt(a)
  }

  return false
}

function buildFkSelect(fks: string[]): Record<string, true> {
  const select: Record<string, true> = {};
  for (const fk of fks) select[fk] = true;
  return select;
}

function pickMissingFksFromResult(
  result: Record<string, unknown>,
  fks: string[],
): string[] {
  const missing: string[] = [];
  for (const fk of fks) {
    if (!(fk in result)) missing.push(fk);
  }
  return missing;
}

function validateScopeValue(root: string, value: unknown): void {
  const t = typeof value;
  if (t !== "string" && t !== "number" && t !== "bigint") {
    throw new PolicyError(
      `Non-primitive scope value for root "${root}" (${t}). Only string, number, and bigint are accepted — an object or array here would silently become a Prisma filter and could bypass scope isolation.`,
    );
  }
  if (typeof value === "string" && value.length === 0) {
    throw new PolicyError(
      `Empty string scope value for root "${root}". This is almost certainly a bug in the context function.`,
    );
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new PolicyError(
      `Invalid numeric scope value for root "${root}": ${value}. This is almost certainly a bug in the context function.`,
    );
  }
}

type ScopeEntry = {
  readonly fk: string;
  readonly root: string;
  readonly relationName: string;
};

type ScopeSettings = {
  log: GuardLogger;
  findUniqueMode: string;
  onScopeRelationWrite: "error" | "warn" | "strip";
  onMissingScopeContext: "error" | "warn" | "ignore";
};

type ScopeWriteContext = {
  scopes: readonly ScopeEntry[];
  overrides: Record<string, unknown>;
  log: GuardLogger;
  model: string;
  operation: string;
  onScopeRelationWrite: "error" | "warn" | "strip";
};

type DataScopeMode = "create" | "mutate";

type ScopeArgs = Record<string, any>;
type ScopeQuery = (args: any) => any;

function warnOnFkOverride(
  data: Record<string, unknown>,
  scope: ScopeEntry,
  ctx: ScopeWriteContext,
): void {
  if (!(scope.fk in data)) return;
  // Silent when the caller supplied the value the context already holds:
  // nothing was overridden. Loud when the two disagree — that write was
  // aimed somewhere else.
  // Same helper as the read path, so a numeric scope is not reported as a
  // disagreement with itself.
  if (!scopeValuesEqual(data[scope.fk], ctx.overrides[scope.fk])) {
    ctx.log.warn(
      `prisma-guard: Scope FK "${scope.fk}" in ${ctx.operation} data for model "${ctx.model}" was overridden by scope context.`,
    );
  }
}

function removeScopeRelation(
  data: Record<string, unknown>,
  scope: ScopeEntry,
  ctx: ScopeWriteContext,
): void {
  if (!(scope.relationName in data)) return;
  if (ctx.onScopeRelationWrite === "error") {
    throw new ShapeError(
      `Scope relation "${scope.relationName}" cannot be set directly in ${ctx.operation} data for model "${ctx.model}". The scope extension manages this relation automatically.`,
    );
  }
  if (ctx.onScopeRelationWrite === "warn") {
    ctx.log.warn(
      `prisma-guard: Scope relation "${scope.relationName}" in ${ctx.operation} data for model "${ctx.model}" was removed by scope context.`,
    );
  }
  delete data[scope.relationName];
}

function enforceDataScope(
  data: Record<string, unknown>,
  ctx: ScopeWriteContext,
  mode: DataScopeMode,
): void {
  for (const scope of ctx.scopes) {
    warnOnFkOverride(data, scope, ctx);
    removeScopeRelation(data, scope, ctx);
  }
  if (mode === "create") {
    Object.assign(data, ctx.overrides);
  } else {
    for (const scope of ctx.scopes) {
      delete data[scope.fk];
    }
  }
}

function copyScopedData(
  value: any,
  ctx: ScopeWriteContext,
  mode: DataScopeMode,
): Record<string, unknown> {
  const copy = { ...value };
  enforceDataScope(copy, ctx, mode);
  return copy;
}

function copyScopedObjectData(
  value: any,
  message: string,
  ctx: ScopeWriteContext,
  mode: DataScopeMode,
): Record<string, unknown> {
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ShapeError(message);
  }
  return copyScopedData(value, ctx, mode);
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

const VALID_FIND_UNIQUE_MODES = new Set(["verify", "reject"]);
const VALID_ON_SCOPE_RELATION_WRITES = new Set(["error", "warn", "strip"]);
const VALID_ON_MISSING_SCOPE_CONTEXT = new Set(["error", "warn", "ignore"]);

function assertValidSettings(settings: ScopeSettings): void {
  const { findUniqueMode, onScopeRelationWrite, onMissingScopeContext } =
    settings;

  if (!VALID_FIND_UNIQUE_MODES.has(findUniqueMode)) {
    throw new ShapeError(
      `prisma-guard: Invalid findUniqueMode "${findUniqueMode}". Allowed: ${[...VALID_FIND_UNIQUE_MODES].join(", ")}`,
    );
  }

  if (!VALID_ON_SCOPE_RELATION_WRITES.has(onScopeRelationWrite)) {
    throw new ShapeError(
      `prisma-guard: Invalid onScopeRelationWrite "${onScopeRelationWrite}". Allowed: ${[...VALID_ON_SCOPE_RELATION_WRITES].join(", ")}`,
    );
  }

  if (!VALID_ON_MISSING_SCOPE_CONTEXT.has(onMissingScopeContext)) {
    throw new ShapeError(
      `prisma-guard: Invalid onMissingScopeContext "${onMissingScopeContext}". Allowed: ${[...VALID_ON_MISSING_SCOPE_CONTEXT].join(", ")}`,
    );
  }
}

type ScopePlan = {
  presentScopes: ScopeEntry[];
  conditions: Record<string, unknown>[];
};

function isMutationOperation(operation: string): boolean {
  return (
    CREATE_OPS.has(operation) ||
    UNIQUE_MUTATION_OPS.has(operation) ||
    MULTI_MUTATION_OPS.has(operation) ||
    operation === "upsert"
  );
}

function planScopeContext(
  model: string,
  operation: string,
  scopes: readonly ScopeEntry[],
  ctx: Partial<Record<string, string | number | bigint>>,
  settings: ScopeSettings,
): ScopePlan | null {
  const presentScopes = scopes.filter((s) => ctx[s.root] != null);
  for (const s of presentScopes) {
    validateScopeValue(s.root, ctx[s.root]);
  }

  const conditions = presentScopes.map((s) => ({
    [s.fk]: ctx[s.root],
  }));

  const missingRoots = scopes
    .filter((s) => ctx[s.root] == null)
    .map((s) => s.root);

  if (missingRoots.length > 0) {
    if (isMutationOperation(operation) || settings.onMissingScopeContext === "error") {
      throw new PolicyError(
        `prisma-guard: Missing scope context for model "${model}": roots ${missingRoots.map((r) => `"${r}"`).join(", ")} not provided. All scope roots must be present.`,
      );
    }
    if (settings.onMissingScopeContext === "warn") {
      settings.log.warn(
        `prisma-guard: Missing scope context for model "${model}": roots ${missingRoots.map((r) => `"${r}"`).join(", ")} not provided. Read proceeding with partial scope.`,
      );
    }
    if (conditions.length === 0) return null;
  }

  return { presentScopes, conditions };
}

type ScopeOperationInput = {
  model: string;
  operation: string;
  args: ScopeArgs;
  query: ScopeQuery;
  conditions: Record<string, unknown>[];
  modelFks: Set<string>;
  write: ScopeWriteContext;
  settings: ScopeSettings;
};

function handleUpsert(input: ScopeOperationInput) {
  const { args, query, conditions, modelFks, write, model } = input;
  const nextArgs = { ...args };
  nextArgs.where = buildScopedUniqueWhere(
    args.where,
    conditions,
    modelFks,
    write.log,
    model,
  );
  if (isPresent(args.create)) {
    nextArgs.create = copyScopedObjectData(
      args.create,
      `upsert expects create to be an object`,
      write,
      "create",
    );
  }
  if (isPresent(args.update)) {
    nextArgs.update = copyScopedObjectData(
      args.update,
      `upsert expects update to be an object`,
      write,
      "mutate",
    );
  }
  return query(nextArgs);
}

function handleFindUniqueOperation(input: ScopeOperationInput) {
  const { args, query, conditions, write, model, operation, settings } = input;
  if (settings.findUniqueMode === "reject") {
    throw new PolicyError(
      `prisma-guard: Scoped model "${model}" does not allow ${operation} via scope extension (findUniqueMode is "reject"). Use findFirst with explicit where conditions instead.`,
    );
  }
  return handleFindUnique(
    args,
    query,
    conditions,
    write.scopes,
    operation,
    settings.log,
    model,
  );
}

function handleRead(input: ScopeOperationInput) {
  const { args, query, conditions } = input;
  return query({ ...args, where: buildAndConditions(args.where, conditions) });
}

function handleAggregate(input: ScopeOperationInput) {
  const { args, query, conditions, model, operation } = input;
  const nextArgs = { ...args };
  nextArgs.where = buildAndConditions(args.where, conditions);
  if (operation === "groupBy" && !nextArgs.by) {
    throw new ShapeError(
      `prisma-guard: groupBy on scoped model "${model}" requires "by" argument.`,
    );
  }
  return query(nextArgs);
}

function scopeBulkCreateData(
  data: unknown,
  operation: string,
  write: ScopeWriteContext,
): Record<string, unknown>[] {
  if (!Array.isArray(data)) {
    throw new ShapeError(`${operation} expects data to be an array`);
  }
  if (data.length === 0) {
    throw new ShapeError(`${operation} received empty data array`);
  }
  return data.map((d: any) => copyScopedData(d, write, "create"));
}

function handleCreate(input: ScopeOperationInput) {
  const { args, query, operation, write } = input;
  if (!isPresent(args.data)) {
    throw new ShapeError(`${operation} expects data`);
  }
  const nextArgs = { ...args };
  if (operation === "createMany" || operation === "createManyAndReturn") {
    nextArgs.data = scopeBulkCreateData(args.data, operation, write);
  } else {
    nextArgs.data = copyScopedObjectData(
      args.data,
      `${operation} expects data to be an object`,
      write,
      "create",
    );
  }
  return query(nextArgs);
}

function withMutationData(
  input: ScopeOperationInput,
  nextArgs: ScopeArgs,
): ScopeArgs {
  const { args, operation, write } = input;
  if (isPresent(args.data)) {
    nextArgs.data = copyScopedObjectData(
      args.data,
      `${operation} expects data to be an object`,
      write,
      "mutate",
    );
  }
  return nextArgs;
}

function handleUniqueMutation(input: ScopeOperationInput) {
  const { args, query, conditions, modelFks, write, model } = input;
  const nextArgs = { ...args };
  nextArgs.where = buildScopedUniqueWhere(
    args.where,
    conditions,
    modelFks,
    write.log,
    model,
  );
  return query(withMutationData(input, nextArgs));
}

function handleMultiMutation(input: ScopeOperationInput) {
  const { args, query, conditions } = input;
  const nextArgs = { ...args };
  nextArgs.where = buildAndConditions(args.where, conditions);
  return query(withMutationData(input, nextArgs));
}

function dispatchScopedOperation(input: ScopeOperationInput) {
  const { operation, model } = input;
  if (operation === "upsert") return handleUpsert(input);
  if (FIND_UNIQUE_OPS.has(operation)) return handleFindUniqueOperation(input);
  if (READ_OPS.has(operation)) return handleRead(input);
  if (AGGREGATE_OPS.has(operation)) return handleAggregate(input);
  if (CREATE_OPS.has(operation)) return handleCreate(input);
  if (UNIQUE_MUTATION_OPS.has(operation)) return handleUniqueMutation(input);
  if (MULTI_MUTATION_OPS.has(operation)) return handleMultiMutation(input);

  throw new ShapeError(
    `prisma-guard: Unknown operation "${operation}" on scoped model "${model}". Update prisma-guard to handle this operation.`,
  );
}

export function createScopeExtension<TRoots extends string>(
  scopeMap: ScopeMap,
  contextFn: () => Partial<Record<TRoots, string | number | bigint>>,
  guardConfig: GuardGeneratedConfig,
  logger?: GuardLogger,
) {
  const log: GuardLogger = logger ?? { warn: (msg) => console.warn(msg) };
  const settings: ScopeSettings = {
    log,
    findUniqueMode: guardConfig.findUniqueMode ?? "reject",
    onScopeRelationWrite: guardConfig.onScopeRelationWrite ?? "error",
    // Fail closed if the field is absent (e.g. a hand-built or legacy config):
    // a missing scope root must never silently degrade a read to unscoped.
    onMissingScopeContext: guardConfig.onMissingScopeContext ?? "error",
  };

  assertValidSettings(settings);

  const scopeFkSets = new Map<string, Set<string>>();
  for (const [model, entries] of Object.entries(scopeMap)) {
    const fks = new Set<string>();
    for (const entry of entries) fks.add(entry.fk);
    scopeFkSets.set(model, fks);
  }

  return {
    name: "prisma-guard-scope",
    query: {
      $allOperations({ model, operation, args, query }: any) {
        if (!model || !scopeMap[model]) return query(args);

        const ctx = contextFn() as Partial<
          Record<string, string | number | bigint>
        >;
        const scopes = scopeMap[model];

        const plan = planScopeContext(model, operation, scopes, ctx, settings);
        if (!plan) return query(args);

        return dispatchScopedOperation({
          model,
          operation,
          args,
          query,
          conditions: plan.conditions,
          modelFks: scopeFkSets.get(model) ?? new Set<string>(),
          write: {
            scopes,
            overrides: Object.fromEntries(
              plan.presentScopes.map((s) => [s.fk, ctx[s.root]]),
            ),
            log,
            model,
            operation,
            onScopeRelationWrite: settings.onScopeRelationWrite,
          },
          settings,
        });
      },
    },
  };
}

function injectFkSelect(
  args: any,
  fks: string[],
): { nextArgs: any; injectedFks: string[] } {
  const nextArgs = { ...args };
  const injectedFks: string[] = [];
  const originalSelect = args?.select;

  if (originalSelect) {
    nextArgs.select = { ...originalSelect };
    for (const fk of fks) {
      if (!originalSelect[fk]) {
        nextArgs.select[fk] = true;
        injectedFks.push(fk);
      }
    }
  }

  return { nextArgs, injectedFks };
}

async function queryFkRows(
  query: (args: any) => Promise<any>,
  where: unknown,
  fks: string[],
  operation: string,
  log: GuardLogger,
  model: string,
): Promise<any> {
  try {
    return await query({ where, select: buildFkSelect(fks) });
  } catch (err: any) {
    log.warn(
      `prisma-guard: Scope verification re-query failed for ${operation} on model "${model}": ${err?.message ?? String(err)}`,
    );
    throw new PolicyError(
      `prisma-guard: Scope verification re-query failed for ${operation} on model "${model}". The re-query to fetch FK fields (${fks.join(", ")}) returned a database error. Check server logs for the underlying cause.`,
    );
  }
}

function assertVerifyResult(
  verifyResult: unknown,
  operation: string,
  model: string,
): Record<string, unknown> {
  if (verifyResult === null) {
    throw new PolicyError(
      `prisma-guard: Scope verification re-query on model "${model}" returned null for an existing ${operation} result. The record may have been deleted between the original query and verification.`,
    );
  }
  if (typeof verifyResult !== "object") {
    throw new PolicyError(
      `prisma-guard: Scope verification re-query on model "${model}" returned a non-object result.`,
    );
  }
  return verifyResult as Record<string, unknown>;
}

async function refetchScopeFks(
  args: any,
  query: (args: any) => Promise<any>,
  fks: string[],
  missingFks: string[],
  operation: string,
  log: GuardLogger,
  model: string,
): Promise<Record<string, unknown>> {
  const where = args?.where;
  if (!where || typeof where !== "object" || Array.isArray(where)) {
    throw new PolicyError(
      `prisma-guard: Cannot verify scope on model "${model}" for ${operation} — missing FK fields (${missingFks.join(", ")}) in result and args.where is not a valid object. Ensure the where clause is a plain object so the verification query can re-fetch FK values.`,
    );
  }

  const verifyResult = await queryFkRows(
    query,
    where,
    fks,
    operation,
    log,
    model,
  );
  return assertVerifyResult(verifyResult, operation, model);
}

function isRecordInScope(
  verifyObj: Record<string, unknown>,
  conditions: Record<string, unknown>[],
  operation: string,
  model: string,
): boolean {
  for (const condition of conditions) {
    const [fk, value] = Object.entries(condition)[0];
    if (!(fk in verifyObj)) {
      throw new PolicyError(
        `prisma-guard: Cannot verify scope on model "${model}" — FK field "${fk}" not present in verification result. Ensure "${fk}" is selectable on model "${model}" (not excluded by select or field-level access).`,
      );
    }
    if (!scopeValuesEqual(verifyObj[fk], value)) {
      if (operation === "findUniqueOrThrow") {
        throw new PolicyError(
          `prisma-guard: Record on model "${model}" not accessible in current scope`,
        );
      }
      return false;
    }
  }
  return true;
}

async function handleFindUnique(
  args: any,
  query: (args: any) => Promise<any>,
  conditions: Record<string, unknown>[],
  scopes: readonly ScopeEntry[],
  operation: string,
  log: GuardLogger,
  model: string,
): Promise<any> {
  const fks = scopes.map((s) => s.fk);
  const { nextArgs, injectedFks } = injectFkSelect(args, fks);

  const result = await query(nextArgs);
  if (result === null) return result;

  if (typeof result !== "object") {
    throw new ShapeError(
      `${operation} on model "${model}" returned a non-object, non-null result`,
    );
  }

  const resultObj = result as Record<string, unknown>;
  const missingFks = pickMissingFksFromResult(resultObj, fks);

  const verifyObj =
    missingFks.length > 0
      ? await refetchScopeFks(
          args,
          query,
          fks,
          missingFks,
          operation,
          log,
          model,
        )
      : resultObj;

  if (!isRecordInScope(verifyObj, conditions, operation, model)) return null;

  if (injectedFks.length > 0) {
    const cleaned: Record<string, unknown> = { ...resultObj };
    for (const fk of injectedFks) {
      delete cleaned[fk];
    }
    return cleaned;
  }

  return result;
}
