import { dereference, Validator } from '@cfworker/json-schema';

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
  // On a copy: the validator marks the schema it is given (hidden properties), and the client's goes to the provider again.
  const { valid, errors } = new Validator(structuredClone(schema) as never, '2020-12', false).validate(value);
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

/** Keywords whose values are data, not subschemas: not searched for `pattern` or `$ref`. */
const DATA_KEYWORDS = new Set(['const', 'enum', 'default', 'examples']);

/**
 * What would make the validator throw on this schema instead of answering, checked before any paid call: a `pattern` (or a
 * `patternProperties` key) that is not a valid regular expression, or a `$ref` / `$dynamicRef` / `$recursiveRef` that does
 * not resolve inside the schema (nothing is fetched). The answer is where and what, or null when the schema can be used.
 */
export function schemaProblem(schema: object): string | null {
  const copy = structuredClone(schema) as Record<string, unknown>;
  let lookup: Record<string, unknown>;
  try { lookup = dereference(copy as never) as Record<string, unknown>; } catch { return 'an $id or a $ref is not a valid URI reference'; }
  const regexOk = (p: string) => { try { new RegExp(p, 'u'); return true; } catch { return false; } };
  const walk = (node: unknown, at: string): string | null => {
    if (Array.isArray(node)) {
      for (const [i, v] of node.entries()) { const r = walk(v, `${at}/${i}`); if (r) return r; }
      return null;
    }
    if (typeof node !== 'object' || node === null) return null;
    const n = node as Record<string, unknown>;
    if (typeof n.pattern === 'string' && !regexOk(n.pattern)) return `${at}/pattern: not a valid regular expression`;
    if (typeof n.patternProperties === 'object' && n.patternProperties !== null) {
      for (const k of Object.keys(n.patternProperties)) if (!regexOk(k)) return `${at}/patternProperties: a key is not a valid regular expression`;
    }
    for (const [kw, abs] of [['$ref', '__absolute_ref__'], ['$dynamicRef', '__absolute_dynamic_ref__'], ['$recursiveRef', '__absolute_recursive_ref__']] as const) {
      if (typeof n[kw] !== 'string') continue;
      const uri = (n[abs] as string | undefined) ?? (n[kw] as string);
      if (!Object.hasOwn(lookup, uri)) return `${at}/${kw}: does not resolve inside the schema`;
    }
    for (const [k, v] of Object.entries(n)) {
      if (DATA_KEYWORDS.has(k)) continue;
      const r = walk(v, `${at}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`);
      if (r) return r;
    }
    return null;
  };
  return walk(copy, '');
}
