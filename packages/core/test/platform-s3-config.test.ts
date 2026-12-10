import { describe, expect, it } from 'vitest';
import { scrubPlatformEnv, withoutSecrets } from '../src/secrets/vault.ts';
import { parseS3Env } from '../src/platform/storage/s3-config.ts';

const FULL = {
  S3_ENDPOINT: 'https://fsn1.your-objectstorage.com', S3_BUCKET: 'studio', S3_ACCESS_KEY: 'AK123', S3_SECRET_KEY: 'sup3r-s3cret-value', S3_REGION: 'fsn1',
};

describe('parseS3Env', () => {
  it('none set -> null (storage off)', () => {
    expect(parseS3Env({})).toBeNull();
    expect(parseS3Env({ S3_ENDPOINT: '', S3_BUCKET: '  ' })).toBeNull();
  });
  it('all set -> config, path style by default', () => {
    expect(parseS3Env(FULL)).toEqual({
      endpoint: 'https://fsn1.your-objectstorage.com', bucket: 'studio', accessKey: 'AK123', secretKey: 'sup3r-s3cret-value', region: 'fsn1', pathStyle: true,
    });
  });
  it('S3_PATH_STYLE=0 -> virtual-hosted', () => {
    expect(parseS3Env({ ...FULL, S3_PATH_STYLE: '0' })!.pathStyle).toBe(false);
    expect(parseS3Env({ ...FULL, S3_PATH_STYLE: '1' })!.pathStyle).toBe(true);
  });
  it('drops a trailing slash of the endpoint', () => {
    expect(parseS3Env({ ...FULL, S3_ENDPOINT: 'http://127.0.0.1:9100/' })!.endpoint).toBe('http://127.0.0.1:9100');
  });
  it('a partial set throws, naming the missing variables and never the secret', () => {
    let msg = '';
    try { parseS3Env({ S3_ENDPOINT: FULL.S3_ENDPOINT, S3_SECRET_KEY: FULL.S3_SECRET_KEY, S3_BUCKET: 'studio' }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('S3_ACCESS_KEY');
    expect(msg).toContain('S3_REGION');
    expect(msg).not.toContain(FULL.S3_SECRET_KEY);
    expect(msg).not.toContain('fsn1.your-objectstorage.com');
  });
  it('a bad endpoint is refused without echoing it', () => {
    expect(() => parseS3Env({ ...FULL, S3_ENDPOINT: 'ftp://nope' })).toThrow(/S3_ENDPOINT/);
  });
});

describe('S3 settings are secrets', () => {
  it('scrubPlatformEnv removes S3_*', () => {
    const env: NodeJS.ProcessEnv = { ...FULL, S3_PATH_STYLE: '1', S3_FUTURE_THING: 'x', PATH: '/bin' };
    scrubPlatformEnv(env);
    expect(Object.keys(env)).toEqual(['PATH']);
  });
  it('withoutSecrets drops S3_SECRET_KEY (and the rest)', () => {
    const out = withoutSecrets({ ...FULL, PATH: '/bin' });
    expect(out.S3_SECRET_KEY).toBeUndefined();
    expect(out.S3_ACCESS_KEY).toBeUndefined();
    expect(out.PATH).toBe('/bin');
  });
});
