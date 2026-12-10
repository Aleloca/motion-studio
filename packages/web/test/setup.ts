import { afterEach, beforeEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// Under full-suite load (every workspace project in parallel) the default
// 1 s waitFor/findBy timeout is too tight for heavier screens such as the
// format view. Fake-timer tests are unaffected: they advance time explicitly.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => cleanup());

// A test is the single-user core unless it says otherwise: the platform probe (`GET /api/auth/me`) answers 404, as the core does.
// (Other fetches go to whatever the test or the environment provides.)
beforeEach(() => {
  const real = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === '/api/auth/me' ? Promise.resolve(new Response('{}', { status: 404 })) : real(input, init)) as typeof fetch;
});
