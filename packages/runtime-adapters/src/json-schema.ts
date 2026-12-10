/**
 * Dependency-free validator for a deliberately small JSON Schema subset. A schema has to be
 * compiled before it can validate anything, and compilation rejects every keyword outside the
 * subset, so a constraint is never skipped silently.
 */

/** Keywords that constrain values. Every one of them is enforced. */
export const JSON_SCHEMA_VALIDATION_KEYWORDS = [
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "additionalProperties"
] as const;

/** Keywords that describe a schema without constraining values. They are accepted and ignored. */
export const JSON_SCHEMA_ANNOTATION_KEYWORDS = [
  "$schema",
  "$id",
  "$comment",
  "title",
  "description",
  "default",
  "examples"
] as const;

const JSON_SCHEMA_TYPES = ["string", "number", "integer", "boolean", "object", "array", "null"] as const;

type JsonSchemaType = (typeof JSON_SCHEMA_TYPES)[number];

/** Upper bound on the issues collected by one compilation or one validation run. */
export const MAX_JSON_SCHEMA_ISSUES = 25;

const MAX_SCHEMA_DEPTH = 64;
const MAX_PREVIEW_CHARS = 60;
const MAX_ENUM_PREVIEW_VALUES = 12;

export interface JsonSchemaIssue {
  /** Location of the offending value or schema node. `$` is the root, e.g. `$.items[2].name`. */
  path: string;
  message: string;
}

export interface JsonSchemaValidationResult {
  valid: boolean;
  issues: JsonSchemaIssue[];
  /** True when more issues exist than the `MAX_JSON_SCHEMA_ISSUES` that were collected. */
  truncated: boolean;
}

export type JsonSchemaValidator = (value: unknown) => JsonSchemaValidationResult;

interface CompiledSchema {
  types: JsonSchemaType[] | null;
  enumValues: unknown[] | null;
  properties: Map<string, CompiledSchema>;
  required: string[];
  items: CompiledSchema | null;
  /** `true` leaves undeclared properties unconstrained, `false` forbids them. */
  additionalProperties: boolean | CompiledSchema;
}

const VALIDATION_KEYWORDS: ReadonlySet<string> = new Set(JSON_SCHEMA_VALIDATION_KEYWORDS);
const ANNOTATION_KEYWORDS: ReadonlySet<string> = new Set(JSON_SCHEMA_ANNOTATION_KEYWORDS);
const KNOWN_TYPES: ReadonlySet<string> = new Set(JSON_SCHEMA_TYPES);

class IssueCollector {
  readonly issues: JsonSchemaIssue[] = [];
  truncated = false;

  add(path: string, message: string): void {
    if (this.issues.length >= MAX_JSON_SCHEMA_ISSUES) {
      this.truncated = true;
      return;
    }
    this.issues.push({ path, message });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(target: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function joinKey(path: string, key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function describeValueType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return "non-finite number";
  return typeof value;
}

function preview(value: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (text === undefined) text = String(value);
  return text.length > MAX_PREVIEW_CHARS ? `${text.slice(0, MAX_PREVIEW_CHARS - 3)}...` : text;
}

function matchesType(type: JsonSchemaType, value: unknown): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
  }
}

function jsonEquals(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((entry, index) => jsonEquals(entry, right[index]))
    );
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    return (
      leftKeys.length === Object.keys(right).length &&
      leftKeys.every((key) => hasOwn(right, key) && jsonEquals(left[key], right[key]))
    );
  }
  return false;
}

function compileNode(schema: unknown, path: string, depth: number, issues: IssueCollector): CompiledSchema | null {
  if (!isPlainObject(schema)) {
    issues.add(
      path,
      `A schema must be a JSON object, but ${describeValueType(schema)} was found. Boolean schemas are not supported.`
    );
    return null;
  }
  if (depth > MAX_SCHEMA_DEPTH) {
    issues.add(path, `Schemas nested deeper than ${MAX_SCHEMA_DEPTH} levels are not supported.`);
    return null;
  }

  const compiled: CompiledSchema = {
    types: null,
    enumValues: null,
    properties: new Map(),
    required: [],
    items: null,
    additionalProperties: true
  };

  for (const keyword of Object.keys(schema)) {
    if (!VALIDATION_KEYWORDS.has(keyword) && !ANNOTATION_KEYWORDS.has(keyword)) {
      issues.add(path, `Unsupported keyword ${JSON.stringify(keyword)}.`);
    }
  }

  if (hasOwn(schema, "type")) {
    const declared = Array.isArray(schema.type) ? schema.type : [schema.type];
    const unknown = declared.filter((entry) => typeof entry !== "string" || !KNOWN_TYPES.has(entry));
    if (declared.length === 0) {
      issues.add(path, `"type" must name at least one type.`);
    } else if (unknown.length > 0) {
      issues.add(
        path,
        `"type" has unsupported value ${preview(unknown[0])}; expected one of ${JSON_SCHEMA_TYPES.join(", ")}.`
      );
    } else {
      compiled.types = declared as JsonSchemaType[];
    }
  }

  if (hasOwn(schema, "enum")) {
    if (!Array.isArray(schema.enum) || schema.enum.length === 0) {
      issues.add(path, `"enum" must be a non-empty array of allowed values.`);
    } else {
      compiled.enumValues = schema.enum;
    }
  }

  if (hasOwn(schema, "properties")) {
    if (!isPlainObject(schema.properties)) {
      issues.add(path, `"properties" must be an object that maps property names to schemas.`);
    } else {
      const propertiesPath = joinKey(path, "properties");
      for (const name of Object.keys(schema.properties)) {
        const child = compileNode(schema.properties[name], joinKey(propertiesPath, name), depth + 1, issues);
        if (child) compiled.properties.set(name, child);
      }
    }
  }

  if (hasOwn(schema, "required")) {
    const required = schema.required;
    if (!Array.isArray(required) || required.some((entry) => typeof entry !== "string")) {
      issues.add(path, `"required" must be an array of property names.`);
    } else {
      compiled.required = required as string[];
    }
  }

  if (hasOwn(schema, "items")) {
    if (Array.isArray(schema.items)) {
      issues.add(path, `Tuple-form "items" (an array of schemas) is not supported; use a single schema object.`);
    } else {
      compiled.items = compileNode(schema.items, joinKey(path, "items"), depth + 1, issues);
    }
  }

  if (hasOwn(schema, "additionalProperties")) {
    const additional = schema.additionalProperties;
    if (typeof additional === "boolean") {
      compiled.additionalProperties = additional;
    } else if (isPlainObject(additional)) {
      const child = compileNode(additional, joinKey(path, "additionalProperties"), depth + 1, issues);
      if (child) compiled.additionalProperties = child;
    } else {
      issues.add(path, `"additionalProperties" must be a boolean or a schema object.`);
    }
  }

  return compiled;
}

