import { Validator } from '@cfworker/json-schema';

/** One way an answer did not match its schema: where (a JSON Pointer, '' for the root) and which rule. Never a value. */
export interface SchemaMismatch { path: string; rule: string }

/**
 * Keywords that only say "something below failed": the failure below is reported on its own, with its path, so these add
 * nothing (and `additionalProperties` reports the extra property as a `false` schema at its own path).
 */
const AGGREGATES = new Set(['properties', 'patternProperties', 'additionalProperties', 'items', 'prefixItems', 'unevaluatedProperties', 'unevaluatedItems', '$ref', '$dynamicRef', 'allOf']);
const MAX_ERRORS = 50;

/**
 * Validates `value` against the JSON Schema (draft 2020-12, `@cfworker/json-schema`): `[]` when it matches. The answer holds
 * paths and rule names only: the validator's own error texts quote values, and they never leave this function.
 */
export function validateAgainst(schema: object, value: unknown): SchemaMismatch[] {
  const { valid, errors } = new Validator(schema as never, '2020-12', false).validate(value);
  if (valid) return [];
  const out: SchemaMismatch[] = [];
  const seen = new Set<string>();
  for (const e of errors) {
    if (AGGREGATES.has(e.keyword)) continue;
    const path = e.instanceLocation.replace(/^#/, '');
    const rule = e.keyword === 'false' ? 'not-allowed' : e.keyword;
    const k = `${path}\u0000${rule}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ path, rule });
    if (out.length >= MAX_ERRORS) break;
  }
  // Only aggregates (should not happen): still say where it failed.
  return out.length ? out : [{ path: '', rule: errors[0]?.keyword ?? 'schema' }];
}
