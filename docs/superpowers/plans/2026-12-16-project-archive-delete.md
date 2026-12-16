# Archive and delete a project (server) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Workspace admins can archive, unarchive and delete (send to a 30-day Cestino) a project. The superadmin restores or permanently deletes it from `/admin`.

**Architecture:**
- **Core:** the core keeps `archivedAt` in `project.json` (archive works in the desktop too).
- **Delete:** a core route checks that the project is idle and calls a platform hook (`ServerDeps.projectRemoval`). The hook:
  1. removes the project's unit from the bucket,
  2. moves the folder to the server trash,
  3. re-keys the project's database rows to a deletion record.
- **Cestino:** platform admin routes list, restore and purge those records.

**Tech Stack:** TypeScript, Fastify, better-sqlite3 (platform DB), React (packages/web), vitest.

**Spec:** `docs/superpowers/specs/2026-12-16-project-archive-delete-design.md` (approved 2026-12-16).

## Global Constraints

- **Who:**
  - archive, unarchive and delete: `workspace-admin` in `ROUTE_POLICY`; the server admin passes as always;
  - Cestino list, restore and purge: server admin only, under `/api/admin`.
- **Strings:** every user-facing string goes in both `packages/shared/src/i18n/it.ts` and `en.ts`. The Italian labels are
  exactly:
  - «Archivia», «Ripristina», «Elimina», «Elimina definitivamente», «Cestino»;
  - «Progetti archiviati»;
  - «N archiviati» (pattern of `archivedCount`).
- **Without a trash** (desktop, tests: no `projectRemoval` hook), delete answers 409 `trash-unavailable`, like creatives.
- **Busy:** delete is refused with 409 `project-busy` and the reason while:
  - any job of the project is `queued` or `running`, or
  - a plugin sync of the project is in flight.
- **Bucket first:** the bucket manifest goes before the folder moves.
  - If the bucket step fails, nothing moves and the delete fails.
  - If the move fails, the unit is marked dirty and the delete fails.
- **Re-keyed rows:** a deleted project's rows in `review_links`, `creative_locks`, `agent_runs` and `workspace_usage` are
  re-keyed to `~trash:<recordId>`. That is never a valid slug.
- **Review links:** they become `status = 'disabled'` on delete and stay disabled on restore.
- **Restore:**
  - uses the original slug, or the first free `<slug>-<n>` (n from 2);
  - clears `archivedAt`, committed;
  - keeps the name unchanged;
  - is not offered when the workspace no longer exists.
- **Permanent delete:**
  - the body must carry `{ name }`, equal to the project's name, else 400 `name-mismatch`;
  - it removes the trash folder, the record, and the re-keyed `review_links` (with their cascades and published review
    media) and `creative_locks`;
  - `agent_runs` and `workspace_usage` stay.
- **Expiry:** a record expires 30 days after deletion, by the same whole-day rule as `purgeTrash` (`TRASH_MAX_AGE_MS`).
- **Audit actions:** `project.deleted`, `project.restored`, `project.purged`. Archive and unarchive are audited by the
  existing `auditWhenAnswered`.

## Review Focus

1. A new project created with a deleted project's name must show no old review links, locks or cost rows (Task 4 test
   `new project with the same slug inherits nothing`).
2. A delete that races a plugin sync or a just-queued render must be refused, never half-done (Task 2 tests).
3. A server restart after a delete must not bring the project back from the bucket (Task 3 test
   `hydrateWorkspace does not restore a forgotten project`).
4. Restoring when the slug is taken must land on `<slug>-2` and re-key the rows to it (Task 4 test).
5. A member or viewer must never see «Elimina» or reach the routes; a workspace admin must never see the Cestino
   (Task 5 policy tests, Task 6 and 7 UI tests).

---

### Task 1: Archive and unarchive in the core

**Files:**
- Modify: `packages/shared/src/schemas.ts` (projectFileSchema)
- Modify: `packages/core/src/workspace-store.ts` (updateProject)
- Modify: `packages/core/src/server/app.ts` (project routes)
- Modify: `packages/core/src/platform/route-policy.ts`
- Modify: `packages/shared/src/i18n/{it,en}.ts` (commit messages)
- Test: `packages/core/test/workspace-store.test.ts`, `packages/core/test/server.test.ts`, the route-policy test

**Interfaces:**
- Produces: `ProjectFile.archivedAt?: string` (ISO datetime).
- Produces: `POST /api/projects/:slug/archive` and `POST /api/projects/:slug/unarchive`. Each answers `ProjectDetail` and
  broadcasts `{ type: 'project', project: slug }`.
