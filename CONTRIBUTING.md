# Contributing to Motion Studio

🇮🇹 The user guide is also available in [Italian](README.it.md). Contributions are written in English (code comments, commits, documentation).

Thanks for your interest! This guide explains how to set up the environment and what we expect from a change.

## Setup
You need Node.js 22+ (CI uses 24), pnpm, Git and FFmpeg (some tests use it). You do not need Claude Code to run the tests.

```bash
pnpm install
pnpm test        # all tests
pnpm typecheck
pnpm check:i18n  # Italian text left outside the language catalogs
pnpm dev         # core (port 4317) + web (Vite, 5173)
```

A single file: `npx vitest run packages/core/test/export.test.ts`. Tests that use ffmpeg have `{ timeout: 20_000 }`.

## Running the platform server locally
The multi-user platform (server phase 1) has its own entry point, `packages/core/src/platform/main.ts`. Locally:

```bash
DATA_DIR=/tmp/ms-platform SECRET_KEY=$(openssl rand -hex 32) ADMIN_EMAIL=admin@example.test \
  PLATFORM_INSECURE_COOKIES=1 pnpm platform:dev
```

The first start prints `First admin invite: <origin>/invite/<token>`: open it to create the first server admin. The link is printed once the server listens; while that invite is pending (7 days) later starts do not mint another. Lost it? Restart once with `ADMIN_INVITE_REISSUE=1`: while the server has no admin, the pending admin invite for `ADMIN_EMAIL` is revoked and a new link printed. Keep the same `SECRET_KEY` between starts (it encrypts the TOTP secrets). The web build (`pnpm --filter @motion-studio/web build`) is served from `packages/web/dist` when present, with the UI's paths (`/`, `/w/…`, `/invite/…`, `/account`, `/admin`) answered by `index.html`.

| Variable | Meaning |
| --- | --- |
| `DATA_DIR` | Required. The platform database (`platform.sqlite`), the workspaces and the server's Chrome for Testing. |
| `SECRET_KEY` | Required. 32 bytes as 64 hex characters or base64 (`openssl rand -hex 32`). The server refuses any other length. |
| `PORT` | Default `4400` (the server listens on `0.0.0.0`). |
| `PLATFORM_ORIGIN` | The public origin the browser uses, e.g. `https://studio.example.com`. Required, and `https:`, unless `PLATFORM_INSECURE_COOKIES=1`: state-changing requests with another `Origin` are refused, and without it the check falls back to the `Host` header, which a reverse proxy rewrites. |
| `ADMIN_EMAIL` | While the server has no admin, an admin invite for this address is created and its link printed. A malformed address stops the start. |
| `ADMIN_INVITE_REISSUE` | `1`: while no admin exists, revoke the pending admin invite for `ADMIN_EMAIL` and print a new link (recovery for a lost one). Off by default. |
| `PLATFORM_INSECURE_COOKIES` | `1`: the session cookie without `Secure`, for plain-HTTP development only. Never in production. |
| `PLATFORM_TRUST_PROXY` | Off by default (`X-Forwarded-For` ignored). Behind a reverse proxy: a comma-separated list of the proxies' addresses or CIDRs (`127.0.0.1`, `10.0.0.0/8`, or `loopback`), so rate limits, sessions and the audit log see the client's address. Hop counts and `true` are refused. |

To work on the web UI against the platform, start the platform as above and run the dev server with `MS_API_TARGET` pointing at it (the proxy covers `/api` and its websockets):

```bash
MS_API_TARGET=http://127.0.0.1:4400 pnpm --filter @motion-studio/web dev
```

Open `http://localhost:5173/invite/<token>` for the first admin invite (the page decides between the platform and the single-user core by asking `/api/auth/me`). Without `MS_API_TARGET` the proxy stays on the single-user core (port 4317).

The server's language is one setting for the whole server (saved in the platform database): a server admin changes it in Settings, and it survives restarts.

In production run the entry point with node's `--disable-warning=ExperimentalWarning` (the platform database uses `node:sqlite`), as `pnpm platform:dev` does.

**Deployment note.** If a reverse proxy runs on the same host, block `/w/*` at the proxy. That path is the agents' bridge back to their workspace core and is accepted only from loopback: requests the proxy forwards come from loopback too, so they would otherwise look local.

After accepting the first invite, the server admin lands on `/admin` (the administration, outside any workspace; `/admin#/audit` is the server audit log) and creates the first workspace there. The settings that loosen an agent's containment (sandbox mode, Bash auto-approval in the sandbox, extra allowed domains) are a server admin's alone; a workspace admin changes the rest. The server reads `SECRET_KEY`, `DATA_DIR`, `ADMIN_*` and `PLATFORM_*` once at start and removes them from its environment, so no agent or tool it starts inherits them.

**Known limits of phase 1.**

- **Agents are not isolated yet.** An agent runs as the server's own user: it can read other workspaces and the platform's data (`DATA_DIR`, the database included). Only invite members you trust with the whole server until the isolation of phase 4.
- **No live previews from a remote browser.** The composition server listens on `127.0.0.1`, so the live preview works only in a browser on the server itself until the deploy phase.
- **No exports or downloads.** The export routes are blocked (they write to a folder of the server) until downloads and S3 arrive in phase 3.
- **No provider keys.** Paid providers (OpenAI, ElevenLabs, Pexels, Unsplash) have no keys: per-workspace keys arrive in phase 2.

