import { afterEach, beforeEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';
import { resetSessionForTests } from '../src/platform/session.ts';
import { probeCodebases, probeMe, resetProbeMe } from './fixtures/me.ts';

// Under full-suite load (every workspace project in parallel) the default
// 1 s waitFor/findBy timeout is too tight for heavier screens such as the
// format view. Fake-timer tests are unaffected: they advance time explicitly.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => cleanup());

// A test is a signed-in member of one workspace unless it says otherwise (`setProbeMe` in test/fixtures/me.ts, or its own
// fetch stub): the platform probe (`GET /api/auth/me`) answers 200 with `signedInMe()`, or 401 `signed-out` after
// `setProbeMe(null)`. The workspace's codebases (`GET …/codebases`, read by the codebase picker of every form that links a
// folder) are none unless `setProbeCodebases` says otherwise. Other fetches go to whatever the test or the environment
// provides. The wrapper is removed after each test, so wrappers never stack up across the tests of a file; the session is
// asked again in every test.
let restoreFetch: (() => void) | null = null;
beforeEach(() => {
  resetProbeMe();
  resetSessionForTests();
  const real = globalThis.fetch;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const probe = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (/^\/api(?:\/w\/[0-9a-f-]{36})?\/codebases$/.test(url) && (init?.method ?? 'GET') === 'GET') return Promise.resolve(json(200, probeCodebases()));
    if (url !== '/api/auth/me') return real(input, init);
    const me = probeMe();
    return Promise.resolve(me ? json(200, me) : json(401, { code: 'signed-out', error: 'Signed out.' }));
  }) as typeof fetch;
  globalThis.fetch = probe;
  restoreFetch = () => { if (globalThis.fetch === probe) globalThis.fetch = real; };
});
afterEach(() => { restoreFetch?.(); restoreFetch = null; });