- Produces: `GET /api/projects` still lists archived projects, with `archivedAt` in `project`; the UI filters them.

- [ ] **Step 1: Failing tests.**
  - `archive sets archivedAt and commits`: after `POST …/archive`, `GET /api/projects/:slug` has `project.archivedAt` as an
    ISO string, and `git log -1 --format=%s` in the project equals `t().jobs.projectArchivedCommit({ name })`.
  - `unarchive clears it`: the value is absent and there is a commit `projectUnarchivedCommit`.
  - `archive of an archived project is a no-op 200` (no new commit).
  - Route-policy test: both routes map to `'workspace-admin'`.
- [ ] **Step 2:** Run `pnpm --filter @motion-studio/core test -- workspace-store server route-policy`. Expected: FAIL.
- [ ] **Step 3:** Implement:
  - add `archivedAt: z.iso.datetime().optional()` to `projectFileSchema`;
  - `updateProject` accepts `archivedAt?: string | null` (null removes it) and an optional commit message;
  - add the routes;
  - add the policy entries;
  - add the two commit strings.
- [ ] **Step 4:** Run the same tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): archive and unarchive a project`.

### Task 2: The delete route in the core

**Files:**
- Create: `packages/core/src/project-removal.ts`
- Modify: `packages/core/src/server/app.ts` (ServerDeps + route)
- Modify: `packages/core/src/creatives/local-sync.ts`
- Modify: `packages/core/src/platform/route-policy.ts`
- Modify: i18n
- Test: `packages/core/test/project-removal.test.ts`

**Interfaces:**
- Produces, in `project-removal.ts`:
  - `projectBusy(jobs: readonly JobSummary[], root: string, slug: string): boolean`. It is true when a `queued` or
    `running` job's key has `jobRootTag(root)` and `slug` as its 2nd and 3rd `:`-fields.
  - `export interface ProjectRemovalHook { remove(input: { slug: string; name: string; projectDir: string; actor: ServerActor | null }): Promise<{ recordId: string }> }`,
    using the actor type the core already passes to `onExportDone`.
- Produces: `ServerDeps.projectRemoval?: ProjectRemovalHook`.
- Produces: `LocalSyncService.isSyncing(projectDir: string): boolean`. It is true from the start of `sync()` to its end,
  dry runs included.
- Produces: `DELETE /api/projects/:slug`, answering `{ recordId }`.
  - Order: 404 if the project is unknown; 409 `trash-unavailable` without the hook; 409 `project-busy` (string
    `projectBusy`) if busy or syncing.
  - Then, inside `git.exclusive(projectDir)`, re-check busy and call the hook.
  - Then `side.forget` for each of its creatives (best effort) and broadcast `{ type: 'project', project: slug }`.
  - Policy: `'DELETE /api/projects/:slug': 'workspace-admin'`.

- [ ] **Step 1: Failing tests.**
  - `projectBusy` is true for `creative:<tag>:foo:bar` running and `brief:<tag>:foo` queued. It is false for `foo-2`, for
    another root and for `done` jobs.
  - Route without the hook: 409 `trash-unavailable`.
  - With a fake hook: 200 `{ recordId }`, the hook got slug, name and dir, and an event was broadcast.
  - With a running render in the queue: 409 `project-busy` and the hook not called.
  - With `isSyncing` true: 409 `project-busy`.
  - Policy entry present.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement as in Interfaces. Add the `projectBusy` and `projectSyncing` strings (it and en). Reuse
  `trashUnavailable` / `trashUnsupported` for the 409.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): delete a project through the platform's trash hook`.

### Task 3: The bucket forgets a project

**Files:**
- Modify: `packages/core/src/platform/storage/storage-service.ts`
- Test: the storage-service test file (`packages/core/test/storage-service*.test.ts`)

**Interfaces:**
- Produces: `StorageService.forgetProject(ws: string, slug: string): Promise<void>`. It:
  - waits for any running snapshot of that unit;
  - cancels its debounce and retry;
  - deletes `workspaces/<ws>/projects/<slug>/manifest.json` from the store;
  - removes the basis file;
  - drops the unit from `units`;
  - throws if the store delete fails.

  Blobs are left to `gcAll`. With storage off it is a no-op.
- Produces: `StorageService.markDirty(path)`, already existing, which Task 4 uses after a restore.

