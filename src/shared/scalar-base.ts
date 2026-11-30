import { z } from "zod";

export type ScalarBaseMap = Record<string, () => z.ZodTypeAny>;

const PRISMA_NULL_SENTINEL_NAMES = new Set<unknown>(["DbNull", "JsonNull", "AnyNull"]);

function isPrismaNullSentinel(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const tag = (value as { _tag?: unknown })._tag;
  if (PRISMA_NULL_SENTINEL_NAMES.has(tag)) return true;
  const constructorName = (value as { constructor?: { name?: unknown } }).constructor?.name;
  return PRISMA_NULL_SENTINEL_NAMES.has(constructorName);
}

type JsonSafeEntry = { tag: "visit"; value: unknown } | { tag: "exit"; ref: object };

function pushVisits(stack: JsonSafeEntry[], values: ArrayLike<unknown>): void {
  for (let i = 0; i < values.length; i++) {
    stack.push({ tag: "visit", value: values[i] });
  }
}

function pushChildren(current: object, stack: JsonSafeEntry[]): boolean {
  if (Array.isArray(current)) {
    pushVisits(stack, current);
    return true;
  }
  const proto = Object.getPrototypeOf(current);
  if (proto !== Object.prototype && proto !== null) return false;
  pushVisits(stack, Object.values(current as Record<string, unknown>));
  return true;
}

function visitObject(
  current: object,
  stack: JsonSafeEntry[],
  ancestors: Set<object>,
): boolean {
  if (ancestors.has(current)) return false;
  ancestors.add(current);
  stack.push({ tag: "exit", ref: current });
  return pushChildren(current, stack);
}

function visitValue(
  current: unknown,
  stack: JsonSafeEntry[],
  ancestors: Set<object>,
): boolean {
  if (current === undefined) return false;
  if (current === null || isPrismaNullSentinel(current)) return true;
  switch (typeof current) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(current);
    case "object":
      return visitObject(current, stack, ancestors);
    default:
      return false;
  }
}

function isJsonSafe(value: unknown): boolean {
  const stack: JsonSafeEntry[] = [{ tag: "visit", value }];
  const ancestors = new Set<object>();

  while (stack.length > 0) {
    const entry = stack.pop()!;

    if (entry.tag === "exit") {
      ancestors.delete(entry.ref);
      continue;
    }

    if (!visitValue(entry.value, stack, ancestors)) return false;
  }

  return true;
}

const DECIMAL_REGEX = /^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

const decimalStringSchema = z
  .string()
  .refine((s) => DECIMAL_REGEX.test(s), "Invalid decimal string");

const decimalObjectSchema = z.custom<unknown>(
  (v) =>
    v !== null &&
    typeof v === "object" &&
    typeof (v as any).toFixed === "function" &&
    typeof (v as any).toNumber === "function",
  "Expected Decimal-compatible object",
);

function createDecimalFactory(strict: boolean): () => z.ZodTypeAny {
  if (strict) {
    return () => z.union([decimalStringSchema, decimalObjectSchema]);
  }
  return () => z.union([z.number(), decimalStringSchema, decimalObjectSchema]);
}

export function createScalarBase(strictDecimal: boolean): ScalarBaseMap {
  return {
    String: () => z.string(),
    Int: () => z.number().int(),
    Float: () => z.number().finite(),
    Decimal: createDecimalFactory(strictDecimal),
    BigInt: () =>
      z.union([
        z.bigint(),
        z
          .number()
          .int()
          .refine(
            (v) => v >= Number.MIN_SAFE_INTEGER && v <= Number.MAX_SAFE_INTEGER,
            "Number exceeds safe integer range for BigInt conversion",
          )
          .transform((v) => BigInt(v)),
        z
          .string()
          .regex(/^-?\d+$/)
          .transform((v) => BigInt(v)),
      ]),
    Boolean: () => z.boolean(),
    DateTime: () =>
      z
        .union([
          z.date(),
          z.string().refine(
            (s) => !isNaN(Date.parse(s)),
            "Invalid date string",
          ),
        ])
        .pipe(z.coerce.date()),
    Json: () =>
      z
        .unknown()
        .refine(
          isJsonSafe,
          "Value must be JSON-serializable (no undefined, functions, symbols, class instances, NaN, Infinity, or circular references)",
        ),
    Bytes: () =>
      z.union([z.string(), z.custom<unknown>((v) => v instanceof Uint8Array)]),
  };
}

export const SCALAR_BASE: ScalarBaseMap = createScalarBase(false);

export function wrapWithInputCoercion(
  fieldType: string,
  isList: boolean,
  schema: z.ZodTypeAny,
): z.ZodTypeAny {
  let itemCoercion: z.ZodTypeAny | null = null;

  switch (fieldType) {
    case "String":
      itemCoercion = z.union([z.string(), z.number().transform(String)]);
      break;
    case "Int":
      itemCoercion = z.union([
        z.number().int(),
        z
          .string()
          .regex(/^-?\d+$/)
          .transform((v) => Number(v)),
      ]);
      break;
    case "Float":
      itemCoercion = z.union([
        z.number(),
        z
          .string()
          .regex(/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/)
          .transform(Number),
      ]);
      break;
    default:
      return schema;
  }

  const coercion = isList ? z.array(itemCoercion) : itemCoercion;
  return coercion.pipe(schema);
}