# Server administration redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild `/admin` (and `#/admin` inside a workspace) on the settings shell: a section nav on the left, rows,
dialogs and "⋯" menus. It keeps every action and check it has today.

**Architecture:**
- `ServerAdminScreen.tsx` becomes a `.ms-settings` page: a `.ms-set-nav` of `AdminSection`s and a `SectionMain`. Each
  section is its own component in `packages/web/src/platform/admin/`.
- The routes gain a section in the hash.
- The standalone `AdminPage` top bar takes the app's look: the mark, the crumb «Amministrazione» and an account menu.
- No server change.

**Tech Stack:** React 19, TS strict, Vite, vitest with Testing Library (jsdom), and the real-Chrome layout tests of `packages/web/test/*-layout.test.tsx`.

**Spec:** docs/superpowers/specs/2026-12-15-server-admin-redesign-design.md

## Global Constraints
- No new server behaviour, routes, data or permissions; every `call(...)` URL, method and body stays as today in `ServerAdminScreen.tsx`.
- Every action keeps an accessible name with its subject (`aria-label`), e.g. visible «Rinomina», name «Rinomina Stubwise» (`p.admin.claude.rename({ name })`), so existing tests' `getByRole('button', { name })` queries keep working or change only where a control moved into a menu/dialog.
- Token fields stay `type="password" autoComplete="new-password" spellCheck={false}` and are emptied after sending; nothing returns a secret.
- Disable user, revoke admin, reset 2FA, delete a Claude account, remove a Whisper model keep their `useConfirm` confirmation.
- Reuse `Row`, `Head`, `SectionMain` (`packages/web/src/screens/common.tsx`), `Card`, `Modal`, `Popover`, `Button`, `Pill`, `Toggle`, `Select`, `Input`, `Icon`, `NavItem` styles (`.ms-navitem`), `.ms-set-*` and `.ms-stepper` styles. New CSS goes in `packages/web/src/platform/platform.css` under an `.ms-admin-` prefix, only where no existing class fits.
- New strings in both `packages/shared/src/i18n/it.ts` and `en.ts` under `web.platform.admin`.
- Layout holds at 1024 × 700 and 1440 × 900, light and dark.

## Review Focus
- A server with no workspace yet (fresh install): the Workspaces section must offer «Nuovo workspace» and the Claude accounts order card must not crash on an empty list.
- A Claude account token refused by the server (`claude-token-invalid`): the dialog stays open and shows the server's reason; the token field is empty.
- Admin acting on themselves: disabling yourself or revoking your own admin is refused by the server today; the menu must show the server's error, not swallow it.
- Unknown section in the hash (`/admin#/nope`): falls back to Utenti, no blank page.
- Long names (workspace or account of 60 characters) at 1024 px: rows wrap or ellipsize, nothing overflows.

---

### Task 1: Sections in the address

**Files:**
- Modify: `packages/web/src/routes.ts` (the `admin` route and `href`)
- Modify: `packages/web/src/platform/PlatformApp.tsx` (standalone `/admin` hash → section)
- Test: `packages/web/test/routes.test.ts` (or the file that tests `parseRoute`; add there)

**Interfaces:**
- Produces: `export type AdminSection = 'users' | 'workspaces' | 'claude' | 'queue' | 'security' | 'server';` and `export const ADMIN_SECTIONS: readonly AdminSection[]` in `routes.ts`, in that order.
- Produces: route `{ name: 'admin'; section: AdminSection }`. Inside a workspace, `#/admin` resolves to `users` and
  `#/admin/<s>` to `<s>`. An unknown section falls back to `users`. `#/admin/audit` stays `admin-audit`.
- Produces: `adminSectionOfStandaloneHash(hash: string): AdminSection | 'audit' | 'account'` in `PlatformApp.tsx` (or
  `routes.ts`). `#/`, `''` and unknown values map to `'users'`, `#/audit` to `'audit'`, `#/account` to `'account'`, and
  `#/<s>` to `<s>`.