- [ ] **Step 1: Failing tests.**
  - `forgetProject removes the manifest and the basis`.
  - `hydrateWorkspace does not restore a forgotten project`: snapshot the project, forget it, remove its folder, hydrate;
    the folder stays absent.
  - `a pending change of the forgotten unit is not snapshotted`: markDirty, then forget, then advance timers; no manifest
    is written.
  - `the store delete failing rejects`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): the bucket mirror forgets a deleted project`.

### Task 4: ProjectTrash — records, re-keying, restore, purge

**Files:**
- Modify: `packages/core/src/platform/db.ts` (migration 11)
- Modify: `packages/core/src/platform/server-trash.ts`
- Create: `packages/core/src/platform/project-trash.ts`
- Test: `packages/core/test/project-trash.test.ts`, the server-trash test

**Interfaces:**
- Produces: migration `11` with:
  `CREATE TABLE project_trash (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, slug TEXT NOT NULL, name TEXT NOT NULL, folder TEXT NOT NULL, size_bytes INTEGER, deleted_by TEXT, deleted_at INTEGER NOT NULL)`
- Produces: `serverTrashMove(dataDir, ws, absPath, now?, ops?): Promise<string>`, which returns the dated folder. `serverTrash`
  becomes a wrapper around it.
- Produces: `export interface TrashedProject { id; workspaceId; workspaceName: string | null; slug; name; deletedBy: string | null; deletedAt: number; expiresAt: number; sizeBytes: number | null }`
- Produces: `class ProjectTrash` with
  `constructor(deps: { db; dataDir: string; storage: Pick<StorageService,'forgetProject'|'markDirty'> | null; git: Git; now?: () => Date })`:
  - `remove(ws, slug, name, projectDir, actorLabel): Promise<string>`, which returns the record id. Order:
    1. `forgetProject`;
    2. measure the size;
    3. `serverTrashMove`; on failure, `markDirty(projectDir)` and rethrow;
    4. one transaction: insert the record, re-key the 4 tables to `~trash:<id>`, set `review_links.status = 'disabled'`.
  - `list(): TrashedProject[]`, newest first.
  - `restore(id): Promise<{ ws: string; slug: string }>`:
    - 404 if the record is unknown;
    - 409 `workspace-gone` if the workspace is gone;
    - picks a free slug and moves the folder back into `<dataDir>/workspaces/<ws>/projects/<slug>`;
    - clears `archivedAt` and commits (`projectRestoredCommit`) with `git`;
    - re-keys the rows to the slug and deletes the record, in one transaction;
    - `markDirty`.
  - `purge(id, name): Promise<void>`: 400 `name-mismatch` unless `name === record.name`. It removes the folder, deletes the
    re-keyed `review_links` (and their review media, as the review store removes a link's) and `creative_locks`, and
    deletes the record.
  - `purgeExpired(): Promise<number>`: calls `purge` without the name check for every record past `expiresAt`.

- [ ] **Step 1: Failing tests** (temp dataDir, real DB, fake storage):
  - `remove moves the folder, records it, and re-keys the four tables`.
  - `new project with the same slug inherits nothing`: after remove, querying any of the 4 tables by `(ws, slug)` returns
    0 rows.
  - `the bucket failing leaves the folder in place and no record`.
  - `the move failing marks the unit dirty and leaves no record`.
  - `restore brings it back under its slug, un-archived, links still disabled`.
  - `restore when the slug is taken uses slug-2 and re-keys the rows to it`.
  - `restore of a deleted workspace is 409 workspace-gone`.
  - `purge needs the exact name`.
  - `purge removes folder, record, links and locks but keeps agent_runs and usage`.
  - `purgeExpired removes only records 30+ whole days old`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): the projects' Cestino (records, restore, permanent delete)`.

### Task 5: Wiring and the admin routes

**Files:**
- Modify: `packages/core/src/platform/workspace-host.ts` (pass `projectRemoval`)
- Modify: `packages/core/src/platform/app.ts`
- Create: `packages/core/src/platform/trash-routes.ts`
- Modify: `packages/core/src/platform/main.ts` (sweep: `purgeExpired` before `purgeTrash`)
- Modify: i18n
- Test: `packages/core/test/platform-trash-routes.test.ts`

**Interfaces:**
- Produces:
  - `GET /api/admin/trash` → `TrashedProject[]`;
  - `POST /api/admin/trash/:id/restore` → `{ workspaceId, slug }`;
  - `DELETE /api/admin/trash/:id` with body `{ name }` → 204.
  - The routes are registered in the `/api/admin` scope, so only the server admin reaches them; follow how
    `registerAdminRoutes` guards.
