import { WorkspaceError, CodedError } from '../../workspace-store.ts';
import { AccountError } from '../accounts.ts';
import { PlatformError } from '../guards.ts';
import { McpToolError } from '../mcp/tools/registry.ts';
import { WorkspaceAccessError } from '../workspaces.ts';
import { ProviderError } from '../../providers/http.ts';

/**
 * A refusal of the service API, answered as `{ error: { code, message, ...extra } }`. The codes are the API's stable ones
 * (spec §2): `unauthorized`, `not-found`, `invalid-request`, `forbidden`, `conflict`, `budget-exceeded`,
 * `idempotency-conflict`, `idempotency-in-progress`, `rate-limited`, `timeout`, `provider-error`, `purged`, `internal`, and the
 * permanent 409s `external-ref-taken` and `asset-purged` (unlike `conflict`, which says "not now", they say "never").
 * The messages are English: the API is a developer interface, whatever the server's language.
 */
export class SvcError extends Error {
  constructor(
    public readonly status: number, public readonly code: string, message: string,
    public readonly extra?: Record<string, unknown>, public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'SvcError';
  }
}

/** The body of a service API refusal. */
export function svcErrorBody(e: SvcError): { error: Record<string, unknown> } {
  return { error: { code: e.code, message: e.message, ...e.extra } };
}

export const SVC_MESSAGES = {
  unauthorized: 'A valid service key is required (Authorization: Bearer mss_...).',
  notFound: 'Not found.',
  forbidden: 'This is not allowed.',
  invalidRequest: 'The request is not valid.',
  rateLimited: 'Too many requests: retry later.',
  internal: 'Something went wrong on the server.',
  idempotencyConflict: 'This Idempotency-Key was already used with another body.',
  idempotencyInProgress: 'A request with this Idempotency-Key is still in progress.',
  idempotencyKeyInvalid: 'The Idempotency-Key must be 1 to 255 visible ASCII characters.',
  purged: 'This object was purged: it is gone for good.',
  purging: 'A purge of this project is running: retry once it ends.',
} as const;

/** 410 `purged`: the object was purged (spec §7); its id and its externalRef stay taken. */
export const purgedError = (): SvcError => new SvcError(410, 'purged', SVC_MESSAGES.purged);

/** 409 `external-ref-taken`: a new object with the externalRef of a purged one (refs are never reused). Permanent. */
export const refPurgedError = (): SvcError => new SvcError(409, 'external-ref-taken', 'This externalRef belonged to an object that was purged: refs of purged objects are never reused.');

/** 409 `external-ref-taken`: the externalRef already names something else (an asset of another project). Permanent. */
export const refTakenError = (message: string): SvcError => new SvcError(409, 'external-ref-taken', message);

/** 409 `asset-purged`: a version that used a purged asset cannot be exported. Permanent: start a new turn. */
export const assetPurgedError = (): SvcError => new SvcError(409, 'asset-purged', 'An asset this version used was purged, and its outputs with it: start a new turn, then export the new version.');

/** The status, code, message and Retry-After of whatever was thrown: an inner call's refusal or a core/platform error. */
function partsOf(err: unknown): { status: number; code: string; message: string; retryAfterSec?: number; extra?: Record<string, unknown> } | null {
  if (err instanceof McpToolError) return { status: err.status, code: err.code, message: err.message };
  if (err instanceof PlatformError) return { status: err.status, code: err.platformCode, message: err.message, ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}) };
  if (err instanceof CodedError) return { status: err.status, code: err.apiCode, message: err.message, ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}) };
  if (err instanceof AccountError) return { status: err.status, code: err.accountCode, message: err.message };
  if (err instanceof WorkspaceAccessError) return { status: err.status, code: err.accessCode, message: err.message };
  if (err instanceof WorkspaceError) return { status: err.status, code: err.code ?? 'error', message: err.message };
  // A ProviderError's message is shown to the client as is, so it must be English: only /llm's llm/http.ts throws English ones
  // (the core's providers/http.ts ProviderErrors are localized, and never reach this façade).
  if (err instanceof ProviderError) {
    if (err.status === 504) return { status: 504, code: 'timeout', message: err.message };
    if (err.status === 429) return { status: 429, code: 'rate-limited', message: err.message, ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}) };
    if (err.status === 413) return { status: 400, code: 'invalid-request', message: err.message };
    // 401 (the provider's key is not ours to show) and anything else: the provider failed.
    return { status: 502, code: 'provider-error', message: err.message, extra: { providerStatus: err.upstreamStatus } };
  }
  // Fastify's own refusals (a body that does not parse, an unsupported media type...).
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) return { status, code: 'invalid-request', message: SVC_MESSAGES.invalidRequest };
  return null;
}

/**
 * Maps anything thrown inside a service route to the API's answer. Inner refusals keep their status; not-found and
 * forbidden get a fixed message (an inner one may name a slug or a path). A core 503 is a provider's failure (the core
 * answers a provider's refusal that way) → 502 `provider-error`. Anything else is a 500 `internal`, without its message.
 */
export function toSvcError(err: unknown): SvcError {
  if (err instanceof SvcError) return err;
  const p = partsOf(err);
  if (!p) return new SvcError(500, 'internal', SVC_MESSAGES.internal);
  const { status, code, message, retryAfterSec } = p;
  if (err instanceof ProviderError) {
    if (code === 'rate-limited') return new SvcError(429, code, message || SVC_MESSAGES.rateLimited, retryAfterSec !== undefined ? { retryAfter: retryAfterSec } : undefined, retryAfterSec);
    if (code === 'provider-error') return new SvcError(502, code, message, p.extra);
    return new SvcError(status, code, message);
  }
  if (status === 401) return new SvcError(401, 'unauthorized', SVC_MESSAGES.unauthorized);
  if (status === 404) return new SvcError(404, 'not-found', SVC_MESSAGES.notFound);
  if (status === 403) return new SvcError(403, 'forbidden', SVC_MESSAGES.forbidden);
  if (status === 409 && code === 'budget-exceeded') return new SvcError(409, 'budget-exceeded', message);
  if (status === 409 || status === 423) return new SvcError(status, 'conflict', message);
  if (status === 429) {
    return new SvcError(429, 'rate-limited', message || SVC_MESSAGES.rateLimited, retryAfterSec !== undefined ? { retryAfter: retryAfterSec } : undefined, retryAfterSec);
  }
  if (status >= 400 && status < 500) return new SvcError(status, 'invalid-request', message || SVC_MESSAGES.invalidRequest);
  if (status === 503) return new SvcError(502, 'provider-error', message);
  return new SvcError(500, 'internal', SVC_MESSAGES.internal);
}