- Produces: `useAdminHref(): (s: AdminSection | 'audit') => string` in `ServerAdminScreen.tsx`. It returns `#/<s>` outside a workspace and `#/admin/<s>` inside one (replaces `useAdminLinks`).

- [ ] **Step 1: Failing tests:** `parseRoute('#/admin')` equals `{ name: 'admin', section: 'users' }`;
  `parseRoute('#/admin/claude')` equals `{ name: 'admin', section: 'claude' }`; `parseRoute('#/admin/nope')` falls back
  to `users`; `parseRoute('#/admin/audit')` equals `{ name: 'admin-audit' }`; the standalone mapper maps `'#/queue'` to
  `'queue'`, `'#/'` to `'users'` and `'#/audit'` to `'audit'`.
- [ ] **Step 2:** Run `pnpm vitest run packages/web/test/routes.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. App.tsx `case 'admin'` passes `route.section` to `<ServerAdminScreen section={…} />`. PlatformApp passes the mapped section.
- [ ] **Step 4:** Run again. Expected: PASS. Then `pnpm --filter @motion-studio/web typecheck`.
- [ ] **Step 5:** Commit `feat(web): the administration's sections have their own address`.

### Task 2: The shell: nav, head, top bar

**Files:**
- Modify: `packages/web/src/platform/ServerAdminScreen.tsx`
- Create: `packages/web/src/platform/admin/AdminNav.tsx`
- Modify: `packages/web/src/platform/PlatformApp.tsx` (`AdminPage`)
- Modify: `packages/shared/src/i18n/it.ts`, `en.ts`
- Test: `packages/web/test/platform-admin-screens.test.tsx`

**Interfaces:**
- Consumes: `AdminSection`, `ADMIN_SECTIONS`, `useAdminHref` (Task 1).
- Produces: `ServerAdminScreen({ section }: { section: AdminSection })`. It renders
  `<div className="ms-settings"><AdminNav …/><SectionMain section={section}>{…}</SectionMain></div>`.
- Produces: the section components `UsersSection`, `WorkspacesSection`, `ClaudeSection`, `QueueSection`,
  `SecuritySection` and `ServerSection`, exported from `packages/web/src/platform/admin/*.tsx`. Each opens with
  `<Head title sub>{headActions}</Head>`. In this task they hold today's content unchanged; Tasks 3–5 rework them.
- The nav:
  - cap «Server»;
  - one `.ms-navitem` per section, with a link at the bottom to «Registro attività» (`useAdminHref()('audit')`);
  - `ServerSection`'s entry carries `.ms-set-dot`, `ms-warn` when any of: isolation off, storage not configured or held, `failing > 0`.
- Strings: `web.platform.admin.nav.{users, workspaces, claude, queue, security, server, audit}` and
  `web.platform.admin.subs.<section>`, one sentence each. Italian:
  - nav: «Utenti», «Workspace», «Account Claude», «Coda», «Sicurezza», «Stato del server», «Registro attività»;
  - subs, your call.
- Standalone top bar (`AdminPage`):
  - the app's mark (reuse `Logo` from `shell/TopBars.tsx`, exported), then `/ Amministrazione`;
  - on the right, an avatar button that opens a `Popover` menu with «Il mio account» (`#/account`), «Torna ai tuoi workspace» (`/`, only when `hasWorkspaces`) and «Esci»;
  - on `#/account` the crumb links back to the administration;
  - the old `<p>` link above the content goes.

- [ ] **Step 1: Failing tests** in `platform-admin-screens.test.tsx` ("admin" and "administration outside any workspace"):
  - the nav lists the six sections, and the current one has `aria-current="page"`;
  - clicking «Account Claude» navigates to `#/claude` (standalone);
  - the top bar menu holds «Il mio account» and «Esci»;
  - the Server status entry shows the warn dot when `/api/admin/agents` answers isolation off.
