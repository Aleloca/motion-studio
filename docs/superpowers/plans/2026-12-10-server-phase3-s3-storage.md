---
stubwise:
  project: motionstudio
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Server Phase 3 — S3 Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** the server's disk becomes a cache. Every workspace and project folder is mirrored to one S3 bucket, and the database is backed up there. A server with an empty disk, the same bucket and the same `SECRET_KEY` rebuilds everything. Existing projects can be imported as a zip.

**Architecture:** this adds a small object-store layer (`platform/storage/`): an S3 client over `fetch` plus an in-memory fake for tests. On top of it sits a **folder mirror**. Each unit (one per project, plus one "root" per workspace for everything else in its folder) is uploaded as content-addressed blobs (`<prefix>/blobs/<sha256>`) plus one `manifest.json`, which is written last and is the unit's commit point. Hydrating a unit means downloading the manifest and its blobs into a staging folder, then renaming the folder into place. The git history travels as ordinary files of the project folder (`.git/` included), snapshotted under the same per-project lock that `Git` already holds for every git operation, so a snapshot never sees a half-written repository. A `StorageService` owned by the platform decides when units sync:
- after every git change (version commits);
- after every mutating request forwarded to a workspace core;
- on a periodic scan;
- on shutdown.

The service also hydrates a workspace's missing folders before its core is built. The database is backed up hourly and at shutdown, sealed with `SECRET_KEY`, and restored at start when the local database is missing.

**Tech Stack:** TypeScript, Node ≥ 22.13 (`node:sqlite` `VACUUM INTO`, `node:crypto`), Fastify 5, `aws4fetch` (new: SigV4 signing for `fetch`, zero dependencies), MinIO in Docker for the S3 contract tests, React 19 + Vitest/jsdom.

**Spec:** `docs/superpowers/specs/2026-12-10-server-workspaces-design.md`. This plan covers phase 3 of §21, through §2.8, §2.16, §4 (anti-goals: S3 credentials, files only on disk), §12, §15 (Admin: "stato di S3 e dei backup"), §18 and §19 (`S3_*` variables). The phase 1 and 2 plans, and decisions-log entries 1992–2038, describe what exists.

## Execution model
- Worktree + branch `feat/server-s3-storage` from `main`; tasks in order; the orchestrator merges.
- Stubwise: same ticket MOST-1; attach this plan with `set_plan` when execution starts.
- The real Hetzner bucket is **not** available yet. Everything is built and tested against `MemoryObjectStore` and MinIO. The Hetzner smoke test (Task 7) runs only if the user has put `S3_*` values in the repo's `.env`; otherwise it is recorded as pending, and the phase still closes.

## Global Constraints
- Everything in the phase 1 and phase 2 Global Constraints still applies:
  - TDD; strings in en + it.
  - Tests never use real `claude`, paid providers, the keychain or `~/MotionStudio`.
  - The audit log is append-only; secrets never appear in the audit or in logs.
