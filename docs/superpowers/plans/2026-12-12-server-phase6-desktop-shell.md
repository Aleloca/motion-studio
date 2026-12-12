---
stubwise:
  project: motionstudio
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 6 — Desktop Shell, CLI Retirement, Single-User Mode Removed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the desktop app becomes a shell around a Motion Studio server. It asks for the server's address, shows the server's UI, saves exports into a folder the person picks, and imports a project folder from the computer. The npm CLI is retired. The single-user core is removed from the code: core, web UI, shared, tests and packaging.

**Architecture:**
- **Three platform gaps are closed first.** The shell and the browser need them once the single-user core is gone.
  1. **Live preview.** One composition server for the whole platform, reached through a preview subdomain (`PREVIEW_ORIGIN`). The platform forwards requests whose `Host` is the preview host to it.
  2. **Deleting creatives.** A server trash folder per workspace, purged after 30 days.
  3. **Export downloads.** An export writes into a staging folder the server owns, and the files are downloaded from there, one by one or as a zip.
- **The desktop app** loads `https://<server>` in its hardened window. It keeps menus, zoom, title bar, notifications, the drafts prompt and the updater. It gains two features: «Salva in una cartella…» for downloads and «Importa una cartella» for projects. It drops the in-process core, the Electron renders, the keychain and Whisper.
- **The CLI** is reduced to a stub. Its next version (published in phase 8) prints that Motion Studio now runs on a server and exits.
- **The single-user code** is then deleted, from the core outward:
  - `startServer` and its options, the UI token, the boot lock and running-instance;
  - setup and installers for the person's computer, the login-shell PATH, «Mostra nel Finder»;
  - the keychain vault, the bundled Whisper, the Electron render engine, the `off` sandbox setting;
  - the web UI's single mode, pairing, welcome and setup screens, the token plumbing, and their i18n keys.

