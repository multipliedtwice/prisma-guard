import { describe, expect, it, vi } from "vitest";
import type { DMMF } from "@prisma/generator-helper";
import { emitScopeMap } from "../../src/generator/emit-scope-map.js";
import { emitTypeMap } from "../../src/generator/emit-type-map.js";
import {
  emitZodChains,
  emitZodDefaults,
} from "../../src/generator/emit-zod-chains.js";

type Datamodel = Pick<DMMF.Document, "datamodel">;

function field(
  name: string,
  type: string,
  overrides: Partial<DMMF.Field> = {},
): DMMF.Field {
  return {
    kind: "scalar",
    name,
    isRequired: true,
    isList: false,
    isUnique: false,
    isId: false,
    isReadOnly: false,
    hasDefaultValue: false,
    type,
    ...overrides,
  };
}

function relation(
  name: string,
  type: string,
  fks: string[],
): DMMF.Field {
  return field(name, type, {
    kind: "object",
    relationName: `${name}Rel`,
    relationFromFields: fks,
    relationToFields: ["id"],
  });
}

function model(
  name: string,
  fields: DMMF.Field[],
  documentation?: string,
): DMMF.Model {
  return {
    name,
    dbName: null,
    schema: null,
    fields,
    uniqueFields: [],
    uniqueIndexes: [],
    primaryKey: null,
    documentation,
  };
}

function datamodel(
  models: DMMF.Model[],
  enums: DMMF.DatamodelEnum[] = [],
): Datamodel {
  return { datamodel: { models, enums, types: [], indexes: [] } };
}

