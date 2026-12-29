import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PROVIDER_IDS, questionAnswersSchema, type KeyCheckResult, type ProviderId, type SecretStatus } from '@motion-studio/shared';
import type { HttpDeps } from '../providers/http.ts';
import { checkKey, type KeyCheckCache } from '../providers/key-check.ts';
import type { SecretsVault } from '../secrets/vault.ts';
import { PermissionsStore } from '../approvals/permissions-store.ts';
import type { ApprovalBroker } from '../approvals/broker.ts';
import { CodedError, WorkspaceError, type WorkspaceStore } from '../workspace-store.ts';
import { t } from '../i18n.ts';

export interface SettingsRoutesContext {
  vault: SecretsVault; approvals: ApprovalBroker; requireWorkspace: () => WorkspaceStore;
  /** Key checks: results in core memory only, probes over `keyCheckHttp` (read-only, free endpoints). */
  keyChecks: KeyCheckCache; keyCheckHttp: HttpDeps;
  /** Server phase 4, Task 9: who may answer an approval of `jobId` (behind the platform); absent: anyone (single-user). */
  mayAnswer?: ApprovalOwnerCheck;
  /** Final review R2: the projects the request may not see (their approvals are left out of the list). Absent: none. */
  hidden?: (req: FastifyRequest) => (slug: string) => boolean;
}

/** Server phase 4, Task 9 (spec §10): true when the request's person may answer an approval of the job `jobId`. */
export type ApprovalOwnerCheck = (req: FastifyRequest, jobId: string) => boolean;

const LABEL: Record<ProviderId, string> = { openai: 'OpenAI', elevenlabs: 'ElevenLabs', pexels: 'Pexels', unsplash: 'Unsplash', higgsfield: 'Higgsfield', gemini: 'Gemini', anthropic: 'Anthropic' };

const providerOf = (p: string): ProviderId => {
  if (!(PROVIDER_IDS as readonly string[]).includes(p)) throw new WorkspaceError(400, t().errors.unknownProvider({ provider: p }));
  return p as ProviderId;
};

/** The pending approvals, their decisions and (user note 8) the answer to the agent's question. */
export function registerApprovalRoutes(app: FastifyInstance, approvals: ApprovalBroker, mayAnswer?: ApprovalOwnerCheck, hidden?: (req: FastifyRequest) => (slug: string) => boolean) {
  /**
   * Server phase 4, Task 9 (spec §10): behind the platform an approval is answered by the person who started its job or by
   * an admin; anyone else gets 403 `approval-not-yours` and the request keeps waiting. An unknown approval stays a 404.
   */
  const owner = (req: FastifyRequest, id: string) => {
    if (!mayAnswer) return;
    const request = approvals.pending().find((r) => r.id === id);
    if (request && !mayAnswer(req, request.jobId)) throw new CodedError(403, t().platform.approvalNotYours, 'approval-not-yours');
  };
  app.get('/api/approvals', async (req) => { const h = hidden?.(req) ?? (() => false); return approvals.pending().filter((r) => !h(r.projectSlug)); });
  app.post<{ Params: { id: string }; Body: { decision?: unknown } }>('/api/approvals/:id', async (req) => {
    owner(req, req.params.id);
    const d = req.body?.decision;
    if (d !== 'once' && d !== 'always' && d !== 'deny') throw new WorkspaceError(400, t().errors.invalidDecision);
    return approvals.decide(req.params.id, d);
  });
  app.post<{ Params: { id: string }; Body: { answers?: unknown } }>('/api/approvals/:id/answer', async (req) => {
    owner(req, req.params.id);
    const parsed = questionAnswersSchema.safeParse(req.body?.answers);
    if (!parsed.success) throw new WorkspaceError(400, t().errors.invalidAnswer);
    return approvals.answer(req.params.id, parsed.data);
  });
}

export function registerSettingsRoutes(app: FastifyInstance, ctx: SettingsRoutesContext) {
  const statusOf = async (p: ProviderId): Promise<SecretStatus> => (await ctx.vault.status()).find((s) => s.provider === p)!;
  const notEnv = async (p: ProviderId) => {
    if ((await statusOf(p)).source === 'env') throw new WorkspaceError(409, t().errors.keyFromEnv);
  };
  /** Tests the key the vault has now (keychain or environment) and remembers the result; null without a key. */
  const runCheck = async (p: ProviderId): Promise<KeyCheckResult | null> => {
    const key = await ctx.vault.get(p);
    if (!key) return null;
    const fresh = await checkKey(ctx.keyCheckHttp, p, key);
    // The key was replaced or removed while the probes ran: the result belongs to the old key and is not remembered.
    if ((await ctx.vault.get(p)) !== key) return fresh;
    return ctx.keyChecks.merge(p, fresh);
  };
  app.get('/api/secrets', async () => ctx.vault.status());
  app.get('/api/secrets/checks', async () => Object.fromEntries(PROVIDER_IDS.map((p) => [p, ctx.keyChecks.get(p)])));
  // Saving tests the new key (unless `check: false`: the UI saves first, then asks for the test, to say "Saved · checking…").
  app.put<{ Params: { provider: string }; Body: { value?: unknown; check?: unknown } }>('/api/secrets/:provider', async (req) => {
    const p = providerOf(req.params.provider);
    await notEnv(p);
    await ctx.vault.set(p, typeof req.body?.value === 'string' ? req.body.value : '');
    // What was known belongs to the old key.
    ctx.keyChecks.clear(p);
    const check = req.body?.check === false ? null : await runCheck(p);
    return { ...(await statusOf(p)), check };
  });
  app.post<{ Params: { provider: string } }>('/api/secrets/:provider/check', async (req) => {
    const p = providerOf(req.params.provider);
    const check = await runCheck(p);
    if (!check) throw new WorkspaceError(409, t().providers.configureKey({ provider: LABEL[p] }));
    return check;
  });
  app.delete<{ Params: { provider: string } }>('/api/secrets/:provider', async (req) => {
    const p = providerOf(req.params.provider);
    await notEnv(p);
    await ctx.vault.delete(p);
    ctx.keyChecks.clear(p);
    return statusOf(p);
  });
  registerApprovalRoutes(app, ctx.approvals, ctx.mayAnswer, ctx.hidden);
  app.get<{ Params: { slug: string } }>('/api/projects/:slug/permissions', async (req) => {
    const ws = ctx.requireWorkspace();
    await ws.getProject(req.params.slug);
    return new PermissionsStore(ws.projectDir(req.params.slug)).list();
  });
  app.delete<{ Params: { slug: string }; Body: { rule?: unknown } }>('/api/projects/:slug/permissions', async (req) => {
    if (typeof req.body?.rule !== 'string') throw new WorkspaceError(400, t().errors.ruleMissing);
    const ws = ctx.requireWorkspace();
    await ws.getProject(req.params.slug);
    await new PermissionsStore(ws.projectDir(req.params.slug)).remove(req.body.rule);
    return { ok: true };
  });
}