- [ ] **Step 2:** Run `pnpm vitest run packages/web/test/platform-admin-screens.test.tsx`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement. Existing admin tests navigate to the section they test (set `location.hash` before render).
- [ ] **Step 4:** Run the admin, Claude accounts and menu tests. Expected: PASS. Then run typecheck.
- [ ] **Step 5:** Commit `feat(web): the administration on the settings shell, with its own top bar`.

### Task 3: Users and Workspaces as rows, dialogs and menus

**Files:**
- Modify: `packages/web/src/platform/admin/UsersSection.tsx`, `WorkspacesSection.tsx`
- Create: `packages/web/src/platform/admin/RowMenu.tsx`. It is a "⋯" `Button` (aria-label
  `p.admin.actionsFor({ name })`) that opens a `Popover` with a list of `{ label, ariaLabel, danger?, onSelect }`. It closes on select and on Esc.
- Test: `packages/web/test/platform-admin-screens.test.tsx`

**Interfaces:**
- Consumes: `InviteForm` from `common.tsx`, unchanged, rendered inside a `Modal` opened by the head button «Invita»
  (`p.admin.invite`). The extra fields (make admin, workspace, role) move with it.
- Users: one `Card` with one `Row` per user.
  - The title is the name, and `sub` is the email plus pills (Amministratore, Disattivato, 2FA on/off).
  - The control is a `RowMenu` with disable or enable, grant or revoke admin, and reset 2FA (only when `totpEnabled`).
  - Each item keeps today's aria-label strings (`p.admin.disable({ name })`…) and its `useConfirm` question.
- Workspaces: one `Card` with one `Row` per workspace.
  - The control is an «Apri membri» `Button` (aria-label `p.admin.openMembers({ name })`) plus a `RowMenu` with «Rinomina…».
  - «Rinomina…» opens a `Modal` with the name `Input` and «Salva» (aria-label `p.admin.rename({ name })`).
  - The head button «Nuovo workspace» opens a `Modal` with the name and «Crea workspace». After creating it calls `refresh()` as today.
  - With an empty list the card shows `Empty` with the same button.

- [ ] **Step 1: Failing tests:**
  - (a) «disables a user, resets 2FA, and refuses on yourself» is rewritten to open the user's «⋯» menu; the same calls and confirmations; the server's refusal text is shown.
  - (b) «invites a user and creates and renames a workspace» works through the dialogs and makes the same calls.
  - (c) A fresh server: `/api/admin/workspaces` answers `[]`, so the Workspaces section shows «Nuovo workspace», and creating sends `POST /api/admin/workspaces`.
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the file. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): users and workspaces as rows, with their actions in a menu and dialogs`.

### Task 4: Claude accounts

**Files:**
- Modify: `packages/web/src/platform/admin/ClaudeSection.tsx`
- Test: `packages/web/test/platform-claude-accounts.test.tsx`

**Interfaces:**
- Accounts card: one `Row` per account.
  - Title: the label.
  - `sub`: kind pill, `ClaudeStatus`, «N in corso» when running, and «Usato da: Farmakom, Wilco» from the assignment
    data (omit when none).
  - Control: a `RowMenu` with «Rinomina…» and «Sostituisci il token…», each opening a `Modal`, plus «Elimina» (danger, confirmed).
  - The aria-labels are `p.admin.claude.rename({ name })`, `replaceToken({ name })` and `remove({ name })`.
- The head button «Aggiungi account» opens a `Modal` with name, kind `Select`, token (password) and the hint.
  - Submit shows «Verifico…» while busy.
  - On success the modal closes and the name is cleared.
  - On `claude-token-invalid` the modal stays open, shows the server's reason, and the token field is empty.
- Order card «Account di ogni spazio di lavoro»: one `Row` per workspace.
  - Title: the workspace name.
  - Control: the ordered chips of its accounts, each with «Sposta su» (not the first) and «Togli» `Button`s that keep
    today's aria-labels, then a `Select` and an «Aggiungi» button (aria-label `p.admin.claude.assign({ workspace })`).
  - With no accounts in a workspace, the row shows «Nessun account» in warn colour.
- The «Salvato» status stays.

- [ ] **Step 1: Failing tests:**
  - adapt the 5 existing tests to the menu and dialogs;
  - add "a refused token keeps the add dialog open with the server's reason and an empty token field";
  - add "an account row lists the workspaces that use it".
- [ ] **Step 2:** Run `pnpm vitest run packages/web/test/platform-claude-accounts.test.tsx`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run again. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): Claude accounts as rows, with add, rename and token in dialogs and the order per workspace`.

