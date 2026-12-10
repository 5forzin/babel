import assert from "node:assert/strict";
import test from "node:test";
import {
  JSON_SCHEMA_ANNOTATION_KEYWORDS,
  JSON_SCHEMA_VALIDATION_KEYWORDS,
  MAX_JSON_SCHEMA_ISSUES,
  UnsupportedJsonSchemaError,
  compileJsonSchema,
  formatJsonSchemaIssues,
  validateJsonSchema
} from "../dist/index.js";

const reportSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    severity: { enum: ["low", "medium", "high"] },
    score: { type: "number" },
    count: { type: "integer" },
    confirmed: { type: "boolean" },
    owner: { type: ["string", "null"] },
    tags: { type: "array", items: { type: "string" } },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: { file: { type: "string" }, line: { type: "integer" } },
        required: ["file"],
        additionalProperties: false
      }
    },
    metadata: { type: "object", additionalProperties: { type: "string" } }
  },
  required: ["title", "severity"],
  additionalProperties: false
};

function issuesOf(schema: unknown, value: unknown): string[] {
  return validateJsonSchema(schema, value).issues.map((issue) => `${issue.path}: ${issue.message}`);
}

function schemaIssuesOf(schema: unknown): string[] {
  try {
    compileJsonSchema(schema);
  } catch (err) {
    assert.ok(err instanceof UnsupportedJsonSchemaError, `expected UnsupportedJsonSchemaError, received ${String(err)}`);
    return err.issues.map((issue) => `${issue.path}: ${issue.message}`);
  }
  return [];
}

test("the supported subset is exactly the documented keyword list", () => {
  assert.deepEqual(
    [...JSON_SCHEMA_VALIDATION_KEYWORDS],
    ["type", "properties", "required", "items", "enum", "additionalProperties"]
  );
  assert.deepEqual(
    [...JSON_SCHEMA_ANNOTATION_KEYWORDS],
    ["$schema", "$id", "$comment", "title", "description", "default", "examples"]
  );
});

test("validateJsonSchema accepts values that satisfy every supported keyword", () => {
  const complete = {
    title: "Unbounded loop",
    severity: "high",
    score: 7.5,
    count: 3,
    confirmed: true,
    owner: null,
    tags: ["loop", "cpu"],
    findings: [{ file: "src/a.ts", line: 12 }, { file: "src/b.ts" }],
    metadata: { reviewer: "ci", build: "42" }
  };
  assert.deepEqual(validateJsonSchema(reportSchema, complete), { valid: true, issues: [], truncated: false });

  const minimal = { title: "Typo", severity: "low" };
  assert.equal(validateJsonSchema(reportSchema, minimal).valid, true);

  assert.equal(validateJsonSchema({ type: "integer" }, 4).valid, true);
  assert.equal(validateJsonSchema({ type: "number" }, 4).valid, true, "an integer is also a number");
  assert.equal(validateJsonSchema({ type: "array" }, []).valid, true);
  assert.equal(validateJsonSchema({ type: "null" }, null).valid, true);
  assert.equal(validateJsonSchema({}, { anything: [1, "two", null] }).valid, true, "an empty schema accepts any value");
});

test("validateJsonSchema reports every violation with the path of the offending value", () => {
  assert.deepEqual(
    issuesOf(reportSchema, {
      severity: "urgent",
      score: "7",
      count: 1.5,
      confirmed: "yes",
      owner: 12,
      tags: ["ok", 5],
      findings: [{ file: "src/a.ts", line: "12" }, { line: 3, column: 9 }, "src/c.ts"],
      metadata: { reviewer: "ci", attempts: 2 },
      extra: true
    }),
    [
      '$: Missing required property "title".',
      '$.severity: Value "urgent" is not one of the allowed values: "low", "medium", "high".',
      "$.score: Expected type number but received string.",
      "$.count: Expected type integer but received number.",
      "$.confirmed: Expected type boolean but received string.",
      "$.owner: Expected one of types string, null but received number.",
      "$.tags[1]: Expected type string but received number.",
      "$.findings[0].line: Expected type integer but received string.",
      '$.findings[1]: Missing required property "file".',
      '$.findings[1]: Unexpected property "column"; the schema allows no additional properties.',
      "$.findings[2]: Expected type object but received string.",
      "$.metadata.attempts: Expected type string but received number.",
      '$: Unexpected property "extra"; the schema allows no additional properties.'
    ]
  );
});

test("validateJsonSchema distinguishes objects, arrays and null", () => {
  assert.deepEqual(issuesOf({ type: "object" }, []), ["$: Expected type object but received array."]);
  assert.deepEqual(issuesOf({ type: "object" }, null), ["$: Expected type object but received null."]);
  assert.deepEqual(issuesOf({ type: "array" }, {}), ["$: Expected type array but received object."]);
  assert.deepEqual(issuesOf({ type: "string" }, null), ["$: Expected type string but received null."]);
});

