# Server Release 0.2.0 (phase 8b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the server line as 0.2.0 (desktop app, plugin, CLI stub) with a README and a user guide that are true for the
server, illustrated by screenshots regenerated from a local demo platform server.

**Architecture:** The guide's screenshot script (`site/scripts/guide-shots.mjs`) is moved from the retired single-user core
onto the platform server: a demo entry starts `startPlatformServer` on a throwaway data dir with the demo agent as the
Claude command, seeds the first admin (password + TOTP), a workspace and the three demo projects through the real API,
then drives headless Chrome. The guide and README are rewritten on top. Versions move to 0.2.0; the release workflow
gains a check that no `latest*.yml` ships.

**Tech Stack:** Node 24, tsx, node:test (site), vitest (core, apps), headless Chrome via `site/scripts/chrome.mjs`,
electron-builder, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-16-server-release-0-2-design.md`

## Global Constraints

- Version **0.2.0** in the root `package.json`, `apps/desktop/package.json`, `apps/cli/package.json` and
  `plugin/.claude-plugin/plugin.json`; no other package changes version.
- Desktop updates stay on `channel: server` (`server-mac.yml`, `server.yml`); a 0.2.0 release never carries `latest*.yml`.
- Screenshots: only the demo brands KOVA, TIDEFALL, Fernwise and demo people (`@example.test` addresses); never a real
  name, e-mail, workspace, Claude account, server address or token. No provider keys, in-memory vault, throwaway Chrome
  profile; the script never deletes anything (demo folder must be empty or absent at start, as today).
- Guide: English, the app's real English labels, never contradicts `docs/self-hosting.md` or the running UI. Nothing about
  the old local app remains (configuration folder, `--print-url`, system Trash, "Choose a workspace folder").
- README in English and Italian, same structure; the `#server` anchor stays (the CLI stub links it).
- Nothing public is pushed, tagged or published by an implementer: commits only, on the feature branch.
- Italian/English UI strings go through the existing i18n (only if a small fix touches the UI).

## Review Focus

1. A 0.1.x app checking GitHub after 0.2.0 is public → finds no `latest*.yml` and stays put (Task 1 adds the release check).
2. A reader following the guide's install chapter with only `docs/self-hosting.md`'s files → every command and variable
   name in the guide exists in `deploy/` and the doc (Task 4 cross-check step).