### Task 5: Queue, Security, Server status

**Files:**
- Modify: `packages/web/src/platform/admin/QueueSection.tsx`, `SecuritySection.tsx`, `ServerSection.tsx`
- Test: `packages/web/test/platform-admin-screens.test.tsx`

**Interfaces:**
- Queue:
  - two `Card`s titled «Su tutto il server» and «In ogni spazio di lavoro (se non ne sceglie uno suo)»;
  - each has two `Row`s («Esecuzioni dell'agente», «Render») with a `.ms-stepper` (− / value / +), bounded 1..`QUEUE_LIMIT_MAX`;
  - one «Salva i limiti» in the head, enabled only when something changed;
  - the same validation (default ≤ server) and the same PUT body.
- Security: one `Card`.
  - `Row` «Richiedi la verifica in due passaggi a tutti» with a `Toggle`, saving at once as today.
  - `Row` «Conserva il registro attività per» with a narrow numeric `Input` (days), «giorni» and «Salva». The same 30..36500 check.
- Server status, `.ms-set-cols` with three cards:
  - Agenti: rows Claude Code version and isolation, with the red notice when off.
  - Archivio e backup:
    - rows Endpoint, Bucket, Unità (counts), Ultima sincronizzazione and Ultimo backup, with «Fai un backup ora» in that row's control;
    - the held, stale and off notices are kept;
    - failing units are a list.
  - Trascrizione: the program row, then one row per model with its pill and Install or Remove (confirmed), plus the progress bar while installing.
- The 30 s storage refresh and the 2 s install polling stay.

- [ ] **Step 1: Failing tests.** Adapt «saves the queue limits», «require-2FA toggle saves», «saves the audit retention»,
  the agents, storage and Whisper tests to the new controls, with the same calls. Add "the queue's + button stops at
  QUEUE_LIMIT_MAX and Salva is off until a change".
- [ ] **Step 2:** Run the file. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the file. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): queue, security and server status on rows and steppers`.

### Task 6: Layout in real Chrome, and clean-up

**Files:**
- Create: `packages/web/test/server-admin-layout.test.tsx`, modelled on `transcription-settings-layout.test.tsx`.
- Modify: `packages/web/src/platform/platform.css` (remove `ms-pf-*` rules no longer used by any file; keep the ones other screens use).

- [ ] **Step 1: Layout test.** Each section at 1024 × 700 and 1440 × 900, light and dark, with a 60-character workspace
  and account name. Assert that nothing overflows horizontally, that no control is clipped, and that the nav and
  `SectionMain` sit side by side. Assert the same for the standalone top bar.
- [ ] **Step 2:** Run `MS_REQUIRE_CHROME=1 pnpm vitest run packages/web/test/server-admin-layout.test.tsx`. Expected: PASS (fix CSS until it does).
- [ ] **Step 3:** `grep -rn "ms-pf-" packages/web/src` and drop the unused rules.
- [ ] **Step 4:** Run `pnpm typecheck` and `pnpm vitest run packages/web`. Expected: PASS.
- [ ] **Step 5:** Commit `test(web): the administration's layout in real Chrome; unused platform styles removed`.
