import type { FastifyInstance, FastifyRequest } from 'fastify';
import { transcriptionModelIdSchema, type TranscriptionModelId, type WhisperAdminView, type WhisperFound } from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { detectWhispers, identifyWhisper } from '../transcription/detect.ts';
import {
  installedModels, installWhisperModel, removeWhisperModel, WHISPER_MODELS, WHISPER_REDIRECT_HOSTS, type WhisperModelManifest,
} from '../transcription/models.ts';
import { CodedError } from '../workspace-store.ts';
import type { AuditLog } from './audit.ts';
import { PlatformError, requireServerAdmin } from './guards.ts';

/** Test seams of the server's Whisper: what is on the PATH, the network of the downloads, the manifest and its redirect hosts. */
export interface WhisperAdminDeps {
  detect?: () => Promise<WhisperFound[]>;
  fetch?: typeof fetch;
  manifest?: WhisperModelManifest;
  redirectHosts?: readonly string[];
}

type Install = NonNullable<WhisperAdminView['install']>;
interface Actor { id: string; email: string; ip: string }

/**
 * The server's Whisper (spec §2.14): the program is whatever the server's PATH holds (detected once, when the platform
 * starts), the models live in `<dataDir>/whisper/`, shared by every workspace. One install at a time per model; the install
 * is long, so it runs in the background and its progress is read through `view()`.
 */
export class WhisperAdmin {
  private readonly detected: Promise<WhisperFound | null>;
  private readonly installs = new Map<TranscriptionModelId, Install>();
  private last: Install | null = null;
  private readonly manifest: WhisperModelManifest;

  constructor(private readonly dataDir: string, private readonly audit: AuditLog, private readonly deps: WhisperAdminDeps = {}) {
    this.manifest = deps.manifest ?? WHISPER_MODELS;
    this.detected = this.detect().catch(() => null);
  }

  private async detect(): Promise<WhisperFound | null> {
    const list = this.deps.detect
      ? await this.deps.detect()
      : process.env.VITEST ? [] : await detectWhispers({ pathEnv: process.env.PATH ?? '', probe: identifyWhisper });
    return list.find((w) => w.problem === undefined) ?? null;
  }

  async view(): Promise<WhisperAdminView> {
    const program = await this.detected;
    const models = (await installedModels(this.dataDir, this.manifest)).map(({ id, sizeBytes, installed }) => ({ id, sizeBytes, installed }));
    return { program: program ? { path: program.program, version: program.version } : null, models, install: this.last ? { ...this.last } : null };
  }

  startInstall(id: TranscriptionModelId, actor: Actor): void {
    if (this.installs.get(id)?.state === 'running') throw new CodedError(409, t().platform.whisperInstalling, 'install-running');
    const spec = this.manifest[id];
    const install: Install = { model: id, state: 'running', bytes: 0, total: spec.sizeBytes };
    this.installs.set(id, install);
    this.last = install;
    void installWhisperModel({
      id, appDataDir: this.dataDir, consent: true, sizeBytes: spec.sizeBytes, manifest: this.manifest,
      allowRedirectHosts: this.deps.redirectHosts ?? WHISPER_REDIRECT_HOSTS,
      ...(this.deps.fetch ? { fetchImpl: this.deps.fetch } : {}),
      onProgress: (p) => { install.bytes = p.bytes; if (p.total) install.total = p.total; },
    }).then(() => {
      install.state = 'done';
      install.bytes = install.total;
      this.audit.append({ actorType: 'user', actorId: actor.id, actorLabel: actor.email, ip: actor.ip, action: 'whisper.model_installed', target: id });
    }, () => {
      install.state = 'failed';
      install.error = t().platform.whisperFailed;
    });
  }

  async remove(id: TranscriptionModelId, actor: Actor): Promise<void> {
    if (this.installs.get(id)?.state === 'running') throw new CodedError(409, t().platform.whisperInstalling, 'install-running');
    await removeWhisperModel(id, this.dataDir, this.manifest);
    if (this.last?.model === id) this.last = null;
    this.installs.delete(id);
    this.audit.append({ actorType: 'user', actorId: actor.id, actorLabel: actor.email, ip: actor.ip, action: 'whisper.model_removed', target: id });
  }
}

/** Routes of `/api/admin/whisper` (server administrators). */
export function registerWhisperRoutes(scope: FastifyInstance, whisper: WhisperAdmin): void {
  const actorOf = (req: FastifyRequest): Actor => {
    const s = requireServerAdmin(req);
    return { id: s.user.id, email: s.user.email, ip: req.ip };
  };
  const modelOf = (id: string): TranscriptionModelId => {
    const r = transcriptionModelIdSchema.safeParse(id);
    if (!r.success) throw new PlatformError(404, 'not-found', t().errors.notFound);
    return r.data;
  };

  scope.get('/whisper', async (req) => { requireServerAdmin(req); return whisper.view(); });
  scope.post<{ Params: { id: string } }>('/whisper/models/:id', async (req, reply) => {
    const actor = actorOf(req);
    whisper.startInstall(modelOf(req.params.id), actor);
    return reply.status(202).send(await whisper.view());
  });
  scope.delete<{ Params: { id: string } }>('/whisper/models/:id', async (req) => {
    const actor = actorOf(req);
    await whisper.remove(modelOf(req.params.id), actor);
    return whisper.view();
  });
}