- The hook in workspace-host calls `ProjectTrash.remove` with the actor's label and audits `project.deleted`
  (target `slug`, details `{ recordId, name }`).
- Restore audits `project.restored` (details `{ slug }`, with the new slug) and broadcasts `{ type: 'project' }` to the
  workspace.
- Purge audits `project.purged`.

- [ ] **Step 1: Failing tests.**
  - A workspace admin deletes through `/api/w/<id>/api/projects/<slug>` (or the forwarded path the existing platform tests
    use): 200, then the project is absent from the list and present in `GET /api/admin/trash` for the server admin.
  - A member gets 403. A workspace admin calling `GET /api/admin/trash` gets 403.
  - Restore puts it back in the list.
  - `DELETE` with the wrong name is 400; with the right name it is 204 and the list is empty.
  - The audit has the three actions.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the core suite: `pnpm --filter @motion-studio/core test`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat(platform): wire project deletion and the admin Cestino routes`.

### Task 6: Web — archive and delete in the projects screen

**Files:**
- Modify: `packages/web/src/api.ts`
- Modify: `packages/web/src/screens/Projects.tsx` (and `projects.css`)
- Modify: i18n
- Test: `packages/web/test/projects-archive.test.tsx`

**Interfaces:**
- Consumes: Task 1 and 2 routes.
- Produces: `api.archiveProject(slug)`, `api.unarchiveProject(slug)`, `api.deleteProject(slug)`.

**Behaviour:**
- **Who sees what:**
  - each project card gets a menu with «Archivia» and «Elimina» for role `'admin'` or `'server-admin'`;
  - with no role (desktop), the menu shows «Archivia» only;
  - members and viewers get no menu.
- **The list:** archived projects are hidden from the grid. A «N archiviati» button opens «Progetti archiviati», built like
  `ArchivedCreatives`: rows with «Ripristina» and «Elimina», where Elimina only shows for admins. Members see the rows
  without actions.
- **The delete dialog:** it names the project and says, in Italian:
  > Il progetto sparisce per tutti e i link di revisione smettono di funzionare. Il superadmin può recuperarlo per 30 giorni.

  It has the buttons «Annulla» and «Elimina». A 409 shows its message inside the dialog.

- [ ] **Step 1: Failing tests** (mock api, RoleProvider):
  - Admin: the menu has both items.
  - Member: no menu.
  - No role: only Archivia.
  - Archived hidden, and the counter shows 1.
  - Delete calls `api.deleteProject` after the confirmation, and the 409 message is shown.
- [ ] **Step 2:** Run `pnpm --filter @motion-studio/web test -- projects-archive`. Expected: FAIL.
- [ ] **Step 3:** Implement with the existing components: the creatives' archived list, RowMenu-style `NavItem` menu,
  Dialog.
- [ ] **Step 4:** Run. Expected: PASS. Also run `pnpm --filter @motion-studio/web typecheck`.
- [ ] **Step 5: Commit** `feat(web): archive and delete a project`.

### Task 7: Web — the Cestino section in /admin

**Files:**
- Modify: `packages/web/src/routes.ts` (`AdminSection` gets `'trash'`, last in `ADMIN_SECTIONS`)
- Modify: `packages/web/src/platform/admin/AdminNav.tsx`
- Create: `packages/web/src/platform/admin/TrashSection.tsx`
- Modify: the platform api client used by the other admin sections
- Modify: i18n
- Test: `packages/web/test/admin-trash.test.tsx`; update `server-admin-layout.test.tsx` if it lists the sections.

**Behaviour:**
- The section follows the layout of the other admin sections.
- Each row shows: name, workspace, «eliminato da X», the date, «N giorni rimasti», and the size.
- The row menu has «Ripristina» and «Elimina definitivamente».
  - Ripristina is disabled, with the reason, when `workspaceName` is null.
  - Ripristina confirms, then shows the resulting slug if it changed.
- «Elimina definitivamente» opens a dialog where the user types the name. The button stays disabled until the name
  matches.
- Empty state: «Il cestino è vuoto».

- [ ] **Step 1: Failing tests:**
  - rows render;
  - restore calls the api;
  - the permanent delete button stays disabled until the exact name is typed;
  - empty state.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the web suite and typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): the Cestino in the server administration`.
- [ ] **Step 6:** Add a decisions-log entry to `docs/decisions-log.md` (archive and delete of projects, the calls from the
  spec), and a paragraph to `docs/self-hosting.md` and `self-hosting.it.md` on the Cestino. Commit
  `docs: projects' archive, delete and Cestino`.