describe("emitScopeMap", () => {
  const tenant = model("Tenant", [field("id", "String", { isId: true })], "@scope-root");

  it("maps child models to their scope root and lists roots", () => {
    const dmmf = datamodel([
      tenant,
      model("Post", [
        field("id", "String", { isId: true }),
        field("tenantId", "String"),
        relation("tenant", "Tenant", ["tenantId"]),
      ]),
    ]);

    const { source } = emitScopeMap(dmmf, "error");

    expect(source).toContain(
      '  Post: [{ fk: "tenantId", root: "Tenant", relationName: "tenant" }],',
    );
    expect(source).toContain("export type ScopeRoot = 'Tenant'");
  });

  it("emits never when there are no scope roots", () => {
    const { source } = emitScopeMap(
      datamodel([model("Post", [field("id", "String")])]),
      "error",
    );

    expect(source).toContain("export type ScopeRoot = never");
  });

  const ambiguous = datamodel([
    tenant,
    model("Post", [
      field("aId", "String"),
      field("bId", "String"),
      relation("a", "Tenant", ["aId"]),
      relation("b", "Tenant", ["bId"]),
    ]),
  ]);

  it("throws on ambiguous relations in error mode", () => {
    expect(() => emitScopeMap(ambiguous, "error")).toThrow(
      /Ambiguous scope detected[\s\S]*multiple relations to scope root "Tenant" \(a, b\)/,
    );
  });

  it("excludes ambiguous relations and warns in warn mode", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { source } = emitScopeMap(ambiguous, "warn");

      expect(source).not.toContain("Post:");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(
        'Excluding relations to scope root "Tenant" from scope map for model "Post"',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("excludes ambiguous relations silently in ignore mode", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { source } = emitScopeMap(ambiguous, "ignore");

      expect(source).not.toContain("Post:");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects composite foreign keys to a scope root", () => {
    const dmmf = datamodel([
      tenant,
      model("Post", [relation("tenant", "Tenant", ["a", "b"])]),
    ]);

    expect(() => emitScopeMap(dmmf, "error")).toThrow(
      /composite foreign key to scope root "Tenant" via relation "tenant" \(fields: a, b\)/,
    );
  });
});

describe("emitTypeMap", () => {
  it("emits field metadata, enum flags and relation foreign keys", () => {
    const dmmf = datamodel(
      [
        model("User", [
          field("id", "String", { isId: true, isUnique: true }),
          field("role", "Role", { kind: "enum", hasDefaultValue: true }),
          field("blob", "Foo", { kind: "unsupported", isRequired: false }),
          relation("org", "Org", ["orgId"]),
        ]),
      ],
      [{ name: "Role", values: [{ name: "ADMIN", dbName: null }] }],
    );

    const source = emitTypeMap(dmmf);

    expect(source).toContain(
      '"id": { type: "String", isList: false, isRequired: true, isId: true, isRelation: false, hasDefault: false, isUpdatedAt: undefined, isUnique: true },',
    );
    expect(source).toContain('isEnum: true');
    expect(source).toContain('isUnsupported: true');
    expect(source).toContain('relationFromFields: ["orgId"]');
    expect(source).toContain('export const ENUM_MAP = {\n  "Role": ["ADMIN"],\n} as const');
  });

  it("throws for an enum without values", () => {
    expect(() =>
      emitTypeMap(datamodel([], [{ name: "Empty", values: [] }])),
    ).toThrow('prisma-guard: Enum "Empty" has zero values.');
  });
});

describe("emitZodChains", () => {
  const withDoc = (doc: string, type = "String", extra: Partial<DMMF.Field> = {}) =>
    datamodel(
      [model("User", [field("name", type, { documentation: doc, ...extra })])],
      [{ name: "Role", values: [{ name: "ADMIN", dbName: null }] }],
    );

  it("returns an empty chain map when no directives exist", () => {
    const result = emitZodChains(
      datamodel([model("User", [field("name", "String")])]),
      "error",
    );

    expect(result).toEqual({
      source: "export const ZOD_CHAINS = {}\n",
      hasChains: false,
      defaults: {},
    });
  });

  it("emits chains and tracks default/catch fields", () => {
    const result = emitZodChains(withDoc("@zod .min(1).default('x')"), "error");

    expect(result.hasChains).toBe(true);
    expect(result.source).toContain(
      `    "name": (base: any) => base.min(1).default('x'),`,
    );
    expect(result.defaults).toEqual({ User: ["name"] });
  });

  it("accepts chains on enum and list fields", () => {
    const enumResult = emitZodChains(
      withDoc("@zod .optional()", "Role"),
      "error",
    );
    const listResult = emitZodChains(
      withDoc("@zod .min(1)", "String", { isList: true }),
      "error",
    );

    expect(enumResult.hasChains).toBe(true);
    expect(listResult.hasChains).toBe(true);
  });

  it.each([
    ["@zod .min(1)\n@zod .max(2)", /Multiple @zod directives on User\.name/],
    ["@zod", /Empty @zod directive on User\.name/],
    ["@zod .nope()", /Invalid @zod directive on User\.name: Unknown zod method: nope/],
    ["@zod .int()", /fails at schema construction: .*int is not a function/],
  ])("throws in error mode for %j", (doc, pattern) => {
    expect(() => emitZodChains(withDoc(doc), "error")).toThrow(pattern);
  });

  it("reports unsupported field types", () => {
    expect(() =>
      emitZodChains(withDoc("@zod .min(1)", "Mystery"), "error"),
    ).toThrow('Unsupported field type "Mystery" for @zod directive');
  });

  it("warns and skips invalid directives in warn mode", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = emitZodChains(withDoc("@zod .nope()"), "warn");

      expect(result.hasChains).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("emitZodDefaults", () => {
  it("emits an empty record when there are no defaults", () => {
    expect(emitZodDefaults({})).toBe(
      "export const ZOD_DEFAULTS: Record<string, readonly string[]> = {}\n",
    );
  });

  it("emits model field lists", () => {
    expect(emitZodDefaults({ User: ["a", "b"] })).toBe(
      'export const ZOD_DEFAULTS: Record<string, readonly string[]> = {\n  "User": ["a", "b"],\n}\n',
    );
  });
});