- **One dependency is allowed: `aws4fetch`** (plan call: it is one tiny file, adds no checksum headers that S3-compatible providers reject, and keeps us off the AWS SDK's dependency tree). No other new runtime dependency.
- S3 settings come from `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`, plus optional `S3_PATH_STYLE` (default `1`).
  - All five required ones set → storage on. None set → storage off, with a loud start-up warning and a red Admin card. Some set → start-up error naming the missing ones.
  - All `S3_*` variables are scrubbed from `process.env` like `PLATFORM_*`, and are part of `SECRET_ENV`: no agent, MCP server or program the server starts ever sees them (spec §4).
- Bucket layout (spec §12; the exact format is the builder's call):
  - `server.json`: the bucket marker.
  - `backups/db/<YYYYMMDDTHHmmssZ>.sqlite.sealed` and `backups/db/latest.json`.
  - `workspaces/<wsId>/root/{manifest.json,blobs/<sha256>}`.
  - `workspaces/<wsId>/projects/<slug>/{manifest.json,blobs/<sha256>}`.
  - No public objects, no presigned links in this phase. Files reach clients through the server, as today; signed links arrive with the client review links in phase 5.
- A unit's manifest is written only after every blob it names is in the bucket. Absence never means deletion:
  - a missing or empty local folder is never uploaded over an existing manifest;
  - nothing in this phase deletes a manifest.
- Mirror excludes (caches and dependencies, rebuildable): `node_modules/`, `.venv/`, `.cache/`, `creatives/*/work/tmp/`, `.studio/cache/`, `*.tmp`, `.*.part`, `.git/**/*.lock`. The root unit also excludes `projects/<slug>/` for every slug matching `SLUG_RE` (those are their own units) and `tmp/`. `outputs/` **is** mirrored: it is gitignored, but it holds the delivered work.
- Database backups are sealed with the platform's `seal` (AES-256-GCM under `SECRET_KEY`). Project files are stored as they are: the bucket is private and its credentials live only on the server.
- Single PUT per object, up to 5 GiB. A larger file puts its unit in error, naming the file; no multipart in this phase.
- Not in this phase:
  - evicting idle projects from disk (the disk can be wiped and rebuilt, but nothing evicts on its own);
  - project deletion (no such operation exists yet);
  - mirroring Whisper models, Chrome for Testing or `<dataDir>/integrity/`. The first two can be downloaded again; the integrity records are re-established on the first clean run.

## Review Focus
1. **The disk is empty but the bucket is not** (new machine, or a wiped `workspaces/` folder):
   - The server restores the database and hydrates each workspace when it is first used.
   - It never starts with a blank database against a bucket that has backups, and never uploads an empty folder over a manifest.
   - *(Task 3: "missing project folder is hydrated, manifest untouched"; Task 4: "empty disk restores the database".)*
2. **An agent writes files, or a version commit runs, while a snapshot is taken:**
   - Every manifest names only blobs that are in the bucket.
   - A hydrated project passes `git fsck`, and its HEAD is the last version that was committed before the snapshot.
   - *(Task 2: "manifest never names a missing blob"; Task 3: "concurrent commit and sync → hydrated repo passes git fsck".)*
3. **The bucket is down or the credentials are wrong:**
   - Work goes on, units retry with backoff, and the Admin card shows the error and how long the data has been out of sync.
   - Once the bucket is back, everything syncs without anyone doing anything.
   - *(Task 3: failing store, then recovering.)*
4. **A hostile or broken import zip** (`../` paths, symlinks, git hooks, a foreign `.git/config`, an invalid `project.json`, a slug that already exists):
   - The zip is refused, or imported as a copy.
   - A refusal leaves nothing behind in `projects/`.
   - *(Task 5.)*
5. **A restore with a different `SECRET_KEY`, or a bucket that belongs to another server** → start-up refused with a clear message, and nothing is written to the bucket. *(Task 4.)*

---

### Task 1: S3 settings, client and object store

**Files:**
- Create:
  - `packages/core/src/platform/storage/object-store.ts`
  - `packages/core/src/platform/storage/s3-object-store.ts`
  - `packages/core/src/platform/storage/s3-config.ts`
  - `packages/core/test/helpers/memory-object-store.ts`
  - `scripts/minio-test.sh` (starts and stops `minio/minio` in Docker on port 9100, bucket `ms-test`)
- Modify:
  - `packages/core/package.json` (`aws4fetch`)
  - `packages/core/src/secrets/vault.ts` (`S3_*` in `PLATFORM_ENV` / scrub)
  - `packages/core/src/platform/dev.ts` and `main.ts` (read and pass the config)
  - root `package.json` (`test:s3` script)
- Test:
  - `packages/core/test/platform-s3-config.test.ts`
  - `packages/core/test/platform-s3-contract.test.ts` (runs against `MemoryObjectStore` always, and against MinIO when `MS_TEST_S3_ENDPOINT` is set; otherwise that half is skipped)

**Interfaces:**
- Produces `interface ObjectStore`:
  - `put(key: string, body: Buffer | { file: string; size: number }): Promise<void>` — a file is streamed; the payload is unsigned.
  - `get(key: string): Promise<Buffer | null>`
  - `getToFile(key: string, file: string): Promise<boolean>`
  - `head(key: string): Promise<{ size: number; lastModified: number } | null>`
  - `list(prefix: string): AsyncIterable<{ key: string; size: number; lastModified: number }>` — paginates ListObjectsV2.
  - `delete(key: string): Promise<void>`
  - Errors are `StorageError` (`code: 'unreachable' | 'auth' | 'not-found' | 'too-large' | 'protocol'`, message without credentials).
- `parseS3Env(env: NodeJS.ProcessEnv): S3Config | null`
  - `S3Config = { endpoint: string; bucket: string; accessKey: string; secretKey: string; region: string; pathStyle: boolean }`
  - Throws on a partial set, naming the missing variables; the values are never echoed.
- `new S3ObjectStore(config: S3Config, fetchImpl = fetch)`.
- `MemoryObjectStore implements ObjectStore`, with `failWith(code | null)` (fault injection) and `keys()`.
- `PlatformServerOptions.s3?: S3Config | null`.

- [ ] **Step 1: Failing tests.**
  - `parseS3Env`: none set → null; all set → config with `pathStyle` true by default; `S3_PATH_STYLE=0` → false; two missing → throws, naming both and not containing the secret.
  - `scrubPlatformEnv removes S3_*` and `withoutSecrets drops S3_SECRET_KEY`.
  - Contract, on both stores:
    - put Buffer / get round trip;
    - put a 20 MB file / getToFile identical;
    - head of a missing key → null;
    - list paginates beyond 1,000 keys (MinIO: use `max-keys` 7 to force paging);
    - delete then get → null;
    - wrong secret → `StorageError` `auth`, message without the secret.
- [ ] **Step 2: Run** `pnpm vitest run packages/core/test/platform-s3-config.test.ts packages/core/test/platform-s3-contract.test.ts` → FAIL. Then run `scripts/minio-test.sh up` and the contract test with `MS_TEST_S3_ENDPOINT=http://127.0.0.1:9100` → FAIL.
- [ ] **Step 3: Implement.** XML list responses are parsed with small anchored regexes over `<Contents>` blocks (no XML dependency). `aws4fetch` `AwsClient` with `service: 's3'`, region, and `x-amz-content-sha256: UNSIGNED-PAYLOAD` for streamed bodies.
- [ ] **Step 4: Run** both test files, with and without MinIO → PASS; `pnpm typecheck`.
- [ ] **Step 5: Commit**: `feat(platform): S3 settings, client and object store`.

### Task 2: Folder mirror

**Files:**
- Create: `packages/core/src/platform/storage/folder-mirror.ts`
- Test: `packages/core/test/platform-folder-mirror.test.ts`

**Interfaces:**
- `interface MirrorUnit`:
  - `prefix: string` — e.g. `workspaces/<ws>/projects/<slug>`.
  - `dir: string`
  - `exclude(rel: string, isDir: boolean): boolean` — `rel` is POSIX and relative.
  - `cacheFile: string` — local hash cache: path → `{ size, mtimeMs, ino, sha256 }`. Disposable.
- `snapshotUnit(store: ObjectStore, unit: MirrorUnit): Promise<{ uploaded: number; bytes: number; changed: boolean }>`
  - Walks with `lstat`: files, symlinks (target text), empty dirs, and the exec bit.
  - Hashes changed files only (via the cache) and uploads the blobs the remote lacks. It learns the remote set once per unit per process from `list(<prefix>/blobs/)`, then keeps it current itself.
  - Writes `manifest.json` last, and only when the content differs from the last manifest it wrote.
  - Refuses (throws `MirrorError('empty')`) when `dir` is missing or holds no file.
- Manifest format:
  - `{ schema: 'motion-studio/mirror@1', createdAt, files: [{ path, sha256, size, exec }], links: [{ path, target }], dirs: [path] }`
  - Sorted by path.
- `hydrateUnit(store: ObjectStore, unit: Pick<MirrorUnit, 'prefix' | 'dir'>, stagingRoot: string): Promise<'hydrated' | 'no-manifest'>`
  - Downloads into `<stagingRoot>/<random>` and verifies each blob's sha256.
  - Validates every path: relative, no `..`, no empty or NUL segment, no `\`. Symlinks must be relative and must resolve inside the unit; any other link is skipped and logged.
  - Renames into `dir` only when `dir` is absent or an empty folder; otherwise throws `MirrorError('exists')`.
  - Any failure removes the staging folder.

- [ ] **Step 1: Failing tests** (all on `MemoryObjectStore`).
  - Round trip of a tree with nested files, an empty dir, an exec script, a relative symlink and a 0-byte file → `hydrateUnit` reproduces it exactly (content, modes, link).
  - Excludes: `node_modules/x`, `creatives/a/work/tmp/y` and `.git/index.lock` are not in the manifest; `creatives/a/outputs/v1/x.mp4` **is**.
  - Second snapshot with no change → `uploaded 0, changed false`, and no `put` at all.
  - One file changed → only its blob is uploaded.
  - `manifest never names a missing blob` *(Review Focus 2)*: the store fails the 3rd `put` → the snapshot throws, the old manifest is unchanged, and every blob it names exists.
  - Missing or empty dir → `MirrorError('empty')`, no put.
  - Hostile manifest:
    - a `../x` path, or a link to `/etc` or `../../`, is refused or skipped;
    - nothing is written outside staging;
    - the target dir is untouched.
  - A corrupted blob (sha mismatch) → hydrate fails, staging removed, `dir` absent.
  - An existing non-empty `dir` → `MirrorError('exists')`.
- [ ] **Step 2: Run** `pnpm vitest run packages/core/test/platform-folder-mirror.test.ts` → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; typecheck.
- [ ] **Step 5: Commit**: `feat(platform): folder mirror to object storage`.

### Task 3: Storage service and wiring

**Files:**
- Create: `packages/core/src/platform/storage/storage-service.ts`
- Modify:
  - `packages/core/src/git.ts`
  - `packages/core/src/platform/workspace-host.ts` (hydrate before build; mark dirty after mutating requests)
  - `packages/core/src/platform/main.ts` and `app.ts` (build the service, flush on close)
  - `packages/core/src/platform/dev.ts` (shutdown timeout 10 s → 60 s)
  - `packages/shared/src/platform.ts` (`StorageStatus`)
- Test: `packages/core/test/platform-storage-service.test.ts`, plus additions to `platform-workspace-host.test.ts`

**Interfaces:**
- `Git` gains:
  - `exclusive<T>(dir: string, fn: () => Promise<T>): Promise<T>` — runs `fn` under the same per-dir lock as every git operation.
  - `onChanged(listener: (dir: string) => void): () => void` — fired after a successful `init`, `commitAll`, `commitPaths` or `restorePath`, outside the lock.
- `class StorageService`:
  - Constructor: `constructor(opts: { store: ObjectStore | null; dataDir: string; git: Git; log: (line: string) => void; now?: () => number; debounceMs?: number /* 2000 */; scanIntervalMs?: number /* 60000 */; maxConcurrent?: number /* 4 */ })`.
  - `unitsOf(wsId)` → the root unit plus one unit per `SLUG_RE` folder in `projects/`.
  - `markDirty(path: string)` maps any path inside `<dataDir>/workspaces/<ws>/…` to its unit and debounces.
  - `syncWorkspace(wsId): Promise<void>` and `syncUnitNow(dir): Promise<void>` (awaited by import).
  - `hydrateWorkspace(wsId): Promise<void>`:
    - the root unit, if the workspace folder is absent or empty;
    - then every `workspaces/<ws>/projects/<slug>/manifest.json` in the bucket whose folder is missing.
  - `flush(timeoutMs: number): Promise<{ pending: number }>`
  - `status(): StorageStatus`
  - `close()`
- `StorageStatus = { configured: boolean; endpoint: string | null; bucket: string | null; units: number; pending: number; failing: number; oldestUnsyncedAt: number | null; lastSyncAt: number | null; lastError: string | null; lastBackup: { at: number; size: number } | null; backupError: string | null }`
  - The backup fields are filled in Task 4.
- Behaviour:
  - Project units snapshot inside `git.exclusive(dir)`.
  - A failed unit retries with exponential backoff: 5 s doubling to a 5-minute cap.
  - The periodic scan snapshots every unit of every workspace whose core is built.
  - With `store: null`, every method is a no-op and `status().configured` is false.
- Wiring:
  - `WorkspaceHost.start` awaits `storage.hydrateWorkspace(id)` before `WorkspaceStore.open`.
  - `forward` marks `<ws>/projects/<params.slug>` (and the root unit) dirty on `res` `finish` for every method other than GET/HEAD.
  - Platform `onClose` → `storage.flush(50_000)`, then logs the number of units still pending.

- [ ] **Step 1: Failing tests.**
  - A commit through `Git.commitAll` triggers a sync within `debounceMs`: the manifest appears.
  - A POST forwarded to a core marks the project dirty.
  - `missing project folder is hydrated, manifest untouched` *(Review Focus 1)*:
    - rm the project folder, rebuild the host, open the workspace → the project lists and its git log matches;
    - the manifest object is byte-identical before and after.
  - `concurrent commit and sync → hydrated repo passes git fsck` *(Review Focus 2)*: 20 commits racing with `syncUnitNow`; hydrate into a fresh dir; `git fsck --strict` exits 0 and HEAD equals the last commit synced.
  - Failing store, then recovering *(Review Focus 3)*:
    - `failWith('unreachable')` → `status().failing ≥ 1` and `lastError` set, while the commit itself succeeded;
    - `failWith(null)` and advancing fake timers past the backoff → `pending 0`.
  - `flush` on close uploads a change made 1 ms before close.
  - `store: null` → the server works as today.
  - The agent's environment carries no `S3_*` (spawn-env assertion through the existing runner seam).
- [ ] **Step 2: Run** the new file and `platform-workspace-host.test.ts` → FAIL. **Step 3: Implement.** **Step 4: Run** them, plus `git.test.ts` and all `platform-*.test.ts` → PASS; typecheck.
- [ ] **Step 5: Commit**: `feat(platform): storage service — workspaces mirrored to S3 and hydrated on demand`.

### Task 4: Database backups, bucket marker, restore at start, blob clean-up

**Files:**
- Create: `packages/core/src/platform/storage/db-backups.ts`, `packages/core/src/platform/storage/blob-gc.ts`
- Modify: `packages/core/src/platform/main.ts` (start-up order), `storage-service.ts` (status fields, daily GC), `packages/core/src/platform/db.ts` only if a helper is needed for `VACUUM INTO`
- Test: `packages/core/test/platform-db-backups.test.ts`

**Interfaces:**
- `ensureBucketMarker(store, key: Buffer, now): Promise<'created' | 'ok'>`
  - Marker: `server.json = { schema: 'motion-studio/server@1', createdAt, check: seal('motion-studio-bucket') }`.
  - A marker that does not unseal throws `StorageMarkerError` (message: the bucket belongs to another server or `SECRET_KEY` differs; no write happens).
- `restoreDbIfMissing(store, dataDir, key): Promise<'present' | 'restored' | 'fresh'>`
  - Runs only when `<dataDir>/platform.sqlite` is absent.
  - Takes the backup named by `latest.json`: unseal, write to a temp file, `PRAGMA integrity_check` = `ok`, then rename into place.
- `class DbBackups`:
  - `constructor(store, db: PlatformDb, key, now)`
  - `backupNow(): Promise<{ key: string; at: number; size: number }>` — `VACUUM INTO` a temp file, seal, put, then update `latest.json`.
  - `prune(): Promise<number>` — keeps the newest 48, plus the newest per UTC day for 30 days.
- `gcBlobs(store, prefix: string, olderThanMs: number): Promise<number>`
  - Deletes the blobs that the unit's current manifest does not name **and** whose `lastModified` is older than 7 days.
  - Runs daily for every unit in the bucket.
- Start order in `startPlatformServer`, when storage is on:
  1. `ensureBucketMarker`;
  2. `restoreDbIfMissing`;
  3. `openPlatformDb`;
  4. everything else.
- Schedule:
  - hourly `backupNow` + `prune`;
  - `backupNow` on close, after the unit flush;
  - failures go to `status().backupError` and the error log;
  - a manual backup is audited `storage.backup`, scheduled ones are not.

- [ ] **Step 1: Failing tests.**
  - `empty disk restores the database` *(Review Focus 1)*:
    - start on dataDir A with storage, create a user and a workspace, close;
    - start on an empty dataDir B with the same store and key;
    - the user can sign in and the workspace lists.
  - Different `SECRET_KEY` on B *(Review Focus 5)* → start rejects with `StorageMarkerError`, and the store's keys are unchanged.
  - A fresh bucket → the marker is created, the result is `fresh`, and the server starts.
  - A local DB present → `present`, with no download.
  - A backup object stored sealed: its raw bytes do not contain `SQLite format 3`.
  - `prune` keeps 48 + dailies: fake clock over 40 days of hourly backups → expected count and the newest kept.
  - `gcBlobs`:
    - deletes an unreferenced blob older than 7 days;
    - keeps an unreferenced blob from 1 hour ago;
    - keeps a referenced old blob.
- [ ] **Step 2: Run** `pnpm vitest run packages/core/test/platform-db-backups.test.ts` → FAIL. **Step 3: Implement.** **Step 4: Run** it, plus `platform-main.test.ts` and `platform-storage-service.test.ts` → PASS; typecheck.
- [ ] **Step 5: Commit**: `feat(platform): sealed database backups, bucket marker and restore from an empty disk`.

### Task 5: Project import

**Files:**
- Create:
  - `packages/core/src/platform/project-import.ts`
  - `packages/core/src/platform/import-routes.ts`
  - `packages/web/src/platform/ImportProject.tsx`
- Modify:
  - `packages/core/src/platform/app.ts` (register under the workspace scope)
  - `route-policy.ts` only if platform routes need it
  - the web project list (next to "New project"; members and admins only)
  - `packages/shared/src/platform.ts`
  - i18n en/it
- Test: `packages/core/test/platform-import.test.ts`, `packages/web/test/platform-import.test.tsx`

**Interfaces:**
- `POST /api/w/:id/projects/import` (multipart, one `.zip`; role member or admin; viewer → 403 `role`) → 201 `ImportResult = { slug: string; name: string; renamed: boolean; droppedCodebases: number }`.
- Limits:
  - 2 GiB and 200,000 entries;
  - streamed to `<dataDir>/tmp/imports/`;
  - read with the existing `readZipDirectory` / `extractZip` into a staging folder on the same disk.
- Steps in `importProject(...)`:
  1. **Find the project root:** the zip root, or its single top-level folder. It must hold a `project.json` valid under `projectFileSchema` and a `.git` folder.
  2. **Check the repository:**
     - delete `.git/hooks/*`;
     - `inspectGitSafety(root)` must return null;
     - `git rev-parse HEAD` must succeed.
  3. **Remove caches:** delete the mirror-excluded caches (`node_modules/`, …).
  4. **Clear linked codebases:**
     - `linkedCodebases` paths are local to the user's computer, so they are cleared;
     - their number is returned as `droppedCodebases`;
     - then one commit, "Imported into the server" (en/it).
  5. **Pick the slug:** the root folder's name slugified (or the name in `project.json`).
     - Taken → the slug gets `-2`, `-3`… and the name gets ` (2)`, ` (3)`…;
     - `renamed: true`, plus a commit.
  6. **Place it:**
     - rename into `projects/<slug>`;
     - `integrity.setLastGood(dir, snapshotProtected(dir))`;
     - `storage.syncUnitNow(dir)` (awaited);
     - audit `project.imported`: target = slug, detail = `{ originalName, renamed, droppedCodebases, bytes }`.
  7. **On any refusal:** a `CodedError` 400/413/422 with a localized message (`import-not-a-project`, `import-unsafe-git`, `import-too-large`, `zip-…` reuse). Staging and the uploaded file are removed, and nothing is left in `projects/`.
- Local keys are never imported (spec §18): the local app kept them in the keychain or the config folder, never in the project. This step needs nothing beyond the clean-up above (plan call).

- [ ] **Step 1: Failing tests** (core). For each case, build the zip in the test from a project made with `WorkspaceStore.createProject` plus one commit.
  - Import → 201, the project lists in the workspace core, `git log` keeps both commits, the manifest is in the store, the audit has `project.imported`.
  - The same zip twice → the second is `<slug>-2` / `<name> (2)`, `renamed: true`.
  - `linkedCodebases` holding `/Users/x/code` → cleared, `droppedCodebases: 1`.
  - *(Review Focus 4)*, each → refused, and `projects/` is unchanged:
    - a zip with `../evil`;
    - a symlink entry;
    - `.git/config` with `core.fsmonitor`;
    - no `project.json`;
    - an invalid `project.json`;
    - no `.git`.
  - A hook file `.git/hooks/post-commit` → removed, not run (a marker file it would write is absent).
  - A viewer → 403.
  - **Web:** the button is shown to a member and hidden from a viewer; a successful upload adds the project to the list and shows "Imported as Copy (2)" when renamed; an error shows the server's message.
- [ ] **Step 2: Run** both test files → FAIL. **Step 3: Implement.** **Step 4: Run** them, plus `platform-codebases.test.ts` (zip reuse) → PASS; typecheck; i18n.
- [ ] **Step 5: Commit**: `feat(platform): import existing projects as a zip`.

### Task 6: Storage status in the Admin screen

**Files:**
- Modify:
  - `packages/core/src/platform/admin-routes.ts`
  - `packages/web/src/platform/ServerAdminScreen.tsx`
  - `packages/web/src/platform/platform.css`
  - i18n en/it
- Test: additions to `packages/core/test/platform-admin.test.ts` and `packages/web/test/platform-admin-screens.test.tsx`

**Interfaces:**
- `GET /api/admin/storage` → `StorageStatus` (server admin only). It never includes access or secret keys.
- `POST /api/admin/storage/backup` → `{ at, size }`, audited `storage.backup`; storage off → 409 `storage-off`.
- **Web card "Archivio S3 e backup":**
  - endpoint and bucket;
  - units in sync / pending / in error;
  - last sync and last error;
  - last backup (time, size) and backup error;
  - the button "Fai un backup ora".
  - Storage off → a red notice: "S3 non configurato: i file restano solo sul disco del server".
  - Pending for more than 10 minutes → amber notice with the oldest unsynced time.

- [ ] **Step 1: Failing tests.**
  - Admin GET returns status without `S3_SECRET_KEY` / access key (asserted on the serialized body).
  - A workspace admin → 403.
  - POST backup → a new object under `backups/db/`, plus an audit row.
  - Storage off → 409.
  - **Web:** the card renders the three states (off, ok, failing), and the button calls the route and refreshes.
- [ ] **Step 2–4:** RED, implement, GREEN; typecheck; i18n.
- [ ] **Step 5: Commit**: `feat(web): S3 storage and backup status for server admins`.

### Task 7: Phase acceptance and documentation

**Files:**
- Create:
  - `packages/core/test/platform-storage-e2e.test.ts` (the MinIO half is skipped without `MS_TEST_S3_ENDPOINT`)
  - `scripts/s3-smoke.ts` (`pnpm s3:smoke`: reads `S3_*` from `.env`, then put / get / list / delete under `smoke/<random>/`, then removes what it wrote)
- Modify:
  - `CONTRIBUTING.md` (S3 variables, `S3_PATH_STYLE`, MinIO for development via `scripts/minio-test.sh`, the `pnpm s3:smoke` command, start-up restore, and the shutdown grace of ≥ 60 s for phase 8's compose)
  - `docs/decisions-log.md` (entries from 2039: every plan call above, plus the rulings made during execution)

- [ ] **Step 1: End-to-end test**, on MinIO and on `MemoryObjectStore`.
  - **On dataDir A:**
    - start the platform, create an admin, a workspace and a project;
    - make a version commit;
    - write a 5 MB file under `creatives/x/outputs/v1/`;
    - import a zip;
    - close.
  - **On an empty dataDir B** (same bucket, same key): start, sign in, open the workspace. Then:
    - both projects list;
    - `git log` matches;
    - the outputs file is byte-identical;
    - the audit rows from A are present.
- [ ] **Step 2: Full suite.** `pnpm test` → all green, apart from the known load-flaky tests, which must each pass when run alone. Then `pnpm typecheck`, and `scripts/minio-test.sh up && MS_TEST_S3_ENDPOINT=http://127.0.0.1:9100 pnpm vitest run packages/core/test/platform-s3-contract.test.ts packages/core/test/platform-storage-e2e.test.ts` → PASS.
- [ ] **Step 3: Hetzner smoke.** If `.env` has the `S3_*` values, run `pnpm s3:smoke` → PASS, and record the output (without secrets) in the ledger. Otherwise, record "Hetzner smoke pending: no credentials yet" as a known limit in `CONTRIBUTING.md` and the decisions log.
- [ ] **Step 4: Live check.**
  - **First run:** `pnpm platform:dev` with MinIO and a fresh `DATA_DIR`; create a project in the browser.
  - **Restart:** stop the server, delete `DATA_DIR`, start again.
  - **Check:** the project is back and the Admin card shows "backup" and "in sync".
- [ ] **Step 5: Commit**: `docs: phase 3 storage — operator guide and decisions`.
