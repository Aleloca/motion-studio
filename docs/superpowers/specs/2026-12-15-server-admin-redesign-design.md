# Server administration: same shape as the other settings pages

Date: 2026-12-15. Small change, approved by the user in conversation ("Sì mi va bene la proposta").

## Intent
The page `/admin` (and `#/admin` inside a workspace) works but looks unplanned next to the rest of the app. It is one long
column of cards, with full-width inputs and a form that is always open. Every row repeats its buttons with the name in them
(«Rinomina Stubwise», «Sostituisci il token di Stubwise»). The queue limits sit in raw `<fieldset>` boxes, and the top bar
is bare. The user wants it to feel designed like the workspace and project settings.

## Goals
- The same shell as App settings and Project settings:
  - a section nav on the left (`.ms-settings`, `.ms-set-nav`);
  - a title and a one-line explanation (`Head`);
  - cards made of rows (`Row`: name and explanation on the left, the control on the right);
  - a side column for status where it helps.
- One section at a time, each with its own address. Standalone: `/admin#/users`, `#/workspaces`, `#/claude`, `#/queue`,
  `#/security`, `#/server`, `#/audit`. Inside a workspace: `#/admin/users` and so on. `#/` and `#/admin` open Utenti.
  `#/audit` and `#/admin/audit` keep working.
- The standalone top bar matches the app's. It has the Motion Studio mark and «Amministrazione» as a crumb, plus an
  account menu with «Il mio account», «Torna ai tuoi workspace» (when there are some) and «Esci».
- Lists are compact rows that show status at a glance:
  - users: name, email, Administrator, Disabled and 2FA pills;
  - workspaces: name and member count if known, plus an «Open members» link;
  - Claude accounts: name, kind, status, runs in progress, the workspaces that use it.
- Rare actions go into a "⋯" menu per row (Popover) or into a dialog (Modal):
  - users: disable or enable, grant or revoke admin, reset 2FA;
  - workspaces: rename (in a dialog);
  - Claude accounts: rename and replace token (each in a dialog), delete (confirmed).
- «Invita», «Nuovo workspace» and «Aggiungi account» become a button in the section's head that opens a dialog. No form
  is always open.
- The Claude accounts' order per workspace is a card of rows, one per workspace. Each row shows its accounts in order,
  with "move up" and "remove", plus an «Add» select.
- Queue: two cards («Su tutto il server», «In ogni spazio di lavoro»). Each has two rows (agent runs, renders) with the
  app's − / + stepper, like «Jobs at the same time», and one «Salva» per page. The rule "default ≤ server" is checked
  as today.
- Security («Sicurezza»): a row with the «Richiedi la verifica in due passaggi a tutti» toggle, and a row with the audit
  retention in days plus its save.
- Server status («Stato del server»): three cards, Agenti (Claude Code version, isolation), Archivio e backup (counts,
  last sync, last backup, «Fai un backup ora», failing units) and Trascrizione (program, models with install and remove).
  The nav entry has the same green or amber dot as «System check», amber when isolation is off, storage is off or held,
  or any unit is failing.

## Non-goals
- No new server behaviour, routes, data or permissions. Every call and every check stays as it is.
- No change to the account screen, the audit table or the workspace members screen.

## Anti-goals
- No loss of what a test or a screen reader relies on. Each action keeps an accessible name with its subject, as an
  `aria-label` even when the visible text is shorter («Rinomina» on screen, «Rinomina Stubwise» as its name).
- No secret ever shown or sent back. Token fields stay `type=password` and are emptied after sending.
- Nothing dangerous without the existing confirmation: disable, revoke admin, reset 2FA, delete an account, remove a model.

## Constraints
- Reuse the existing parts: `Row`, `Head`, `SectionMain`, `Card`, `Modal`, `Popover`, `Button`, `Pill`, `Toggle`,
  `Select`, `Input`, `NumberField` or the project settings' stepper, `NavItem` and `.ms-set-*` styles. The `ms-pf-*`
  styles stay only where other platform screens still use them.
- The texts are Italian and English in `packages/shared/src/i18n/{it,en}.ts`. New strings go into both.
- Layout must hold at 1024 px and 1440 px in both themes; the web layout tests in real Chrome are the guard.

## Approaches
1. **Rebuild on the settings shell (chosen).** Same components and routes style as App and Project settings: the page
   looks and behaves like its siblings, and the code is a reshuffle of the same calls.
2. Restyle the current single page (better spacing and rows, no nav). Cheaper, but a long scroll of eight topics stays,
   and it would still not look like its siblings.
3. Move the administration into the workspace App settings as more sections. Rejected: the administration exists outside
   any workspace (a fresh server has none) and is for server admins only.

## Left to the builder
The exact copy of new strings, the icons in the nav, the side column's content per section (if any), and how the
tests are reorganised. The tests must still cover every action listed above.