test("a type mismatch is reported once and the mismatched value is not inspected further", () => {
  const schema = {
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
    additionalProperties: false
  };
  assert.deepEqual(issuesOf(schema, ["name"]), ["$: Expected type object but received array."]);
});

test("enum compares JSON values structurally", () => {
  const schema = { enum: [1, "one", null, [1, 2], { kind: "pair", values: [1, 2] }] };
  for (const allowed of [1, "one", null, [1, 2], { values: [1, 2], kind: "pair" }]) {
    assert.equal(validateJsonSchema(schema, allowed).valid, true, `${JSON.stringify(allowed)} is allowed`);
  }
  for (const rejected of ["1", 2, [2, 1], [1, 2, 3], { kind: "pair" }, { kind: "pair", values: [1, 2], extra: 0 }]) {
    assert.equal(validateJsonSchema(schema, rejected).valid, false, `${JSON.stringify(rejected)} is not allowed`);
  }
});

test("required and additionalProperties consider own properties only and quote unusual names", () => {
  assert.deepEqual(issuesOf({ type: "object", required: ["constructor", "toString"] }, {}), [
    '$: Missing required property "constructor".',
    '$: Missing required property "toString".'
  ]);

  const schema = {
    type: "object",
    properties: { "content-type": { type: "string" }, nested: { type: "object", additionalProperties: false } },
    additionalProperties: false
  };
  assert.deepEqual(issuesOf(schema, { "content-type": 1, nested: { "odd key": true }, toString: "x" }), [
    '$["content-type"]: Expected type string but received number.',
    '$.nested: Unexpected property "odd key"; the schema allows no additional properties.',
    '$: Unexpected property "toString"; the schema allows no additional properties.'
  ]);
});

test("additionalProperties accepts true, false and a schema for undeclared properties", () => {
  const declared = { properties: { id: { type: "integer" } } };
  const value = { id: 1, label: "x", weight: 2 };
  assert.equal(validateJsonSchema({ ...declared }, value).valid, true, "undeclared properties are allowed by default");
  assert.equal(validateJsonSchema({ ...declared, additionalProperties: true }, value).valid, true);
  assert.deepEqual(issuesOf({ ...declared, additionalProperties: false }, value), [
    '$: Unexpected property "label"; the schema allows no additional properties.',
    '$: Unexpected property "weight"; the schema allows no additional properties.'
  ]);
  assert.deepEqual(issuesOf({ ...declared, additionalProperties: { type: "string" } }, value), [
    "$.weight: Expected type string but received number."
  ]);
});

test("compileJsonSchema rejects every keyword outside the subset before any value is validated", () => {
  for (const [keyword, operand] of Object.entries({
    pattern: "^a",
    format: "email",
    minimum: 0,
    maximum: 10,
    minLength: 1,
    maxItems: 3,
    const: "x",
    $ref: "#/definitions/item",
    oneOf: [{ type: "string" }],
    anyOf: [{ type: "string" }],
    allOf: [{ type: "string" }],
    not: { type: "string" },
    patternProperties: { "^x-": { type: "string" } },
    definitions: {},
    nullable: true
  })) {
    assert.throws(
      () => compileJsonSchema({ type: "string", [keyword]: operand }),
      (err: unknown) => {
        assert.ok(err instanceof UnsupportedJsonSchemaError);
        assert.deepEqual(err.issues, [{ path: "$", message: `Unsupported keyword ${JSON.stringify(keyword)}.` }]);
        return true;
      },
      `"${keyword}" must be rejected`
    );
  }
});

test("compileJsonSchema names the location of each unsupported construct and lists what is supported", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string", pattern: "^[a-z]+$", minLength: 2 },
      rows: { type: "array", items: [{ type: "string" }, { type: "number" }] },
      cell: { type: "array", items: { type: "string", format: "date" } },
      flag: true,
      kind: { type: "text" },
      level: { enum: [] },
      extra: { type: "object", additionalProperties: { $ref: "#/x" } }
    },
    required: "name"
  };

  assert.deepEqual(schemaIssuesOf(schema), [
    '$.properties.name: Unsupported keyword "pattern".',
    '$.properties.name: Unsupported keyword "minLength".',
    '$.properties.rows: Tuple-form "items" (an array of schemas) is not supported; use a single schema object.',
    '$.properties.cell.items: Unsupported keyword "format".',
    "$.properties.flag: A schema must be a JSON object, but boolean was found. Boolean schemas are not supported.",
    '$.properties.kind: "type" has unsupported value "text"; expected one of string, number, integer, boolean, object, array, null.',
    '$.properties.level: "enum" must be a non-empty array of allowed values.',
    '$.properties.extra.additionalProperties: Unsupported keyword "$ref".',
    '$: "required" must be an array of property names.'
  ]);

  assert.throws(
    () => compileJsonSchema(schema),
    (err: unknown) => {
      assert.ok(err instanceof UnsupportedJsonSchemaError);
      assert.equal(err.name, "UnsupportedJsonSchemaError");
      assert.match(err.message, /^The JSON Schema uses features outside the supported subset:\n/);
      assert.match(err.message, /\n- \$\.properties\.name: Unsupported keyword "pattern"\.\n/);
      assert.match(
        err.message,
        /Supported validation keywords: type, properties, required, items, enum, additionalProperties\./
      );
      return true;
    }
  );
});