3. A screenshot leaking non-demo data (the Mac's user path, a real e-mail, `thecove`) → Task 3 adds a scan of the
   generated images' alt texts and the demo seed for forbidden strings, and a manual look at every image.
4. The guide's links to sections and images after the rewrite → `site/test/guide.test.mjs` and `site/scripts/check.mjs`
   (Task 4 runs both).
5. The README's links (guide URL, `docs/self-hosting.md`, `#server`, the plugin commands) → Task 5 adds a link check.

---

### Task 1: Versions 0.2.0, the release check for `latest*.yml`

**Files:**
- Modify: `package.json`, `apps/desktop/package.json`, `apps/cli/package.json`, `plugin/.claude-plugin/plugin.json`
- Modify: `.github/workflows/release.yml` (new step in `desktop` after "Package and publish draft release"; the version
  check in the `npm` job also reads `plugin/.claude-plugin/plugin.json`)
- Create: `scripts/check-release-assets.mjs`
- Test: `scripts/check-release-assets.test.mjs` (node:test, next to the script; run by the root vitest only if its config
  already picks up `scripts/**`, else it is run by `node --test` in the release workflow step before packaging)

**Interfaces:**
- Produces: `node scripts/check-release-assets.mjs <distDir>` exits 1 naming the file when `<distDir>` contains any
  `latest*.yml`, exits 1 when it has no `server*.yml`, else 0.

- [ ] **Step 1: Failing tests** — `refuses a latest-mac.yml`, `refuses a dist with no server yml`,
  `accepts server-mac.yml alone`, each on a temp dir; assert exit code and that stderr names the file.
- [ ] **Step 2: Run** `node --test scripts/check-release-assets.test.mjs` → FAIL (script missing).
- [ ] **Step 3: Implement** the script; wire it into `release.yml` (`node scripts/check-release-assets.mjs apps/desktop/dist`,
  `shell: bash`, every OS). Bump the four versions to `0.2.0`. Make the tag check of the `desktop` and `npm` jobs include
  `plugin/.claude-plugin/plugin.json` (read with `require`, field `version`).
- [ ] **Step 4: Run** the new test → PASS; `pnpm --filter @motion-studio/cli test` → PASS (the stub test must not pin 0.1.5).
- [ ] **Step 5: Commit** `chore(release): versions 0.2.0, and the release refuses latest*.yml`.

### Task 2: Demo platform server for the guide

**Files:**
- Rewrite: `site/scripts/guide/demo-server.ts` (starts `startPlatformServer`, not the retired `startServer`)
- Rewrite: `site/scripts/guide/demo.mjs` (`startDemo({ root })` → seeded platform)
- Modify: `site/scripts/guide/demo-agent.mjs` (only what the platform runner needs)
- Test: `site/test/guide-demo.test.mjs` (node:test, skipped unless `GUIDE_DEMO_TEST=1`, like other Chrome-dependent
  site tests)

**Interfaces:**
- Consumes: `startPlatformServer(opts)` from `packages/core/src/platform/main.ts` (dataDir, secretKey, insecure cookies,
  Claude command); the first-admin invite flow (`ADMIN_EMAIL`, invite link logged once); `POST /api/admin/claude-accounts`.
- Produces: `startDemo({ root }) → Promise<{ url: string; admin: { email: string; password: string; totp(): string };
  workspace: { id: string; slug: string }; api(method, path, body?): Promise<any>; stop(): Promise<void> }>` — `api`
  carries the admin's session cookie; `totp()` returns the current code for the seeded secret. The demo people are
  `ada@example.test` (server admin, "Ada Park"), `leo@example.test` (workspace member, "Leo Marin").
  Workspace name **"Studio North"**. Claude account label **"Demo account"**.

- [ ] **Step 1: Failing test** `starts a seeded demo`: with `GUIDE_DEMO_TEST=1`, `startDemo` on a fresh temp root;
  assert `GET /api/auth/me` through `api` is the admin with TOTP on, the workspace exists, one Claude account exists,
  and `stop()` ends the process. Second test `refuses a non-empty root` keeps today's rule.
- [ ] **Step 2: Run** `GUIDE_DEMO_TEST=1 node --test site/test/guide-demo.test.mjs` → FAIL.
- [ ] **Step 3: Implement.** Data dir under `root`; a random `SECRET_KEY` per run; insecure cookies on (local HTTP);
  the demo agent as the Claude command; no `S3_*`; HOME and config dirs inside `root`. Seed through the HTTP API as the
  UI does: accept the invite, set a password, enrol TOTP with a secret the script reads from the enrol response and keeps,
  create the workspace, invite and accept Leo, add the Claude account. If the account route validates the token against
  Anthropic, add a test seam to the platform options (named `claudeTokenCheck`, default unchanged) rather than calling
  out; the demo passes an always-ok check. If the platform sandbox blocks the demo agent (a node script), run the demo with
  the agent isolation the platform already offers for development, and say which in the report.
- [ ] **Step 4: Run** the test → PASS; `cd packages/core && npx vitest run test/platform-main.test.ts` → PASS if a seam
  was added.
- [ ] **Step 5: Commit** `feat(site): the guide's demo runs on the platform server`.

### Task 3: Screenshot list for the server

**Files:**
- Modify: `site/scripts/guide/shots.mjs`, `site/scripts/guide/browser.mjs`, `site/scripts/guide-shots.mjs`
- Output: `site/src/assets/guide/*.webp` (regenerated; files no longer used are removed in Task 4 together with the text)
- Test: `site/test/guide-shots-data.test.mjs`

**Interfaces:**
- Consumes: `startDemo` (Task 2).
- Produces: the shot names Task 4 uses. Keep every existing name whose screen still exists. New names, fixed:
  `sign-in`, `totp-enrol`, `workspaces`, `admin-users`, `admin-workspaces`, `admin-claude`, `admin-server`,
  `admin-trash`, `admin-audit`, `workspace-members`, `project-archive`, `review-link`, `client-review`.
  Shots of the old local app (`welcome-check`, `settings-system` if it is gone, `delete-confirm` to the system Trash…)
  are dropped; list what was dropped in the report.

- [ ] **Step 1: Failing test** `the demo seed names only demo data`: imports the seed constants (export them from
  `demo.mjs`) and the shot list; asserts no string contains `thecove`, `farmakom`, `/Users/`, `aleloca` (case-insensitive)
  and every e-mail ends with `@example.test`.
- [ ] **Step 2: Run** `node --test site/test/guide-shots-data.test.mjs` → FAIL.
- [ ] **Step 3: Implement.** Log in once in Chrome with the admin (password + `totp()`), then every UI URL is the
  server's (`/w/<workspace>/…`, `/admin#/…`, `/r/<token>`). For `client-review` open the review link in a second,
  signed-out page. Build with `pnpm build` first, as today.
- [ ] **Step 4: Run** `pnpm build && GUIDE_DEMO=/private/tmp/ms-guide-demo-$(date +%s) node site/scripts/guide-shots.mjs`
  → every shot written; the data test → PASS. Open every new image and check it by eye (no real data, nothing cut off,
  no error toast); note any defect in the report.
- [ ] **Step 5: Commit** `feat(site): guide screenshots from the demo server`.

### Task 4: The guide rewritten for the server

**Files:**
- Modify: `site/src/guide.html`
- Delete: `site/src/assets/guide/<name>.webp` that the new guide no longer uses
- Modify (only if wrong): `docs/self-hosting.md`, `docs/self-hosting.it.md`
- Test: `site/test/guide.test.mjs` (existing), `site/scripts/check.mjs` (existing)

**Interfaces:**
- Consumes: the shot names of Task 3.

- [ ] **Step 1:** Add to `site/test/guide.test.mjs`: `the guide says nothing about the local app` (no `--print-url`,
  `configuration folder`, `Choose a workspace`, `system Trash`), `the install chapter comes first` (first `h2` id is
  `install`), `every guide image in assets/guide is used and every used one exists`.
- [ ] **Step 2: Run** `node --test site/test/guide.test.mjs` → FAIL.
- [ ] **Step 3: Write the guide.** Order: **Install** (host with Docker and AppArmor 4 on Ubuntu 24.04+, two hostnames,
  HTTPS via existing proxy or the standalone compose, the bucket optional but recommended, `.env` values, first start,
  first admin invite from the log, password and two-step verification, first workspace, the Claude account; each step
  links its section in `docs/self-hosting.md`); **Daily use** (sign in, workspaces, projects with archive and delete,
  brand, assets, creatives, chat, approvals, versions, editor, comments, export, client review links, desktop app with
  the server address at first start, the plugin with `/plugin marketplace add Aleloca/motion-studio` and
  `/plugin install motion-studio`); **Administration** (users, workspaces and roles, Claude accounts, server, Cestino with
  30 days, audit log). Keep the site's existing markup patterns (`figure.shot`, `lede`). Cross-check every command,
  variable and file name against `deploy/` and `docs/self-hosting.md`; fix the doc (EN and IT) where it is the one that is
  wrong, and list those fixes in the report.
- [ ] **Step 4: Run** `node --test site/test/guide.test.mjs` and `node site/scripts/check.mjs` → PASS.
- [ ] **Step 5: Commit** `docs(site): the user guide for the server`.

### Task 5: README (EN and IT)

**Files:**
- Modify: `README.md`, `README.it.md`
- Test: `site/test/readme.test.mjs` (node:test, with the other site tests)

- [ ] **Step 1: Failing test** `README links resolve`: every relative link in both READMEs points to an existing file
  (anchors in the same file exist); both contain the heading that yields `#server`; both contain
  `/plugin marketplace add Aleloca/motion-studio`; neither contains `phase 8` / `fase 8`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Rewrite.** Keep logo, tagline, badges and the film. Then: what it does; **Start** in three steps (install
  the server → link the guide's install chapter and `docs/self-hosting.md`; create the admin; add a Claude account);
  **Server** (what runs where, link to self-hosting); **Desktop app** (0.2.0 installers, server address at first start,
  Windows SmartScreen note, 0.1.x stays on the old local app); **Plugin for Claude Code**; **Language**; developer links.
  Move the long "How it works" detail to the guide or drop what the guide already covers; the README stays under about
  150 lines. Remove the server requirements that only apply to running from source (they live in CONTRIBUTING.md).
- [ ] **Step 4: Run** the test → PASS.
- [ ] **Step 5: Commit** `docs: README for the server release`.

### Task 6 (controller, not a subagent): live checks and release

- [ ] Full suites: `cd packages/core && npx vitest run`, `pnpm --filter @motion-studio/web test` with the known flakes
  noted, `node --test site/test/*.mjs`.
- [ ] Final whole-branch review and its fix wave; merge to `main` and push after the user's yes.
- [ ] Plugin: clean Claude Code config dir, `/plugin marketplace add Aleloca/motion-studio`, `/plugin install
  motion-studio`, sign in to motionstudio.thecove.it, clone one project.
- [ ] Desktop: local unsigned 0.2.0 build, point it at motionstudio.thecove.it, sign in, open a project.
- [ ] Ask the user for the yes to push `v0.2.0`; watch the release run; inspect the draft's assets (no `latest*.yml`).
- [ ] After the tag: remove the `npm` job from `release.yml` (commit on main, pushed with the user's yes).
- [ ] Ask the user for the second yes to make the draft release public.
