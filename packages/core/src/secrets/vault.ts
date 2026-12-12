import { PROVIDER_IDS, type ProviderId, type SecretStatus } from '@motion-studio/shared';
import { WorkspaceError } from '../workspace-store.ts';
import { t } from '../i18n.ts';

export const PROVIDER_ENV: Record<ProviderId, string> = { openai: 'OPENAI_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY', pexels: 'PEXELS_API_KEY', unsplash: 'UNSPLASH_ACCESS_KEY' };
/**
 * The platform server's own settings (server phase 1): the secret key that encrypts the 2FA secrets, the data folder, the
 * first admin's invite, the `PLATFORM_*` switches, the bucket's `S3_*` settings (server phase 3), `PREVIEW_ORIGIN` and the dev-only `MS_DEV_UI_ORIGIN` (server phase 6). startPlatformServer removes them from `process.env` once read
 * (scrubPlatformEnv); they are also in SECRET_ENV, so a program the core starts never gets them anyway.
 */
export const PLATFORM_ENV: readonly string[] = [
  'SECRET_KEY', 'DATA_DIR', 'ADMIN_EMAIL', 'ADMIN_INVITE_REISSUE', 'PLATFORM_ORIGIN', 'PLATFORM_INSECURE_COOKIES', 'PLATFORM_TRUST_PROXY',
  'PREVIEW_ORIGIN', 'MS_DEV_UI_ORIGIN',
  'S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'S3_REGION', 'S3_PATH_STYLE',
];
/** Secrets the core reads from its own environment: never inherited by a program it starts (the agent, the MCP server, a Whisper). */
export const SECRET_ENV: readonly string[] = [...Object.values(PROVIDER_ENV), 'MOTION_STUDIO_BRIDGE_TOKEN', ...PLATFORM_ENV];
/** Removes the platform's settings (PLATFORM_ENV, and any other `PLATFORM_*` or `S3_*`) from `env` (default `process.env`), in place. */
export function scrubPlatformEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(env)) if (PLATFORM_ENV.includes(name) || name.startsWith('PLATFORM_') || name.startsWith('S3_')) delete env[name];
}
/** `env` without the core's secrets (SECRET_ENV). */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of SECRET_ENV) delete out[name];
  return out;
}

export interface SecretsVault {
  get(p: ProviderId): Promise<string | null>;
  set(p: ProviderId, value: string): Promise<void>;
  delete(p: ProviderId): Promise<void>;
  status(): Promise<SecretStatus[]>;
}

export function cleanSecret(value: string): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v.length > 500 || /[\x00-\x1f\x7f]/.test(v)) throw new WorkspaceError(400, t().errors.invalidKey);
  return v;
}

export function redact(text: string, secrets: string[]): string {
  // Longest first: a secret that contains another must not be left half visible.
  return secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length).reduce((t, s) => t.split(s).join('•••'), text);
}

abstract class BaseVault implements SecretsVault {
  constructor(protected readonly env: NodeJS.ProcessEnv) {}
  protected abstract read(p: ProviderId): Promise<string | null>;
  protected abstract write(p: ProviderId, v: string): Promise<void>;
  protected abstract remove(p: ProviderId): Promise<void>;
  private fromEnv(p: ProviderId) { const v = this.env[PROVIDER_ENV[p]]?.trim(); return v ? v : null; }
  async get(p: ProviderId) { return this.fromEnv(p) ?? (await this.read(p)); }
  async set(p: ProviderId, value: string) { await this.write(p, cleanSecret(value)); }
  async delete(p: ProviderId) { await this.remove(p); }
  async status(): Promise<SecretStatus[]> {
    return Promise.all(PROVIDER_IDS.map(async (provider): Promise<SecretStatus> => {
      if (this.fromEnv(provider)) return { provider, configured: true, source: 'env' };
      return (await this.read(provider)) ? { provider, configured: true, source: 'keychain' } : { provider, configured: false, source: null };
    }));
  }
}

export class MemoryVault extends BaseVault {
  private readonly store = new Map<ProviderId, string>();
  constructor(env: NodeJS.ProcessEnv = {}) { super(env); }
  protected async read(p: ProviderId) { return this.store.get(p) ?? null; }
  protected async write(p: ProviderId, v: string) { this.store.set(p, v); }
  protected async remove(p: ProviderId) { this.store.delete(p); }
}

export class KeyringVault extends BaseVault {
  private readonly service: string;
  private warned = false;
  constructor(opts: { env?: NodeJS.ProcessEnv; service?: string } = {}) { super(opts.env ?? process.env); this.service = opts.service ?? 'Motion Studio'; }
  private async entry(p: ProviderId) {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    return new AsyncEntry(this.service, p, { linux: { store: 'secret-service' } });
  }
  protected async read(p: ProviderId) {
    try { return (await (await this.entry(p)).getPassword()) ?? null; }
    catch (e) { if (!this.warned) { this.warned = true; console.warn(`Keychain not available: ${(e as Error).message}`); } return null; }
  }
  protected async write(p: ProviderId, v: string) {
    try { await (await this.entry(p)).setPassword(v); }
    catch (e) { throw new WorkspaceError(500, t().errors.keychainUnavailable({ detail: (e as Error).message })); }
  }
  protected async remove(p: ProviderId) {
    try { await (await this.entry(p)).deletePassword(); } catch { /* already absent */ }
  }
}
