/** The bucket settings (`S3_*`), read once at start-up. */
export interface S3Config {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  pathStyle: boolean;
}

const REQUIRED = [
  ['S3_ENDPOINT', 'endpoint'], ['S3_BUCKET', 'bucket'], ['S3_ACCESS_KEY', 'accessKey'], ['S3_SECRET_KEY', 'secretKey'], ['S3_REGION', 'region'],
] as const;

/**
 * `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` and the optional `S3_PATH_STYLE` (default on; `0` or
 * `false` for virtual-hosted addressing). None set → null (storage off). Some set → throws, naming the missing variables.
 * The values are never echoed.
 */
export function parseS3Env(env: NodeJS.ProcessEnv): S3Config | null {
  const value = (name: string) => (env[name] ?? '').trim();
  const missing = REQUIRED.filter(([name]) => value(name) === '').map(([name]) => name);
  if (missing.length === REQUIRED.length) return null;
  if (missing.length > 0) {
    throw new Error(`S3 settings are incomplete: missing ${missing.join(', ')} (set all of S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY, S3_SECRET_KEY, S3_REGION, or none)`);
  }
  let url: URL | null = null;
  try { url = new URL(value('S3_ENDPOINT')); } catch { /* refused below */ }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) throw new Error('S3_ENDPOINT must be an http(s) URL, e.g. https://fsn1.your-objectstorage.com');
  const raw = value('S3_PATH_STYLE').toLowerCase();
  return {
    endpoint: url.origin + (url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')),
    bucket: value('S3_BUCKET'),
    accessKey: value('S3_ACCESS_KEY'),
    secretKey: value('S3_SECRET_KEY'),
    region: value('S3_REGION'),
    pathStyle: !(raw === '0' || raw === 'false'),
  };
}
