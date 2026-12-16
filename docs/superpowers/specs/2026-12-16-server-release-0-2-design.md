# Server release 0.2 (phase 8b) — design

Date: 2026-12-16. Status: draft for approval.

## Why

Motion Studio is open source and now runs as a server (phases 1–8a; live at motionstudio.thecove.it). The public
material still describes the old single-computer app: the guide's text and its 62 screenshots, the README's
installation and requirements, the npm CLI. The latest release on GitHub is still 0.1.5, the local app. Phase 8b ships
the server line as **0.2.0** (the user's choice: too early for 1.0; in 0.x a minor bump is the breaking one) and makes the public material true for it.

**Who it is for (user's decision):** people who find the project on GitHub and want to run it themselves. The user's
colleagues and clients are onboarded by the user in person, so the guide is not written for them.

## What the user decided

- **Audience first:** the README is the shop window and the way in. The guide opens with installation for someone
  starting from zero, then daily use, then administration.
- **No install-from-scratch test.** The install chapter is written from the existing technical page
  (`docs/self-hosting.md`) and the running server, not re-run on a clean machine.
- **Plugin:** installed from this repository only (`/plugin marketplace add Aleloca/motion-studio`, then
  `/plugin install motion-studio`). No submission to Anthropic's plugin directory.
- **Screenshots:** made by an automated script against a **local demo server** with the site's fake brands (KOVA,
  TIDEFALL, Fernwise) and the demo agent instead of Claude. No real data, no paid calls, reproducible with one command.

## Goals

1. **Desktop app 0.2.0** for macOS (signed and notarized), Windows (unsigned, as today) and Linux, built by the
   existing release workflow on a `v0.2.0` tag, published on the existing `server` update channel. A 0.1.x app never
   offers it as an update.
2. **Plugin 0.2.0:** version bumped, installation from GitHub checked in a clean Claude Code, documented.
3. **README (EN and IT)** rewritten for the server: what it is, the film, what it does, a three-step start (install the
   server, create the admin, add a Claude account), the desktop app and the plugin, links to the guide and the technical
   pages. Out-of-date sections (requirements listing Node/FFmpeg/Chrome on the server, "comes with phase 8") go or move.
4. **User guide** (`site/src/guide.html`) rewritten for the server, in this order:
   - **Install:** a host with Docker, two hostnames with HTTPS, the bucket (optional, recommended), first start, the
     first admin with TOTP, the Claude account. It summarizes and links `docs/self-hosting.md`, never contradicts it.
   - **Daily use:** sign-in, workspaces, projects (archive and delete included), brand, assets, creatives, chat,
     approvals, versions, editor, comments, export, client review links, the desktop app, the plugin.
   - **Administration:** users, workspaces and roles, Claude accounts, server settings, the Cestino, the audit log.
   - Everything about the old local app goes: the configuration folder, `--print-url`, the system Trash, "Choose a
     workspace folder".
5. **Screenshots regenerated** by `site/scripts/guide-shots.mjs`, adapted to the platform server: sign-in, workspaces,
   the admin pages and the client review page join the existing feature screens.
6. **Old npm CLI:** one last version of `@motion-studio/cli` (0.2.0) that only says Motion Studio now runs on a server
   and links the guide. After it, the release workflow stops publishing the CLI.
7. **Release:** tag `v0.2.0` (versions in `package.json`, `apps/desktop`, `apps/cli`, `plugin`). The workflow builds a
   **draft** GitHub release; making it public is the user's step, or mine after an explicit yes.

## Non-goals

- Testing the installation on a clean machine (user's decision).
- Windows code signing.
- Submitting the plugin to Anthropic's directory.
- A translated guide (the guide stays English, as today; the README stays EN + IT).
- New product features. Bugs found while taking screenshots are fixed only if small; bigger ones are noted and reported.

## Anti-goals

- **A 0.1.x app updating itself to 0.2.0.** It would lose its local projects' app; the channel split must hold.
- **Screenshots with real data:** real names, e-mails, workspace names, Claude account names, server addresses or
  tokens. Only the demo brands and demo people.
- **A guide that contradicts `docs/self-hosting.md`** or the running interface (wrong menu names, old screens).
- **Publishing anything public without the user's yes:** the GitHub release, the npm package.

## Approaches considered (screenshots)

1. **Chosen: local demo server with the fake brands**, by adapting the existing script. Reproducible, no real data, no
   cost; more work now, because the script was written for the single-user core (`demo-server.ts` calls the old
   `startServer` with a local workspace folder).
2. Screenshots on the live server in a demo workspace: quicker, real Claude, but leaves data and costs in production
   and is manual to redo. Rejected.
3. Approach 1 with about fifteen screenshots instead of 62: less work, a thinner guide. Rejected.

## Constraints

- The update channel already exists (phase 6): `apps/desktop/electron-builder.yml` publishes `channel: server`
  (`server-mac.yml`, `server.yml`) and the updater reads the same channel. The 0.1.x apps read `latest*.yml`. The
  release must keep `latest*.yml` from being uploaded for 0.2.0, or keep them pointing to 0.1.5.
- The release workflow (`.github/workflows/release.yml`) checks that the tag matches the package versions; the npm job
  checks `apps/cli` too.
- Demo screenshots run headless Chrome with a throwaway profile, an in-memory keychain and no provider keys, as today.
- The platform server needs a server admin with TOTP and a Claude account: the demo seeds them with demo values (a
  fixed TOTP secret generated by the script, the demo agent as the Claude command), never real ones.
- Guide copy follows the site's existing style and the app's real labels (English interface).

## Calls made after the builder check (author's calls, open to correction)

1. **One yes before the tag.** Everything (README, guide, screenshots, plugin, CLI stub, versions) is merged on `main`
   first. Then I ask the user once: that yes covers pushing `v0.2.0`, which builds the **draft** desktop release and
   publishes the CLI stub on npm (the existing `npm` job). Making the draft release public is a second, separate yes.
   The commit that removes the `npm` job comes after the tag, so the stub is published by the workflow as before.
2. **0.1.x apps after 0.2.0 is public.** The 0.2.0 release carries only `server*.yml`. A 0.1.x app asks GitHub's latest
   release for `latest*.yml`, finds none, and its updater only writes a log line (0.1.5 never shows an update error):
   it stays on 0.1.5, silently. A release check asserts that no `latest*.yml` is attached to the draft.
3. **Signing:** the five macOS signing and notarization secrets are set in the repository; Windows stays unsigned.
4. **Plugin check:** I run it myself on this Mac after `main` is pushed: a clean Claude Code configuration folder, the
   marketplace added from GitHub, the plugin installed, sign-in to motionstudio.thecove.it, one project cloned.
5. **Desktop app and server address:** the app already asks for the server's address at first start (phase 6); a 0.2.0
   build is checked against motionstudio.thecove.it before the tag (sign-in, a project opens).
6. **`docs/self-hosting.md` (EN and IT)** may be corrected when it is wrong; the deploy files and the running server are
   the authority when they disagree.
7. **Demo server dependencies:** the platform server needs no database service (SQLite) and runs without a bucket, so
   the demo stays one command. The demo agent is extended for whatever the new screens need.
8. **Versions:** 0.2.0 in the root `package.json`, `apps/desktop`, `apps/cli` and `plugin/.claude-plugin/plugin.json`;
   other workspace packages keep their versions. The README's release badge picks 0.2.0 up by itself.
9. **"Small" bug found while taking screenshots:** fixed in this phase if it is a few lines in one place and does not
   change an API; otherwise noted in the final report.

## Left to the builder

- How the demo platform server is started (reuse `platform:dev`'s entry or a new demo entry) and how it is seeded
  (through the API as the existing script does).
- Which screens exist in the final shot list, as long as every guide section that shows an interface has one.
- The exact README structure within the goals above.
- How to verify the channel split (inspect the draft release's assets; a 0.1.5 app pointed at the release feed).