**Requirements and known limits of phase 2 (codebases).**

- **git ≥ 2.37 for git codebases.** The server pins git to the address it checked (`http.curloptResolve`, git 2.37 and later) and refuses to clone with an older git. Ubuntu 22.04 ships git 2.34: install a newer git, or use zip uploads.
- **No proxy for git.** git gets an allow-listed environment without any proxy variable (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, in any case), so a server that reaches the internet only through an egress proxy can't clone git codebases. Zip uploads still work.

## Monorepo map
- `packages/shared` — shared types and zod schemas (manifest, events, settings, format catalog) and the language catalogs (`src/i18n`).
- `packages/core` — the Fastify server and all the logic: projects and creatives, agent (runner, launcher, policy, sandbox), approvals, MCP bridge, providers, export.
- `packages/web` — the interface (React + Vite).
- `packages/mcp-studio` — the `studio` MCP server (stdio) the agent uses to talk to the core.
- `apps/cli` — the `@motion-studio/cli` npm package (tsup bundle that includes the web app).
- `apps/desktop` — the Electron app, which runs the core in the same process.

Other guides: [output contract](docs/output-contract.md), [providers](docs/providers.md), [agent backends](docs/agent-backends.md); the design is in `docs/superpowers/specs/`.

## How we work
- **TDD**: write the failing test first, then the code that makes it pass. A bug fix starts from a test that reproduces the bug. Run the focused test while you develop and the whole suite (`pnpm test && pnpm typecheck`) before opening the pull request.
- **Never the real `claude` in tests**: use the fake agent `packages/core/test/fixtures/fake-claude.mjs` (scenario with `FAKE_CLAUDE_SCENARIO`, command with `MOTION_STUDIO_CLAUDE_COMMAND`). Do not touch the real keychain: use `MemoryVault`. No real network calls: test providers with an injected `fetch`.
- **No secrets in tests** or commits: use fake keys, never real ones.
- **Conventions**:
  - Interface and agent texts are in English and Italian, and always go through the catalogs (see Languages below): never write user-visible text directly in the code.
  - The agent's instructions are in English, with an explicit request to reply in the language chosen in Settings.
  - In the interface use only CSS tokens (no hard-coded colors).
  - JSON files have `schemaVersion: 1` and a corrupt JSON is never rewritten.
  - The server accepts only loopback Host and Origin.
  - Code comments are in English.
- **Commits**: messages in English in the Conventional Commits style (`feat(core): …`, `fix(web): …`, `docs: …`, `build(desktop): …`, `ci: …`), one coherent change per commit. Do not commit `dist/`, `release/`, `resources/` or `.tgz` files.
- **Security**: a change to the sandbox, policy, bridge or providers comes with a test and, if it changes what is allowed, with an update to the Security section of the README (and of `README.it.md`).

## Languages
Texts live in two catalogs in `packages/shared/src/i18n/`: `en.ts` is the source of truth (it defines the keys and the placeholder shapes) and `it.ts` is typed as `Messages`, so the type checker rejects a missing key or a function with different parameters. In the code use `t()` (core) or the web hook; never a literal.

Copy style (English): short, direct sentences, active voice, names the user recognizes. Errors say what happened and how to fix it, without apologies.

`pnpm check:i18n` (also run by CI after the type check) scans string literals, template literals and JSX text in `packages/*/src` and `apps/*/src` — excluding the catalogs and the tests — and fails on Italian accented letters or frequent Italian words. For a real exception add `// i18n-ignore <reason>` on the same line (or `{/* i18n-ignore <reason> */}` in JSX).

Texts already saved in a user's project (validation problems in `versions.json`, conversation messages, guidelines) are never translated: only new texts use the current language. Do not base logic on the text of a label: use structured fields.

### Adding a language
1. Copy `packages/shared/src/i18n/en.ts` to `packages/shared/src/i18n/<code>.ts` (for example `fr.ts`) type it as `Messages` (`export const fr: Messages = …`, as `it.ts` does) and translate every value. Keep the keys and the placeholders (`p.name`) exactly as they are.
2. In `packages/shared/src/i18n/index.ts`: add the code to `LOCALES` (the `Locale` type, `isLocale`, the `language` setting enum, the server-side validation and the system-language resolution all derive from it), register the catalog in `CATALOGS` and add the language's English name to `LANGUAGE_NAMES` (it is the language the agent is asked to reply in, e.g. `French`). The type checker flags a missing entry in either table.
3. Add the language's own name (for example `Français`) to `web.settings.languageNames` in `en.ts`, then in every other catalog (the type checker lists the ones you miss). The selector in **Settings → Language** is built from `LOCALES`, so it lists the new language by itself.
4. Run `pnpm typecheck`: it lists every key that is missing from the new catalog. Then run `pnpm test` and `pnpm check:i18n`.

## Releases
See the *Release* section of the README (`vX.Y.Z` tag, workflow secrets).

Building the npm package requires Node ≥ 22.18 (prepack in TypeScript).
