# Archive and delete a project (server) — design

Date: 2026-12-16. Status: draft for approval.

## Why

Motion Studio runs as a multi-user server (motionstudio.thecove.it). Today a project can't be removed from the server at all:
there is no action in the interface and no route in the core. The one test project removed so far was removed by hand from
the database, the disk and the bucket. People need to tidy their workspaces themselves, with a safety net against mistakes.

## What the user decided

- **Two steps, like the creatives:**
  - «Archivia» hides a project.
  - «Elimina» sends it to the server's **Cestino**, where it stays **30 days**.
- **Archive, restore from the archive, and delete** (send to the Cestino) are done by the workspace's **admins**. Members
  see the archived projects but can't act on them. The server admin can do everything.
- **The Cestino is handled only by the superadmin** (the server admin), from the website, in the `/admin` page:
  - «Ripristina» brings a deleted project back into its workspace;
  - «Elimina definitivamente» removes it for good.
  - Nobody else sees the Cestino.

## Goals

- An admin of a workspace can archive a project, take it back from the archive, and delete it, from the web app.
- A deleted project vanishes for everybody at once, and nothing of it keeps working:
  - client review links stop answering;
  - the local plugin can't sync it;
  - it is never rebuilt from the bucket.
- For 30 days the superadmin can restore it whole: files, Git history, creatives, versions and review history.
- After 30 days, or on «Elimina definitivamente», it is gone from the disk, the bucket and the database.
- Every action is in the audit log.

## Non-goals

- A Cestino for single creatives in `/admin`. Deleted creatives already go to the same server trash, but they get no screen
  here.
- Deleting a project in the desktop app's local mode. There is no trash there, so the desktop shows only «Archivia».
- Renaming projects.
- Moving a project to another workspace.

## Anti-goals (a failure even if it "works")

- **A deleted project that comes back by itself.** The mirror restores a project folder that is missing on disk, so the
  bucket must stop listing it.
- **A new project with the same name inheriting the deleted one's data:** review links, rounds, notes, locks, sessions.
- **Deleting a project while work on it is running**, which leaves half-written files or a job writing into the trash.
- **Permanent removal in one click.** Every irreversible step asks for confirmation; permanent deletion asks the user to
  type the project's name.

## Behaviour

### Archive (workspace admin)

- `project.json` gets `archivedAt`, committed in the project's repository like any `project.json` change. Nothing else
  changes: jobs, links and files are untouched.
- The projects screen hides archived projects. A «N archiviati» button opens the «Progetti archiviati» list, which mirrors
  «Creatività archiviate». Each row has «Ripristina» and «Elimina» for admins; members see the list only.
- An archived project can't be opened from the list. Opening it by URL still works, read as usual. That is the builder's
  call; the simplest consistent choice is fine.
- «Ripristina» from the archive clears `archivedAt`.

### Delete (workspace admin, from the archive or from the project's menu)

1. Confirmation dialog: the project's name, what happens (it disappears for everybody, client links stop working, the
   superadmin can recover it for 30 days), and the button «Elimina».
2. **Refused (409, with the reason)** while any job of the project is queued or running: agent turns, renders, brand
   analysis, imports, plugin sync.
3. Under the project's lock:
   - **Review links:** the project's links are disabled and the database rows (locks, review data) are detached from the
     slug, so a new project with the same slug sees none of them.
   - **Locks:** the creative locks are released.
   - **Folder:** the folder moves to the server trash (`serverTrash`, `<dataDir>/trash/<ws>/<date>-<hex>/<slug>`).
   - **Bucket:** the project's unit is removed from the bucket, so it is never restored. Its manifest goes, and the blobs
     are left to the daily blob GC.
4. A database record of the deletion is kept: workspace, slug, name, who, when, the trash path, the size.
5. Broadcast, so open screens drop the project, and an audit entry.

### Cestino in `/admin` (superadmin only)

- A new section «Cestino» in the admin navigation lists the deleted projects of every workspace, newest first:
  - the name and the workspace;
  - who deleted it and when;
  - the days left;
  - the size.
- **«Ripristina»:** the folder moves back into its workspace, the bucket mirror snapshots it again, and the database rows
  are re-attached.
  - If the slug is now taken by another project, it is restored under the next free slug (`name-2`) and the dialog says so.
  - Review links come back **disabled**; the team reopens them if wanted.
  - If the workspace no longer exists, «Ripristina» is not offered.
- **«Elimina definitivamente»:** asks the user to type the project's name. It removes the trash folder and the detached
  database rows; the bucket was already cleaned.
- The existing 30-day purge also removes the records and rows of the projects it purges.

## Constraints

- Italian and English strings in the existing i18n. Use the app's existing components: RowMenu, NameDialog-style
  confirmation, and the admin section layout from the redesign on 2026-12-15.
- Server routes go through the route policy:
  - archive, unarchive and delete need workspace-admin;
  - the trash list, restore and purge need server-admin.
- The core without a trash (desktop and tests) refuses delete, as it does for creatives (`noTrash`).

## Approaches considered

1. **Chosen: mirror the creatives' archive/delete on the server trash and add a small database record per deleted project.**
   It reuses `serverTrash`, the purge and the UI patterns. The trash on disk is not in the bucket, so a lost disk loses the
   Cestino. That is accepted.
2. **Keep the bucket copy as the trash** (mark the unit deleted instead of removing it). It survives a lost disk but needs a
   tombstone in the mirror's restore logic and doubles the storage held for 30 days. Rejected as heavier.
3. **Permanent deletion only.** Rejected by the user.

## Left to the builder

- Exact route names and payloads.
- Table or column names.
- How the database rows are "detached" (re-keyed to the trash record, or moved).
- Where the delete entry sits in the project's UI.
- Test layout.

## Calls made after the builder check (author's calls, open to correction)

1. **Rows detached on delete.** Four tables keep project data: `review_links` (with its rounds, notes, replies and views),
   `creative_locks`, `agent_runs` and `workspace_usage`.
   - On delete, all four are re-keyed to the deletion record. A new project with the same slug inherits nothing, and the
     workspace's totals don't change.
   - Restore re-keys them to the restored slug.
   - Permanent deletion removes the review and lock rows.
   - `agent_runs` and `workspace_usage` are cost history, so they stay under the deletion record's id.
2. **Busy check.** Delete is refused while the queue has a queued or running job of the project, **or** while the project's
   sync lock is held (`sync-routes`' lock).
3. **Bucket order.** No mirror step may bring the project back.
   - Under the project's lock, the unit's manifest is removed from the bucket first, together with its basis file and its
     in-memory unit state. Then the folder moves to the trash.
   - If the move fails, the unit is marked dirty, so the next snapshot writes the manifest again, and the delete is reported
     as failed.
   - If the bucket removal fails, nothing has moved and the delete is refused.
   - Restore marks the unit dirty, and a full snapshot re-uploads what the GC removed. With no basis file the unit counts as
     new.
4. **Record ↔ folder.** The deletion record stores the dated trash folder. The purge works from the records: an expired
   record's folder and rows are removed. Folders without a record keep the current date rule (deleted creatives).
5. **Restored state.**
   - The project comes back exactly as it was, but un-archived, so it is visible again.
   - Its name is unchanged even when the slug becomes `name-2`.
   - Its creatives keep their own archived state.