**Tech Stack:** TypeScript, Node ≥ 22.13, Fastify 5, React 19, Electron 44, Vitest/jsdom. No new dependency. `@napi-rs/keyring` and `open` are removed.

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md`. This plan covers phase 6 of §21 and the removals of §20:
- §15, the desktop app as a shell:
  - first run asks for the server's address, then shows the server's UI, sign-in included;
  - it keeps menus and shortcuts, automatic updates, downloads of exports into a chosen folder, and choosing local files and folders to upload (a project import);
  - it no longer contains the core, the Electron render, Whisper or the keychain;
- §15, the CLI retired;
- §20, «Sparisce»: `ui-token` and the loopback check, `boot-lock`/`running-instance`, the keychain, guided installation of ffmpeg/Chrome/Whisper on the person's computer, the Electron render, Whisper in the app, the shell PATH, «Mostra nel Finder»;
- §2.17: a separate update channel from 0.1.x. The release itself is phase 8;
- §9: export download for members.

Phases 1–5 and decisions 1992–2157 describe what exists.

**User decisions (2026-12-12, chat):**
- the single-user mode is removed inside this phase, not in a later one;
- the live preview is served from a subdomain of the server (`PREVIEW_ORIGIN`). A second port and postponing to phase 8 were rejected.

## Execution model
- Worktree and branch `feat/server-desktop-shell` from `main` (aa7f6262). Tasks in order; the orchestrator merges only when the user asks.
- Stubwise: same ticket MOST-1. When execution starts, attach a pointer to this plan with `set_plan`.
- **Order matters.** The shell (Tasks 5–6) and the CLI stub (Task 7) stop using `startServer` before Tasks 8–9 delete it.
- No external account is needed. The manual check of Task 12 needs a person: two machines, or one machine with `preview.localhost`.

## Global Constraints
- Node ≥ 22.13, pnpm, TypeScript strict, Fastify 5, React 19, Electron 44, Vitest. **No new dependency.**
- Every user-facing string goes through i18n in `en` and `it` (core: `packages/core/src/i18n/*.ts` through `t()`; web and desktop: `packages/shared/src/i18n/{en,it}.ts`). Plain Italian, no jargon. `pnpm check:i18n` stays green: removed keys are removed from both languages.
- **`PREVIEW_ORIGIN`**, read once at start and removed from the environment like `PLATFORM_*`:
  - **Form:** an origin only (`https://preview.studio.example.com`). It must differ from `PLATFORM_ORIGIN` in host, not only in port or scheme.
  - **When it is required:** whenever `PLATFORM_ORIGIN` is set.
  - **Scheme:** `https:` when cookies are Secure, as for `PLATFORM_ORIGIN`.
  - **Default:** only with `PLATFORM_INSECURE_COOKIES=1` and no value, it defaults to `http://preview.localhost:<listen port>`. Chrome and Firefox resolve `*.localhost` to loopback.
  - **Start errors:** an invalid value, a missing value where required, or the same host as `PLATFORM_ORIGIN` stops the start. The message names the variable and the expected form, never a secret.
- **Preview forwarding:**
  - A request whose `Host` equals the preview host goes to the platform's one composition server, and nowhere else: no API, no static file, no cookie.
  - The forwarder drops `cookie`, `authorization` and `x-forwarded-*` before forwarding. It keeps `host`, `range`, `sec-fetch-dest` and `origin`.
  - The composition server keeps its own checks (token, method, path, confined reads, CSP).
  - A request to the app's host never reaches the composition server.
- **Trash:**
  - A deleted folder moves to `<dataDir>/trash/<workspaceId>/<YYYY-MM-DD>-<8 hex>/<basename>` with `rename`. On `EXDEV` it falls back to a recursive copy then removal.
  - It is purged when older than **30 days** (daily sweep, plus once at start).
  - It is not mirrored to the bucket; a creative's history stays in its project's git.
- **Downloads:**
  - An export writes into `<dataDir>/downloads/<workspaceId>/<downloadId>/`, where `downloadId` = 16 random hex characters. A download expires **24 h** after it is written (hourly sweep, plus once at start). It is never mirrored.
  - **Zip:** stored, with no compression (videos and images are already compressed), built on the fly with `zlib.crc32`. A download whose total exceeds **4 GiB − 1** or has more than **65 535** files has no zip: no ZIP64. The UI then offers the files one by one.
  - **Headers on every download answer:** `Content-Disposition: attachment; filename*=UTF-8''<name>`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, `Cache-Control: private, no-store`. Range requests answer 206.
- **Desktop shell:**
  - **The server address** is stored in `<userData>/shell.json` as `{ "server": "<origin>" }`. It is `https:` except for `http://127.0.0.1`, `http://localhost` and `http://*.localhost`, with any port. It is the origin only: a path, query or credentials are refused.
  - **Pages:** the window loads only the server's origin; any other navigation goes to the system browser or is blocked, as today with the core's origin. The preview frames may load only `PREVIEW_ORIGIN`, read from `GET <server>/api/server-info`.
  - **IPC:** only the server's main frame, or the shell's own address page, may call the IPC handlers. Each handler checks its sender.
- **Update channel:** electron-builder `channel: server` (the update files are `server-mac.yml` and `server.yml`); `electron-updater` gets `channel = 'server'` and `allowDowngrade = false`. A 0.1.x app reads `latest*.yml` and never sees a server release. Versions are not bumped in this phase (phase 8).
- **Audit:** `export.created` (details: creative, files, bytes; written when an export job finishes) and `export.downloaded` (details: download id, file name or `zip`; written once per answered GET with status 200 or 206 at offset 0).
- Run `pnpm typecheck` and `pnpm test` (root) green at the end of every task. Known load flakes (setup-nontech until Task 8 deletes it, render-process.chrome, export-jobs and those in the phase 4 notes) pass alone.

## Review Focus
1. **A composition tries to reach the app.** A layer fetches `https://<app>/api/...` or reads `document.cookie`. CSP `connect-src 'none'` and the separate host keep the session cookie out, and the preview host never answers an API path. Tests in Task 1.
2. **A large export:**
   - a 3-language group export of 6 formats totals more than 4 GiB: the dialog offers the files one by one, never a broken zip;
   - a person closes the dialog during the render: the job finishes and the activity center's toast offers «Scarica».

   Tests in Tasks 3 and 4.
3. **The server address is mistyped.** It has a path, it is `http://` to a remote host, or the server is down at start. The shell shows its address page with a plain message and never a blank window or a crash. Tests in Task 5.
4. **A saved download meets a file of the same name in the chosen folder.** The shell writes `name (2).mp4` and never overwrites. Test in Task 6.
5. **A long-lived page outlives its download.** After 24 h the link answers 404 `download-expired`; the dialog says «Il download è scaduto: esporta di nuovo». Tests in Tasks 3 and 4.

---

### Task 1: Live preview on the platform through `PREVIEW_ORIGIN`

**Files:**
- Create:
  - `packages/core/src/platform/preview-forward.ts`
  - `packages/core/test/platform-preview.test.ts`
- Modify:
  - `packages/core/src/compositions/composition-server.ts`: option `publicOrigin`
  - `packages/core/src/creatives/previews.ts`: injected server
  - `packages/core/src/server/app.ts`: `ServerDeps.compositionServer`
  - `packages/core/src/platform/main.ts`: env, one composition server, `uiOrigins`
  - `packages/core/src/platform/app.ts`: forwarding, `GET /api/server-info`
  - `packages/core/src/platform/workspace-host.ts`: passes both deps
  - `packages/core/src/platform/dev.ts`

**Interfaces:**
- **`CompositionServerOptions.publicOrigin?: string`.** When set:
  - `server.origin` is that origin, so iframe URLs and `frame-src` use it;
  - the `Host` check accepts both `127.0.0.1:<port>` (renders, rasterize) and the public origin's host;
  - the `Sec-Fetch-Dest: iframe` rule for layers is unchanged.
- **`ServerDeps.compositionServer?: () => Promise<CompositionServer>`.** `Previews` uses it when given and never closes it (the platform owns it). Otherwise it starts its own, as today.
- **`ServerDeps.uiOrigins`** is now passed by `WorkspaceHost` from `baseDeps.uiOrigins: () => readonly string[]`. The list holds:
  - `PLATFORM_ORIGIN`, or with insecure cookies the listen origin `http://127.0.0.1:<port>` and `http://localhost:<port>`;
  - plus `MS_DEV_UI_ORIGIN` when set: dev only, default unset, read once. `CONTRIBUTING.md` tells to set it to `http://localhost:5173` with the Vite proxy.
- **`registerPreviewForward(app, { previewHost: string, server: () => Promise<CompositionServer> })`** in `platform/preview-forward.ts`.
  - It runs as the first `onRequest` hook of the root app. For `req.headers.host === previewHost` it hijacks the reply and pipes the request to `127.0.0.1:<port>` with `node:http` (method, path, filtered headers), then pipes the answer back.
  - Every other host passes on.
  - A composition server that is down answers 502 with no body.
- **`GET /api/server-info`** is public, not rate-limited, and answers `{ version: string; previewOrigin: string }`. `version` is the root `package.json` version, read once (Task 7 adds that field; until then `'0.0.0'`).

- [ ] **Step 1: Failing tests** in `platform-preview.test.ts`. Boot the platform with a stub runner as in `platform-route-policy.test.ts`, `PREVIEW_ORIGIN=http://preview.localhost:<port>`, and a real project with a rendered composition fixture.
  - `preview-session on the platform answers an iframe url on the preview origin`, with `parentOrigin` = the platform origin; it was 403 `preview-origin` before.
  - `a request with the preview Host and the session token is served by the composition server`.
  - `the preview host never answers an API path`: `GET /api/auth/me` with the preview Host is 404 from the composition server.
  - `cookie and authorization are not forwarded`: assert with the server's `onResponse` hook, or a recording stub server.
  - `the app host does not serve a composition token path` (404).
  - `PREVIEW_ORIGIN equal in host to PLATFORM_ORIGIN, missing with PLATFORM_ORIGIN set, or not an origin stops the start` (three cases on the env parser).
  - `GET /api/server-info answers previewOrigin without a session`.
  - `two workspaces share one composition server` (the same `origin`).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** The env parser lives next to `checkOrigin` in `platform/main.ts`. `PREVIEW_ORIGIN` joins the variables removed from `process.env`. The platform closes the composition server on shutdown.
- [ ] **Step 4:** Run the tests, then `pnpm test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): live preview through PREVIEW_ORIGIN — one composition server, forwarded by host"`

---

### Task 2: Server trash

**Files:**
- Create: `packages/core/src/platform/server-trash.ts`, `packages/core/test/platform-trash.test.ts`
- Modify: `packages/core/src/platform/workspace-host.ts` (passes `trash`), `packages/core/src/platform/main.ts` (sweep timer)

**Interfaces:**
- `serverTrash(dataDir: string, workspaceId: string, now?: () => Date): TrashFn` (the existing `TrashFn` of `trash.ts`) moves the folder as in Global Constraints and returns as the current `TrashFn` contract does.
- `purgeTrash(dataDir: string, now?: () => Date): Promise<number>` removes the dated folders older than 30 days and returns how many it removed.
- `WorkspaceHost` passes `trash: serverTrash(dataDir, id)` to each core.

- [ ] **Step 1: Failing tests:**
  - `deleting a creative on the platform succeeds and the folder is under <dataDir>/trash/<ws>/`, through the route, as a member;
  - `the library reference sweep runs` (the route's follow-up no longer meets `trash-unavailable`);
  - `purgeTrash removes folders older than 30 days and keeps newer ones`;
  - `a name already in today's trash folder gets its own dated folder` (no overwrite);
  - `the trash folder is outside every mirrored unit` (the mirror's unit list does not include it).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run the tests, `pnpm test`, `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): server trash for deleted creatives, purged after 30 days"`

---

### Task 3: Export downloads on the server

**Files:**
- Create:
  - `packages/core/src/zip/zip-writer.ts`, a stored-zip stream with no dependency;
  - `packages/core/src/creatives/download-area.ts`;
  - `packages/core/src/server/download-routes.ts`;
  - tests `packages/core/test/zip-writer.test.ts` and `packages/core/test/platform-downloads.test.ts`.
- Modify:
  - `packages/core/src/server/creative-routes.ts` and `packages/core/src/server/store-pack-routes.ts`: the four export routes;
  - `packages/core/src/creatives/export-jobs.ts`: `ExportOutcome.download`;
  - `packages/shared/src/events.ts`: `ExportJobInfo.download`;
  - `packages/core/src/platform/route-policy.ts`;
  - `packages/core/src/platform/app.ts`: audit of the GETs;
  - `packages/core/src/platform/workspace-host.ts`: passes the area;
  - `packages/core/package.json`: `exports["./zip-writer"]`.

**Interfaces:**
- **`zipStream(entries: AsyncIterable<{ name: string; size: number; mtime: Date; open(): Promise<NodeJS.ReadableStream> }>): Readable`.**
  - Stored entries; UTF-8 names (flag bit 11); data descriptors are not needed, because sizes are known.
  - It also exports `zipSize(entries: { name: string; size: number }[]): number`, the exact byte length, so a `Content-Length` can be sent.
  - It throws `ZipTooLargeError` past 4 GiB − 1 or 65 535 entries.
  - The entry name is POSIX; a name with `..`, a leading `/` or a backslash is refused.
- **`class DownloadArea`.** Its constructor takes `(root: string, now?: () => number)`, where root = `<dataDir>/downloads/<ws>`. Methods:
  - `allocate(): { id: string; dir: string }`;
  - `list(id): { id; files: { name: string; size: number }[]; expiresAt: number; zipBytes: number | null } | null`, where `zipBytes` is null when there is no zip;
  - `sweep(): Promise<number>`;
  - expired, unknown or malformed ids answer null.
- **`ServerDeps.downloads: DownloadArea`** (required). `WorkspaceHost` passes `new DownloadArea(<dataDir>/downloads/<id>)`; the platform sweeps all areas hourly.
- **The export routes.** They are `POST ${C}/export`, `POST ${C}/export-group`, `POST ${V}/export`, `POST ${V}/store-pack/export` and `POST ${C}/store-pack/export-group`.
  - **Body:** they no longer read `destination`; it is ignored if sent. They allocate a download, pass its `dir` as the destination to the existing code (whose `checkDestination` still runs), and keep `pattern`, `date`, `formats`, `locales`, `force` and subtitles.
  - **Answer:** the job's outcome adds `download: { id, files: string[], zipBytes: number | null, expiresAt: number }`. The synchronous answers add the same object.
  - **Route policy:** `member`.
  - `POST ${V}/reveal` stays `blocked` until Task 8 deletes it.
- **Download routes:**
  - `GET /api/projects/:slug/downloads/:id` → the `list` view;
  - `GET /api/projects/:slug/downloads/:id/files/:name` → the file;
  - `GET /api/projects/:slug/downloads/:id/zip` → `<creative title>-<date>.zip`, using the export's own name rule for the base name.
  - A missing or expired download answers 404 `download-expired`.
  - Policy `member`.
  - The `:slug` must be the project the export was made from, recorded in a `meta.json` inside the download folder; another slug answers 404.
- **Audit.** The platform writes `export.created` from the job's end (the core's `ExportJobService` gets an `onDone(ref, outcome)` hook; `WorkspaceHost` wires it to the audit with the job's starter as actor). It writes `export.downloaded` from the two GET file routes, in the same place as `auditWhenAnswered`.

- [ ] **Step 1: Failing tests:**
  - **zip-writer:**
    - `a stored zip of three files opens with the platform's own zip-reader and every byte and name matches`;
    - `zipSize equals the streamed length`;
    - `a UTF-8 name round-trips`;
    - `past 4 GiB − 1 (sizes faked) or 65 536 entries is ZipTooLargeError`;
    - `.. and leading / are refused`.
  - **platform-downloads:**
    - `a version export as a member answers a download; its files are served with attachment headers`;
    - `the zip of a two-file export is served with Content-Length = zipSize`;
    - `a Range request on a file is 206`;
    - `destination in the body is ignored` (nothing is written outside `<dataDir>/downloads`);
    - `a viewer is 403 on export and on download`;
    - `another project's slug on a download id is 404`;
    - `after 24 h (clock) the download is 404 download-expired and the sweep removed it` (Review Focus 5);
    - `an export over the zip limit answers zipBytes: null` (sizes faked through a small fixture with a stubbed `zipSize`; Review Focus 2);
    - `export.created and export.downloaded are in the audit with no token, no path of the server`;
    - `the download folder is outside every mirrored unit`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run the tests, `pnpm test`, `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(platform): export downloads — staged on the server for 24 h, single files or a stored zip"`

---

### Task 4: Downloads in the web UI

**Files:**
- Modify:
  - `packages/web/src/screens/ExportDialog.tsx`;
  - `packages/web/src/screens/creative/StorePackExport.tsx`;
  - `packages/web/src/screens/FormatVersions.tsx`;
  - `packages/web/src/shell/useAttention.ts`: export-done toast;
  - `packages/web/src/api.ts`;
  - `packages/web/src/desktop.ts`: `saveFiles?`;
  - `packages/web/src/download.ts`;
  - i18n `web.exportUi` in `packages/shared/src/i18n/{en,it}.ts`.
- Test: `packages/web/test/export-download.test.tsx`; update `ExportDialog.test.tsx`, `store-pack*.test.tsx` and `shell*.test.tsx` where they assert the folder field.

**Interfaces:**
- **The dialog.** The destination field, its «Scegli…» button and the remembered folder go. «Esporta» starts the job as today.
  - On success the dialog shows the file list and buttons. With `zipBytes !== null` and more than one file: **«Scarica lo zip»** (size shown). Otherwise **«Scarica»** per file.
  - In the desktop shell (`desktop()?.saveFiles`) there is one more button, **«Salva in una cartella…»**, first and primary.
  - `download-expired` shows «Il download è scaduto: esporta di nuovo».
- **Single-file downloads in a browser** use a hidden `<a download href=…>` click. No fetch into a Blob: files may be gigabytes.
- **`DesktopBridge.saveFiles?(p: { files: { url: string; name: string }[]; suggestedFolderName: string }): Promise<{ folder: string; saved: string[] } | null>`.** Task 6 implements it; null means cancelled.
- **The toast** «Export pronto» in the activity center gets «Scarica», which opens the creative's export result: the dialog reopens on the finished job's result, through the existing intent mechanism. «Mostra nel Finder» goes.
- **FormatVersions:** «Mostra nel Finder» on a version becomes «Scarica» of that version's rendered files, through a version export with no render.
- **Copy (it):**
  - «Scarica», «Scarica lo zip ({size})», «Salva in una cartella…»;
  - «Salvati {n} file in {folder}», with «Apri la cartella» in the shell;
  - «Il download è scaduto: esporta di nuovo»;
  - «Troppo grande per uno zip: scarica i file uno per uno».
  - English to match.

- [ ] **Step 1: Failing tests:**
  - `the dialog has no destination field and, after the job, offers the zip for several files and Scarica for one`;
  - `over the zip limit only per-file Scarica` (Review Focus 2);
  - `with a desktop bridge exposing saveFiles, Salva in una cartella calls it with absolute same-origin urls and the export names`;
  - `download-expired shows the message` (Review Focus 5);
  - `the export-done toast offers Scarica and no Show in Finder`;
  - `FormatVersions offers Scarica, not Show in Finder`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** Remove `showExported`, the `pickFolder` and `revealPath`/`openFolder` uses of these screens, and their now-unused i18n keys.
- [ ] **Step 4:** Run `pnpm --filter @motion-studio/web test`, `pnpm test`, `pnpm typecheck`, `pnpm check:i18n`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(web): export downloads — zip or files, Save to a folder in the desktop shell"`

---

### Task 5: The desktop shell — server address, the server's UI, hardened window

**Files:**
- Create:
  - `apps/desktop/src/server-address.ts`: parse and store;
  - `apps/desktop/src/address-page/address.html`, `address.css`, `address.ts`: the shell's own first-run page, no framework;
  - `apps/desktop/src/server-info.ts`.
- Modify:
  - `apps/desktop/src/main.ts`: rewrite of boot;
  - `apps/desktop/src/preload.ts`;
  - `apps/desktop/src/menu.ts`: «Cambia server…»;
  - `apps/desktop/src/preview-filter.ts`: origin from server-info;
  - `apps/desktop/src/render-guard.ts`: drafts only;
  - `apps/desktop/src/titlebar.ts`: UI-token query removed;
  - `apps/desktop/src/helpers.ts`;
  - `apps/desktop/tsup.config.ts`: copies the address page;
  - `packages/web/src/platform/session.ts`: the desktop no longer forces single;
  - `packages/web/src/desktop.ts`: `desktop()` requires only `isDesktop === true`;
  - i18n `desktop` in shared.
- Delete: `apps/desktop/src/render-window.ts`, its tests and `apps/desktop/test/electron/`.
- Test: `apps/desktop/test/server-address.test.ts`, `apps/desktop/test/shell-boot.test.ts`; update `window.test.ts`, `helpers.test.ts`, `render-guard.test.ts`, `preview-filter.test.ts` and `titlebar` tests.

**Interfaces:**
- **`parseServerAddress(input: string): { ok: true; origin: string } | { ok: false; reason: 'empty' | 'invalid' | 'insecure' | 'has-path' }`**, following Global Constraints. A bare host (`studio.example.com`) gets `https://`.
- **`readServerAddress(userData): string | null`** and **`writeServerAddress(userData, origin)`**: `shell.json`, mode 0600, atomic write.
- **`fetchServerInfo(origin, fetchImpl): Promise<{ version: string; previewOrigin: string } | { error: 'unreachable' | 'not-motion-studio' }>`.**
  - Timeout 8 s.
  - `previewOrigin` must be an http(s) origin whose host differs from the server's host. Otherwise the answer is `not-motion-studio`.
- **Boot.**
  1. No saved address: load the address page (`file://…/address.html`), sandboxed, with its own preload channel `ms-shell:connect(address) → { ok } | { ok: false, message }`.
  2. On connect: parse, call `fetchServerInfo`, store, then load the server.
  3. Saved address: call `fetchServerInfo`, then `win.loadURL(origin)`.
  4. Unreachable at start: the address page opens with the saved address filled in and «Non riesco a raggiungere {address}. Riprova o cambia indirizzo.», plus a «Riprova» button.
  5. **Menu** «Motion Studio → Cambia server…» (Help on Windows/Linux) reopens the address page. Unsaved drafts ask first, through the existing drafts prompt.
- **Kept** with the origin = the saved server origin:
  - navigation guards, `windowOpenToBrowser`, `ipcSenderTrusted`;
  - the permission handler (notifications only);
  - `hardenUiWindow`, the preview filter (with `compositionOrigin = () => previewOrigin`), `setVisualZoomLevelLimits(1, 1)`;
  - notifications, badge, title bar, zoom, fullscreen, single-instance lock, `focusOnReady`, the user-data override and the updater.
- **The preload** keeps:
  - `isDesktop`, `platform`, `notify`, `notifyStatus`, `setBadge`, `setDraftsUnsaved`, `onAttentionClick`;
  - `setTitleBarTheme`, `onFullscreenChange`, `isFullscreen`, `onZoom`, `zoomWindow`.

  It drops `pickFolder`, `pickFile`, `revealPath`, `openFolder`, `uiToken` and `setRendersRunning` (the web stops calling `setRendersRunning`; renders run on the server). Task 6 adds `saveFiles`, `importProjectFolder` and `openSavedFolder`.
- **`session.ts`:** the desktop flag no longer means single; the page asks `/api/auth/me` like a browser.
- **Locale before the page loads** (the address page, dialogs): from `app.getPreferredSystemLanguages()`, through the shared `resolveLocale`. Nothing is read from a local config folder.
- **`--smoke-test`** now boots the shell with a throwaway user-data folder, loads the address page, checks that `#address` exists, prints `SMOKE_OK` and exits 0. No core and no network.
- **Copy (it):**
  - address page: «Indirizzo del server», «Collega», placeholder «studio.tuaazienda.it»;
  - errors: «Questo indirizzo non è valido», «Usa un indirizzo https://», «Scrivi solo l'indirizzo del server, senza percorso», «Non riesco a raggiungere {address}», «Questo indirizzo non è un server Motion Studio»;
  - menu: «Cambia server…».

- [ ] **Step 1: Failing tests:**
  - **server-address:**
    - `bare host gets https`;
    - `http to a remote host is insecure`;
    - `http://127.0.0.1:4400 and http://preview.localhost are accepted`;
    - `a path, query or user:pass is has-path or invalid` (Review Focus 3);
    - `write is 0600 and read returns the origin`.
  - **server-info:** `unreachable on timeout`; `not-motion-studio when previewOrigin is missing or on the server's host`.
  - **shell-boot**, a pure boot decision `bootStep({ saved, info })` exported from `main-flow.ts`:
    - `no address → address page`;
    - `saved and reachable → load origin`;
    - `saved and unreachable → address page with message and the address filled`.
  - **window/preview-filter:** the trusted origin is the server's; frames pinned to `previewOrigin`.
  - **render-guard:** only drafts ask.
- [ ] **Step 2:** Run `pnpm --filter motion-studio-desktop exec vitest run`. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** `main.ts` no longer imports `@motion-studio/core` at all: the shell's i18n comes from `@motion-studio/shared`.
- [ ] **Step 4:** Run the desktop tests, `pnpm test`, `pnpm typecheck`, `pnpm --filter motion-studio-desktop build`, then `pnpm --filter motion-studio-desktop smoke`. Expected: PASS and `SMOKE_OK`.
- [ ] **Step 5: Commit:** `git commit -m "feat(desktop): the app becomes a shell — server address, the server's UI, no core inside"`

---

### Task 6: Shell features — save downloads, import a project folder, packaging and channel

**Files:**
- Create:
  - `apps/desktop/src/save-files.ts`;
  - `apps/desktop/src/import-folder.ts`;
  - tests `apps/desktop/test/save-files.test.ts`, `apps/desktop/test/import-folder.test.ts`.
- Modify:
  - `apps/desktop/src/main.ts` and `apps/desktop/src/preload.ts`: three IPC handlers;
  - `apps/desktop/electron-builder.yml`;
  - `apps/desktop/package.json`: drop `@napi-rs/keyring`, drop the `prepare-resources` steps from the `dist*` scripts;
  - `apps/desktop/tsup.config.ts`: bundle only `@motion-studio/shared` and `@motion-studio/core/zip-writer`;
  - `apps/desktop/src/updater.ts`: channel;
  - `packages/web/src/platform/ImportProject.tsx`: «Importa una cartella» in the shell;
  - `.github/workflows/ci.yml`: drop the `electron` job and the render-window exclusion;
  - `pnpm-workspace.yaml`: the keyring comment.
- Delete: `apps/desktop/scripts/prepare-resources.mjs` and its test, `apps/desktop/vendor/`, `scripts/build-whisper.sh`, and the whisper part of `apps/desktop/THIRD_PARTY_NOTICES.md`. The file is removed if it holds nothing else.

**Interfaces:**
- **`saveFiles`.** The IPC handler is `ms:save-files`. Arguments: `{ files: { url, name }[] (1..200), suggestedFolderName }`.
  - **Checks:** every `url` must be the server origin's `/api/…/downloads/…` path, and every `name` a plain file name (no separator, at most 255 bytes).
  - **Folder:** a system dialog (`openDirectory`, `createDirectory`) proposes `~/Downloads/<suggestedFolderName>`.
  - **Download:** each file streams with `net.fetch(url, { session: defaultSession, credentials: 'include' })` into `<folder>/<name>.part`, then is renamed. An existing name gets ` (2)`, ` (3)`… before the extension (Review Focus 4).
  - **Answer:** `{ folder, saved }`, or null when cancelled. A failure removes its `.part` and throws an error with the file name.
- **`openSavedFolder`.** The IPC handler is `ms:open-saved-folder(folder)`. It opens only a folder returned by `saveFiles` in this run (kept in a Set).
- **`importProjectFolder`.** The IPC handler is `ms:import-project-folder({ workspaceId })`, returning `ImportResult | null`.
  1. A folder dialog opens.
  2. **Check:** the folder must contain a regular `project.json` and a `.git` directory, or the handler answers `{ error: 'not-a-project' }` before zipping.
  3. **Zip:** `zipStream` over the folder, skipping `node_modules`, `.venv` and `.cache` anywhere, and symlinks. It never follows links. It refuses past the platform's import limits (2 GiB, 200 000 entries) with `{ error: 'too-large' }`.
  4. **Upload:** a stream through `net.request({ method: 'POST', url: <server>/api/w/<id>/projects/import, session: defaultSession, useSessionCookies: true })`. The handler sets `Origin: <server origin>` and builds a `multipart/form-data` body with one part `file` (`project.zip`) by hand.
  5. **Answer:** the server's JSON (`ImportResult`), or its error message.
- **Upload fallback** (ruling, if Electron refuses to send `Origin` from `net.request`): add the IPC route `ms:zip-folder`, which zips into `<tmp>/<id>.zip` and serves it to the page through a `motion-studio-shell://zip/<id>` protocol registered for the server origin's page only. The page then uploads it with its own `fetch` and `FormData`. Record which path was taken in the report.
- **The web.** `ImportProject.tsx` shows **«Importa una cartella»** next to the zip upload when `desktop()?.importProjectFolder` exists, and the result is shown as for a zip. Copy (it): «Importa una cartella», «Questa cartella non è un progetto Motion Studio», «La cartella è troppo grande da importare (massimo 2 GB)».
- **Packaging.**
  - `electron-builder.yml`: no `extraResources` (web, mcp, runtime, whisper), no `asarUnpack`, `publish: { provider: github, owner: Aleloca, repo: motion-studio, releaseType: draft, channel: server }`.
  - The updater sets `autoUpdater.channel = 'server'` and `allowDowngrade = false`.

- [ ] **Step 1: Failing tests:**
  - **save-files** (fs in a temp folder, `net.fetch` injected):
    - `existing name becomes name (2).mp4` (Review Focus 4);
    - `a url on another origin or not a downloads path is refused`;
    - `a name with / or .. is refused`;
    - `a failed file leaves no .part`;
    - `cancel returns null`.
  - **import-folder:**
    - `a folder without project.json or .git is not-a-project`;
    - `node_modules and symlinks are not in the zip`;
    - `the multipart body has one part named file with the zip bytes`;
    - `Origin is the server origin`.
  - **updater:** `channel server and no downgrade`.
  - **Web:** `ImportProject shows Importa una cartella only with the bridge`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run the desktop and web tests, `pnpm test`, `pnpm typecheck`, `pnpm --filter motion-studio-desktop dist:dir`. The packaged app starts and shows the address page (run `--smoke-test` on the packaged binary). Expected: PASS and `SMOKE_OK`.
- [ ] **Step 5: Commit:** `git commit -m "feat(desktop): save downloads to a folder, import a project folder, server update channel"`

---

### Task 7: CLI retired, root scripts, web version, release workflow

**Files:**
- Modify:
  - `apps/cli/src/main.ts`, rewritten as a stub;
  - `apps/cli/package.json`: dependencies none; build = tsup only; description;
  - root `package.json`: `version`, `build`, `dev`, drop `motion-studio`;
  - `packages/web/vite.config.ts`: version from the root package.json; proxy default `4400`;
  - `packages/core/package.json`: `dev` = the platform's dev;
  - `.github/workflows/release.yml`;
  - `.github/ISSUE_TEMPLATE/bug_report.yml`;
  - `site/src/index.html` and `site/test/page.test.mjs`, the CLI mentions.
- Delete:
  - `apps/cli/src/args.ts`, `print-url.ts`, `runtime-dir.ts`;
  - `apps/cli/scripts/`;
  - `apps/cli/test/*`, replaced by one stub test.
- Test: `apps/cli/test/stub.test.ts`.

**Interfaces:**
- **`apps/cli/src/main.ts`** prints, in the system language (`en`/`it`, picked from `LANG` / `LC_ALL`; strings inline in the file, because the CLI has no dependency):
  - it: «Motion Studio ora funziona su un server: non si avvia più da qui. Chiedi l'indirizzo a chi gestisce il server del tuo team, oppure installane uno: https://github.com/Aleloca/motion-studio#server»;
  - en: the matching English.

  It exits with code 1. Version stays 0.1.5 (phase 8 publishes 1.0.0).
- **Root `package.json`:**
  - `"version": "0.1.5"`, the single version the web and `server-info` read;
  - `build` = runtime and web builds;
  - `dev` = `pnpm --parallel --filter @motion-studio/core --filter @motion-studio/web dev`, with the core's `dev` now the platform dev and the web dev proxying to `http://127.0.0.1:4400` by default.
- **`release.yml`:** the `desktop` job no longer builds the web/runtime resources or Whisper and no longer checks the CLI version. The npm job stays but publishes the stub, and runs only on a tag. Phase 8 runs the release.

- [ ] **Step 1: Failing test:** `the CLI stub prints the server message in it and en and exits 1` (spawn with `LANG=it_IT.UTF-8` and `LANG=en_US.UTF-8`).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run `pnpm build`, `pnpm test`, `pnpm typecheck`. Expected: PASS, and `grep -rn "apps/cli" packages .github` shows no build or run reference besides the npm job.
- [ ] **Step 5: Commit:** `git commit -m "chore: retire the npm CLI to a stub; one version at the root; pnpm dev runs the platform"`

---

### Task 8: Core — the single-user server removed

**Files:**
- Create: `packages/core/src/platform/core-deps.ts`, which receives `createSharedCoreDeps`, `SharedCoreDeps` and `SharedCoreDepsOptions` from `server/main.ts`.
- Delete:
  - `packages/core/src/server/main.ts`, `server/dev.ts`, `server/ui-token.ts`, `server/boot-lock.ts`, `server/running-instance.ts`, `server/reveal.ts`, `server/setup-routes.ts`;
  - `packages/core/src/setup/setup-service.ts`, `setup/task-process.ts`, `setup/ffmpeg-download.ts`;
  - `packages/core/src/shell-path.ts`, and `moveToTrash` in `trash.ts` (keep `TrashFn` and `noTrash`).
  - Check `isProcessAlive` and `spawnBounded` with `grep` first; move any surviving user.
- Modify:
  - `packages/core/src/server/app.ts`: remove `uiToken`, `UI_TOKEN_EXEMPT`, `uiTokenError`, the loopback Host/Origin/token branch of `onRequest`, `isLoopbackHost`/`isLoopbackOrigin`, `updatesState` and `GET /api/updates`, `openPath` and `POST ${V}/reveal`, `setup` and `registerSetupRoutes`, `onCompositionOrigin`, `webDir` and its static serving, `PUT /api/workspace`, and `suggestedPath` in `GET /api/workspace`;
  - `trustedFront` becomes required;
  - `uiOrigins` becomes required;
  - `pid` leaves `GET /api/health`;
  - `packages/core/src/index.ts`: the exports;
  - `packages/core/src/platform/route-policy.ts`: the deleted routes' entries;
  - `packages/core/src/platform/main.ts`: imports `core-deps.ts`;
  - `packages/core/package.json`: drop `open`;
  - `packages/shared/src/events.ts`: `UpdatesState`, `SetupStatus`, `WorkspaceInfo.suggestedPath`, `DoctorCheck.action` (`install-claude`, `sign-in`, `install-ffmpeg`);
  - the core i18n keys that only these used: `errors.alreadyRunning`, `bootBusy`, `nonLocalOrigin`, `revealFailed`, `trashUnsupported`, the setup refusals, `cli.*`, `desktop.alreadyRunning`/`attachedGone*`/`renderRunning*`.
- Tests:
  - **Delete:** `start-server`, `ui-token`, `shell-path`, `reveal`, `trash` (`moveToTrash`), `setup-nontech`, except its tool-PATH describe, which moves to `tool-path.test.ts`; the loopback-guard and automatic-updates describes of `server.test.ts`; the `startServer language` describe of `i18n.test.ts`; the updates and first-run-setup describes of `doctor.test.ts`.
  - **Edit mechanically:** remove `uiToken` from every `buildServer` call, the `TOKEN`/`H` header helper of `test/helpers/instance-server.ts`, and every assertion of a 401 `ui-token`, in bridge-routes, brand-routes, composition-turns, creative-routes, editor-routes, fonts-routes, i18n, integrity-routes, localization-preview-assets and messages-en.
  - **Add** `test/helpers/core-app.ts`: `buildTestCore(deps)` with a pass-through `trustedFront` (`authorize: () => undefined`) and `uiOrigins: () => []`, used by the route tests that called `buildServer` without a front.

**Interfaces:**
- **`buildServer(deps: ServerDeps)`** keeps its signature. The removed fields are gone from `ServerDeps`, and `trustedFront` and `uiOrigins` are required.
- **The deleted routes answer 404** through the platform's not-found handler.

- [ ] **Step 1: Failing guard tests:**
  - `GET /api/updates, PUT /api/workspace, POST …/reveal and /api/setup are 404 on the platform`;
  - `index.ts exports no startServer, AlreadyRunningError, ui-token or shell-path symbol` (import the module, check the names);
  - `a core without trustedFront does not compile`, as a `@ts-expect-error` line in `core-app.ts`'s test.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** Delete in dependency order: callers first, then modules.
- [ ] **Step 4:** Run `pnpm test`, `pnpm typecheck`, `pnpm check:i18n`, `pnpm platform:dev` (starts, then Ctrl-C). Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "refactor(core): remove the single-user server — startServer, UI token, boot lock, setup, reveal, shell PATH"`

---

### Task 9: Core — keychain, bundled Whisper, Electron render, sandbox `off`, config folder

**Files:**
- Modify:
  - `packages/core/src/secrets/vault.ts`: delete `KeyringVault`; drop `@napi-rs/keyring` from `packages/core/package.json` and `pnpm-workspace.yaml`;
  - `packages/shared/src/permissions.ts`: `SecretStatus.source` loses `'keychain'`;
  - transcription (`detect.ts`, `transcriber.ts`, `ServerDeps.whisperDir`): the bundled source `'bundled'` goes;
  - render (`renderer.ts`, `chromium-provider.ts`, `ServerDeps.renderProvider`, shared `RenderEngineKind`): `'electron'` goes. The injected provider seam stays for tests and is documented as such;
  - sandbox:
    - `packages/shared/src/schemas.ts`: `sandboxMode` loses `'off'`;
    - `settings-hold.ts`, `launcher.ts`, and the `app.ts` refusals of `off`;
    - a stored `off` is read as `auto`, as the platform already does;
  - `ServerDeps.requireSandbox` stays as a **test-only** seam, default `true`, documented. Tests that run fake turns without a sandbox pass `false`;
  - `doctor.ts`: delete the `shell-path` and `updates` checks, `ShellPathOrigin` and the setup actions; inline `claudeManualCommand` as text;
  - `approvals/permissions-store.ts` and `ApprovalBroker`: `configDir` comes from `ServerDeps.configDir`, required; the platform passes `<dataDir>`. `defaultConfigDir` is deleted with its tests. This closes point 3 of decision 2157;
  - `core-deps.ts`: drop `renderProvider`, `shellPath`, `updatesState`, `mcpEnv`;
  - `index.ts` exports: `findFfmpeg`, `renderComposition` and `RenderError` stay internal;
  - i18n: `errors.keychainUnavailable`, `transcription.sources.bundled`, the doctor's shell-path, updates and install-hint keys, and the «sul Mac» wording of transcription.
- Tests: delete `ffmpeg-badarch`; drop the keyring, bundled-Whisper, Electron-engine and `off`-mode cases; add the cases below.

- [ ] **Step 1: Failing tests:**
  - `a stored sandboxMode off is read as auto and PUT with off is 400`;
  - `the doctor has no shell-path or updates check`;
  - `the approval broker's rules folder is under the configDir given` (temp dir);
  - `SecretStatus never says keychain` (type-level, plus a route answer with `env`/`workspace` only).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run `pnpm install` (lockfile without keyring), `pnpm test`, `pnpm typecheck`, `pnpm check:i18n`. Expected: PASS, and `grep -rn "keyring\|KeyringVault\|defaultConfigDir\|'electron'" packages apps --include=*.ts` returns nothing outside comments that explain the removal.
- [ ] **Step 5: Commit:** `git commit -m "refactor(core): remove the keychain, bundled Whisper, Electron render engine and the off sandbox"`

---

### Task 10: Web — platform-only session and plumbing

**Files:**
- Modify:
  - `packages/web/src/platform/session.ts`: `Mode = 'unknown' | 'platform'`; a 404 or a 401 with any code other than `signed-out` is `unreachable`; `isPlatformMode()` is deleted and its callers simplified;
  - `packages/web/src/api.ts`: `withToken` and the `x-motion-studio-ui` header go; `getUpdatesState`, `setup*`, `setWorkspace` and `revealVersion` go;
  - `packages/web/src/useServerEvents.ts`: no `?t=`, no `renewUiToken`/`pairingNeeded`;
  - `packages/web/src/main.tsx` and `packages/web/src/App.tsx`: always `PlatformApp`; no pairing, no setup auto-open; the language picker for server admins only;
  - `packages/web/test/setup.ts`: the default probe answers a signed-in member with one workspace, through a new fixture `test/fixtures/me.ts` (`signedInMe()`);
  - `packages/web/src/env.d.ts`.
- Delete: `packages/web/src/uiToken.ts`, `screens/Pairing.tsx`, `pairing.css`, their tests, `usePairingNeeded`, and the shared i18n `pairing` and `web.pairing` sections.
- Tests:
  - rework `App`, `shell*`, `platform-session`, `useServerEvents` and every test that relied on the single-user default;
  - a test that needs signed-out overrides the probe.

- [ ] **Step 1: Failing tests:**
  - `a 404 on /api/auth/me is unreachable, never a single-user UI`;
  - `no request carries x-motion-studio-ui`, with a fetch spy over an App render;
  - `the events socket url has no t= parameter`;
  - `App renders PlatformApp for a signed-in member, sign-in for signed-out`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.** Flip `test/setup.ts` first, then fix the tests file by file. A test that only exercised the single-user UI is deleted with a line in the report; it is not rewritten.
- [ ] **Step 4:** Run `pnpm --filter @motion-studio/web test`, `pnpm test`, `pnpm typecheck`, `pnpm check:i18n`. Expected: PASS.
- [ ] **Step 5: Commit:** `git commit -m "refactor(web): platform-only session — no UI token, no pairing, no single-user mode"`

---

### Task 11: Web — single-user screens and branches removed

**Files:**
- Modify:
  - `packages/web/src/screens/Welcome.tsx`: delete the file after moving its `SystemChecks` export to `packages/web/src/screens/SystemChecks.tsx`, used by AppSettings → System and `ServerNotReady`;
  - delete `components/SetupAction.tsx`;
  - `shell/TopBars.tsx` and `shell/CommandPalette.tsx`: «Rifai la configurazione» goes;
  - `screens/AppSettings.tsx`:
    - `Updates()` becomes the version row only, from `server-info` or `__APP_VERSION__`;
    - the keychain wording and `inKeychain` go;
    - `readOnly` = `!canManage`;
    - always `subWorkspace`;
  - `screens/ProjectSettings.tsx`: one isolation mode (`auto`), no `off`; CodeCard is always `CodebasePicker`;
  - `screens/brand/CodebaseSourceForm.tsx`, `components/CodebaseList.tsx` and `screens/new-creative/BriefSessionPanel.tsx`: the platform path only;
  - `screens/settings/TranscriptionSettings.tsx`: `serverAdmin = me.user.isAdmin`; no `pickFile`, typed paths only;
  - `screens/CreativeCanvas.tsx`: the Cliente tab is always present;
  - `platform/role.tsx`, `platform/locks.tsx` and `platform/WorkspaceSwitcher.tsx`: drop the `!platform` escapes;
  - `desktop.ts`: drop the removed members from `DesktopBridge` (`pickFolder`, `pickFile`, `revealPath`, `openFolder`, `uiToken`, `setRendersRunning`);
  - shared i18n: `web.welcome`, `web.shell.replaySetup`, the updates and keychain keys of `web.appSettings`, and the remaining `showInFinder`/`pickTitle`.
- Tests: delete `Welcome`, `setup-nontech` (web), `welcome-workspace-layout` and the removed bridge members' cases in `desktop.test`; rework `AppSettings`, `ProjectSettings`, `CodebaseList`, `brand-codebase-source`, `brief-panel`, `notify-chain` and `menu-zoom`.

- [ ] **Step 1: Failing tests:**
  - `AppSettings has no Updates state, no keychain wording, and is read-only for a member`;
  - `ProjectSettings offers only isolation auto`;
  - `CodebaseList always uses the codebase picker`;
  - `no screen imports Welcome or SetupAction` (a source scan test over `src/`).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3: Implement as specified.**
- [ ] **Step 4:** Run `pnpm --filter @motion-studio/web test`, `pnpm test`, `pnpm typecheck`, `pnpm check:i18n`, `pnpm --filter @motion-studio/web build`. Expected: PASS, and `grep -rn "isPlatformMode\|desktopToken\|pickFolder\|revealPath" packages/web/src` is empty.
- [ ] **Step 5: Commit:** `git commit -m "refactor(web): remove the single-user screens — welcome, setup, keychain, local folders"`

---

### Task 12: Documents, decisions, manual check

**Files:**
- Modify:
  - `README.md` and `README.it.md`:
    - remove the npx/CLI install, the badge, «già in esecuzione», Chrome for Testing for the CLI, «sul Mac» transcription and Trash, and export to a folder;
    - add «Motion Studio runs on a server; the desktop app opens it»;
    - point to `CONTRIBUTING.md` for running a server until phase 8 writes the install guide;
  - `CONTRIBUTING.md`:
    - `pnpm dev` now runs the platform;
    - `PREVIEW_ORIGIN` and `MS_DEV_UI_ORIGIN`;
    - downloads and trash (folders, expiry, not mirrored);
    - the desktop shell (address, channel, smoke);
    - the CLI stub;
    - remove the phase 1 limits «No live previews from a remote browser» and «No exports or downloads»;
    - the reverse-proxy note for the preview host: the proxy must pass `Host` unchanged;
    - **Known limits of phase 6**: see below;
  - `docs/decisions-log.md`: the rulings of this plan, numbered from 2158 in the log's format;
  - create `docs/superpowers/notes/2026-12-12-desktop-shell-check.md`, the manual checklist «da fare a mano».
- **Known limits of phase 6** (in `CONTRIBUTING.md`):
  - viewers still cannot download exports: the export routes are member-only, and a viewer download without a render is left to a later phase (spec §9, ruling T9-B of phase 4 continues);
  - the shell's update channel is untested until the first server release (phase 8);
  - Safari does not resolve `*.localhost`: in development use Chrome or Firefox, or set `PREVIEW_ORIGIN` to a host in `/etc/hosts`.

The manual check (two people, or one person with two browsers):
1. `pnpm dev`, the first admin invite, a workspace, a project.
2. In Chrome, open a creative: the live preview plays, and the frame's URL is on `preview.localhost`.
3. Delete a creative: it is gone and appears under `<DATA_DIR>/trash/`.
4. Export two formats: «Scarica lo zip» saves a zip that opens; «Scarica» saves one file.
5. `pnpm --filter motion-studio-desktop dev`:
   - the address page;
   - a wrong address shows its message;
   - `http://127.0.0.1:4400` connects;
   - sign in;
   - the preview plays;
   - «Salva in una cartella…» writes the files, and a second save adds ` (2)`;
   - «Importa una cartella» imports a 0.1.x project folder;
   - «Cambia server…» returns to the address page.
6. `npx` of the CLI stub prints the message.

- [ ] **Step 1:** Write the documents.
- [ ] **Step 2:** Run `pnpm test`, `pnpm typecheck`, `pnpm check:i18n`, `pnpm build`. Expected: PASS.
- [ ] **Step 3: Commit:** `git commit -m "docs: phase 6 — desktop shell, downloads, preview origin, CLI retired, single-user mode removed"`

---

## Rulings made while writing this plan (for the user to check)
- **R1: one composition server for the whole platform,** rather than one per workspace core. The preview host then needs no workspace in its path, and the token is already the capability. *Cost if wrong:* a later split needs a workspace segment in preview URLs.
- **R2: dev default `http://preview.localhost:<port>`.** No DNS needed on the developer's machine; Safari is the documented exception.
- **R3: server trash under `<dataDir>/trash`,** 30 days, not mirrored. The creative's composition history stays in git; rendered outputs (git-ignored) are lost after 30 days or with the disk. *Cost:* a restore from the bucket brings back no trashed creative.
- **R4: downloads staged for 24 h** under `<dataDir>/downloads`, not mirrored; stored zip without ZIP64 (over 4 GiB, files one by one). *Cost:* a huge export needs several clicks in a browser (the shell saves them all at once).
- **R5: viewer downloads stay a known limit.** *Cost:* spec §9 is not met for viewers until a later phase.
- **R6: update channel `server`** with electron-builder's channels, no version bump now.
- **R7: the CLI stub** has inline strings and no dependency; it is published in phase 8.
- **R8: one version in the root `package.json`,** read by the web build and `server-info`.
- **R9: `requireSandbox` stays as a test-only seam;** the `off` setting is gone for people.
- **R10: the approval broker's folder becomes `<dataDir>`.** This closes decision 2157 point 3.
- **R11: the shell uploads a project folder** with `net.request` and an explicit `Origin`, with a fallback through a shell protocol if Electron refuses that header.