test("compileJsonSchema rejects malformed schemas", () => {
  assert.deepEqual(schemaIssuesOf(true), [
    "$: A schema must be a JSON object, but boolean was found. Boolean schemas are not supported."
  ]);
  assert.deepEqual(schemaIssuesOf("string"), [
    "$: A schema must be a JSON object, but string was found. Boolean schemas are not supported."
  ]);
  assert.deepEqual(schemaIssuesOf(null), [
    "$: A schema must be a JSON object, but null was found. Boolean schemas are not supported."
  ]);
  assert.deepEqual(schemaIssuesOf({ type: [] }), ['$: "type" must name at least one type.']);
  assert.deepEqual(schemaIssuesOf({ type: 7 }), [
    '$: "type" has unsupported value 7; expected one of string, number, integer, boolean, object, array, null.'
  ]);
  assert.deepEqual(schemaIssuesOf({ properties: [] }), [
    '$: "properties" must be an object that maps property names to schemas.'
  ]);
  assert.deepEqual(schemaIssuesOf({ required: ["a", 1] }), ['$: "required" must be an array of property names.']);
  assert.deepEqual(schemaIssuesOf({ additionalProperties: "no" }), [
    '$: "additionalProperties" must be a boolean or a schema object.'
  ]);
  assert.deepEqual(schemaIssuesOf({ items: false }), [
    "$.items: A schema must be a JSON object, but boolean was found. Boolean schemas are not supported."
  ]);

  let nested: Record<string, unknown> = { type: "string" };
  for (let depth = 0; depth < 70; depth += 1) nested = { type: "array", items: nested };
  const depthIssues = schemaIssuesOf(nested);
  assert.equal(depthIssues.length, 1);
  assert.match(depthIssues[0], /: Schemas nested deeper than 64 levels are not supported\.$/);
});

test("annotation keywords are accepted and do not constrain values", () => {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://example.test/report.json",
    $comment: "Internal note",
    title: "Report",
    description: "A review report",
    default: { summary: "" },
    examples: [{ summary: "ok" }],
    type: "object",
    properties: {
      summary: { type: "string", title: "Summary", description: "One line", default: "", examples: ["ok"] }
    },
    required: ["summary"]
  };
  assert.equal(validateJsonSchema(schema, { summary: "fine" }).valid, true);
  assert.deepEqual(issuesOf(schema, { summary: 1 }), ["$.summary: Expected type string but received number."]);
});

test("validation stops collecting after the issue cap and says so", () => {
  const schema = { type: "array", items: { type: "string" } };
  const result = validateJsonSchema(schema, Array.from({ length: 40 }, (_, index) => index));
  assert.equal(result.valid, false);
  assert.equal(result.truncated, true);
  assert.equal(result.issues.length, MAX_JSON_SCHEMA_ISSUES);
  assert.equal(result.issues[0].path, "$[0]");
  assert.equal(result.issues[MAX_JSON_SCHEMA_ISSUES - 1].path, `$[${MAX_JSON_SCHEMA_ISSUES - 1}]`);

  const rendered = formatJsonSchemaIssues(result.issues, result.truncated).split("\n");
  assert.equal(rendered.length, MAX_JSON_SCHEMA_ISSUES + 1);
  assert.equal(rendered[0], "- $[0]: Expected type string but received number.");
  assert.equal(rendered[rendered.length - 1], `- Further issues were omitted after the first ${MAX_JSON_SCHEMA_ISSUES}.`);

  const exact = validateJsonSchema(schema, Array.from({ length: MAX_JSON_SCHEMA_ISSUES }, (_, index) => index));
  assert.equal(exact.issues.length, MAX_JSON_SCHEMA_ISSUES);
  assert.equal(exact.truncated, false, "a list that holds every issue is not marked as truncated");
});

test("a compiled validator can be reused and keeps no state between values", () => {
  const validate = compileJsonSchema({ type: "object", properties: { n: { type: "integer" } }, required: ["n"] });
  assert.equal(validate({ n: 1 }).valid, true);
  assert.equal(validate({ n: "1" }).valid, false);
  assert.equal(validate({}).valid, false);
  assert.deepEqual(validate({ n: 2 }), { valid: true, issues: [], truncated: false });
});
