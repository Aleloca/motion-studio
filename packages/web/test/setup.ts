import { afterEach, beforeEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// Under full-suite load (every workspace project in parallel) the default
// 1 s waitFor/findBy timeout is too tight for heavier screens such as the
// format view. Fake-timer tests are unaffected: they advance time explicitly.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => cleanup());

// A test is the single-user core unless it says otherwise: the platform probe (`GET /api/auth/me`) answers like the real
// single-user core, 401 `ui-token` (the probe carries no UI token). Other fetches go to whatever the test or the environment
// provides. The wrapper is removed after each test, so wrappers never stack up across the tests of a file.
let restoreFetch: (() => void) | null = null;
beforeEach(() => {
  const real = globalThis.fetch;
  const probe = ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === '/api/auth/me'
      ? Promise.resolve(new Response(JSON.stringify({ code: 'ui-token', error: 'Open Motion Studio from its link.' }), { status: 401, headers: { 'content-type': 'application/json' } }))
      : real(input, init)) as typeof fetch;
  globalThis.fetch = probe;
  restoreFetch = () => { if (globalThis.fetch === probe) globalThis.fetch = real; };
});
afterEach(() => { restoreFetch?.(); restoreFetch = null; });
