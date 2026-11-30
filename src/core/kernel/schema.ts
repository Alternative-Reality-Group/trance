import { type OutputUnit, Validator } from '@cfworker/json-schema';

/**
 * JSON Schema checks that interpret schemas rather than compiling them to
 * code, so they work where `eval` and `new Function` are not allowed: edge
 * runtimes, browser extensions, pages with a strict Content Security Policy.
 */

export type JsonSchema = Record<string, unknown>;

const typeName = { enum: ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'] };
const schemaRef = { $ref: '#' };
const schemaArray = { type: 'array', minItems: 1, items: schemaRef };
const nonNegative = { type: 'integer', minimum: 0 };
const stringArray = { type: 'array', items: { type: 'string' }, uniqueItems: true };

/** The structural part of the draft-07 meta-schema: enough to refuse a schema that is not one. */
const META: JsonSchema = {
  $id: 'urn:trance:meta-schema',
  type: ['object', 'boolean'],
  properties: {
    $id: { type: 'string' },
    $schema: { type: 'string' },
    $ref: { type: 'string' },
    $comment: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    readOnly: { type: 'boolean' },
    writeOnly: { type: 'boolean' },
    multipleOf: { type: 'number', exclusiveMinimum: 0 },
    maximum: { type: 'number' },
    exclusiveMaximum: { type: 'number' },
    minimum: { type: 'number' },
    exclusiveMinimum: { type: 'number' },
    maxLength: nonNegative,
    minLength: nonNegative,
    pattern: { type: 'string' },
    additionalItems: schemaRef,
    items: { anyOf: [schemaRef, schemaArray] },
    maxItems: nonNegative,
    minItems: nonNegative,
    uniqueItems: { type: 'boolean' },
    contains: schemaRef,
    maxProperties: nonNegative,
    minProperties: nonNegative,
    required: stringArray,
    additionalProperties: schemaRef,
    definitions: { type: 'object', additionalProperties: schemaRef },
    $defs: { type: 'object', additionalProperties: schemaRef },
    properties: { type: 'object', additionalProperties: schemaRef },
    patternProperties: { type: 'object', additionalProperties: schemaRef },
    dependencies: { type: 'object', additionalProperties: { anyOf: [schemaRef, stringArray] } },
    propertyNames: schemaRef,
    enum: { type: 'array' },
    type: { anyOf: [typeName, { type: 'array', items: typeName, minItems: 1, uniqueItems: true }] },
    format: { type: 'string' },
    if: schemaRef,
    then: schemaRef,
    else: schemaRef,
    allOf: schemaArray,
    anyOf: schemaArray,
    oneOf: schemaArray,
    not: schemaRef,
  },
};

const metaValidator = new Validator(META as any, '7', false);

/** Keywords whose failure only says that something inside them failed; the inner error is the useful one. */
const WRAPPERS = new Set(['properties', 'items', 'additionalItems', 'allOf', '$ref', 'patternProperties', 'contains']);

function describe(errors: OutputUnit[], dataVar: string): string {
  const specific = errors.filter((e) => !WRAPPERS.has(e.keyword));
  const shown = (specific.length ? specific : errors).slice(0, 5);
  return shown
    .map((e) => {
      const where = e.instanceLocation.replace(/^#/, '');
      return `${dataVar}${where ? where.replace(/\//g, '.').replace(/^\./, '.') : ''}: ${e.error}`;
    })
    .join('; ');
}

export interface CompiledSchema {
  /** A description of the problem, or null when the value conforms. */
  check(value: unknown): string | null;
}

/** Check that `schema` is a JSON Schema and prepare it for use. Throws a description of the problem. */
export function compileSchema(schema: unknown): CompiledSchema {
  const meta = metaValidator.validate(schema);
  if (!meta.valid) throw new Error(describe(meta.errors, 'schema'));
  const validator = new Validator(schema as any, '7', false);
  return {
    check(value) {
      const result = validator.validate(value);
      return result.valid ? null : describe(result.errors, 'value');
    },
  };
}