function validateNode(node: CompiledSchema, value: unknown, path: string, issues: IssueCollector): void {
  if (issues.truncated) return;

  if (node.types && !node.types.some((type) => matchesType(type, value))) {
    const expected = node.types.length === 1 ? `type ${node.types[0]}` : `one of types ${node.types.join(", ")}`;
    issues.add(path, `Expected ${expected} but received ${describeValueType(value)}.`);
    return;
  }

  if (node.enumValues && !node.enumValues.some((allowed) => jsonEquals(allowed, value))) {
    const shown = node.enumValues.slice(0, MAX_ENUM_PREVIEW_VALUES).map(preview).join(", ");
    const hidden = node.enumValues.length - MAX_ENUM_PREVIEW_VALUES;
    const more = hidden > 0 ? `, and ${hidden} more` : "";
    issues.add(path, `Value ${preview(value)} is not one of the allowed values: ${shown}${more}.`);
  }

  if (isPlainObject(value)) {
    for (const name of node.required) {
      if (!hasOwn(value, name)) issues.add(path, `Missing required property ${JSON.stringify(name)}.`);
    }
    for (const key of Object.keys(value)) {
      const declared = node.properties.get(key);
      if (declared) {
        validateNode(declared, value[key], joinKey(path, key), issues);
      } else if (node.additionalProperties === false) {
        issues.add(path, `Unexpected property ${JSON.stringify(key)}; the schema allows no additional properties.`);
      } else if (node.additionalProperties !== true) {
        validateNode(node.additionalProperties, value[key], joinKey(path, key), issues);
      }
    }
    return;
  }

  if (Array.isArray(value) && node.items) {
    for (let index = 0; index < value.length; index += 1) {
      if (issues.truncated) return;
      validateNode(node.items, value[index], `${path}[${index}]`, issues);
    }
  }
}

/** Renders issues as one `- path: message` line each, stating when the list is incomplete. */
export function formatJsonSchemaIssues(issues: readonly JsonSchemaIssue[], truncated = false): string {
  const lines = issues.map((issue) => `- ${issue.path}: ${issue.message}`);
  if (truncated) lines.push(`- Further issues were omitted after the first ${issues.length}.`);
  return lines.join("\n");
}

/** Thrown when a schema is malformed or uses anything outside the supported subset. */
export class UnsupportedJsonSchemaError extends Error {
  readonly issues: JsonSchemaIssue[];

  constructor(issues: JsonSchemaIssue[], truncated: boolean) {
    super(
      `The JSON Schema uses features outside the supported subset:\n${formatJsonSchemaIssues(issues, truncated)}\n` +
        `Supported validation keywords: ${JSON_SCHEMA_VALIDATION_KEYWORDS.join(", ")}. ` +
        `Annotation keywords (${JSON_SCHEMA_ANNOTATION_KEYWORDS.join(", ")}) are accepted and ignored.`
    );
    this.name = "UnsupportedJsonSchemaError";
    this.issues = issues;
  }
}

/**
 * Checks `schema` against the supported subset and returns a validator for it. Throws
 * `UnsupportedJsonSchemaError`, listing every offending location, when the schema is malformed or
 * relies on an unsupported keyword.
 */
export function compileJsonSchema(schema: unknown): JsonSchemaValidator {
  const schemaIssues = new IssueCollector();
  const root = compileNode(schema, "$", 0, schemaIssues);
  if (!root || schemaIssues.issues.length > 0) {
    throw new UnsupportedJsonSchemaError(schemaIssues.issues, schemaIssues.truncated);
  }
  return (value) => {
    const issues = new IssueCollector();
    validateNode(root, value, "$", issues);
    return { valid: issues.issues.length === 0, issues: issues.issues, truncated: issues.truncated };
  };
}

/** Compiles `schema` and validates `value` against it in one step. */
export function validateJsonSchema(schema: unknown, value: unknown): JsonSchemaValidationResult {
  return compileJsonSchema(schema)(value);
}
