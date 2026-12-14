// @vitest-environment node
/**
 * Server phase 8a, Task 1: the production entry (`server.ts`). `serverConfigFromEnv` reads and checks the whole environment
 * before anything starts: a missing or wrong value stops the container with one line naming the variable (Review Focus 1).
 */
import { describe, expect, it } from 'vitest';
import { serverConfigFromEnv } from '../src/platform/server.ts';

const KEY = 'ab'.repeat(32);
const BASE = {
  DATA_DIR: '/data',
  SECRET_KEY: KEY,
  PLATFORM_ORIGIN: 'https://studio.example.test',
  PREVIEW_ORIGIN: 'https://preview.studio.example.test',
};

describe('serverConfigFromEnv', () => {
  it('refuses a missing DATA_DIR, a missing SECRET_KEY and a short SECRET_KEY, naming the variable', () => {
    expect(() => serverConfigFromEnv({})).toThrow(/DATA_DIR is required/);
    expect(() => serverConfigFromEnv({ DATA_DIR: '/data' })).toThrow(/SECRET_KEY is required/);
    expect(() => serverConfigFromEnv({ ...BASE, SECRET_KEY: 'abcd' })).toThrow(/SECRET_KEY.*32 bytes/);
  });

  it('refuses a PREVIEW_ORIGIN on the host of PLATFORM_ORIGIN, as phase 6 rules', () => {
    expect(() => serverConfigFromEnv({ ...BASE, PREVIEW_ORIGIN: BASE.PLATFORM_ORIGIN }))
      .toThrow(/PREVIEW_ORIGIN must be on another host than the app/);
    expect(() => serverConfigFromEnv({ ...BASE, PREVIEW_ORIGIN: '' })).toThrow(/PREVIEW_ORIGIN is required with PLATFORM_ORIGIN/);
  });

  it('refuses a missing PLATFORM_ORIGIN: cookies are always Secure in production', () => {
    const { PLATFORM_ORIGIN: _, ...env } = BASE;
    expect(() => serverConfigFromEnv(env)).toThrow(/PLATFORM_ORIGIN is required/);
  });

  it('refuses PORT=abc', () => {
    expect(() => serverConfigFromEnv({ ...BASE, PORT: 'abc' })).toThrow(/PORT must be a port number/);
  });

  it('refuses a partial S3 set and a bad PLATFORM_TRUST_PROXY', () => {
    expect(() => serverConfigFromEnv({ ...BASE, S3_ENDPOINT: 'http://127.0.0.1:9100' })).toThrow(/S3 settings are incomplete/);
    expect(() => serverConfigFromEnv({ ...BASE, PLATFORM_TRUST_PROXY: 'true' })).toThrow(/PLATFORM_TRUST_PROXY/);
  });

  it('gives the options of a complete environment, without insecure cookies', () => {
    const opts = serverConfigFromEnv({
      ...BASE,
      PORT: '4400',
      ADMIN_EMAIL: 'admin@example.test',
      PLATFORM_TRUST_PROXY: '172.18.0.0/16',
      PLATFORM_INSECURE_COOKIES: '1', // a development switch: the production entry ignores it
      MS_DEV_UI_ORIGIN: 'http://localhost:5173', // same
      S3_ENDPOINT: 'http://127.0.0.1:9100',
      S3_BUCKET: 'motion-studio',
      S3_ACCESS_KEY: 'access',
      S3_SECRET_KEY: 'secret',
      S3_REGION: 'us-east-1',
    });
    expect(opts).toMatchObject({
      dataDir: '/data',
      secretKey: KEY,
      port: 4400,
      origin: 'https://studio.example.test',
      previewOrigin: 'https://preview.studio.example.test',
      adminEmail: 'admin@example.test',
      trustProxy: '172.18.0.0/16',
      reissueAdminInvite: false,
      requireAdminEmail: true,
      s3: { endpoint: 'http://127.0.0.1:9100', bucket: 'motion-studio', region: 'us-east-1', pathStyle: true },
    });
    expect(opts).not.toHaveProperty('insecureCookies');
    expect(opts).not.toHaveProperty('devUiOrigin');
    expect(opts.webDir).toMatch(/packages[/\\]web[/\\]dist$/);
  });

  it('leaves PORT, trustProxy and storage to their defaults when unset', () => {
    const opts = serverConfigFromEnv(BASE);
    expect(opts).not.toHaveProperty('port');
    expect(opts).not.toHaveProperty('trustProxy');
    expect(opts.s3).toBeNull();
  });
});
