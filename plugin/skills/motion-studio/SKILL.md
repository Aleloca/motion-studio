---
name: motion-studio
description: Work on a Motion Studio server's projects from this computer — sign in, clone a project, edit its compositions (motion-graphics videos and images) and brand kit, push the work back as new versions, use the workspace's paid services, export, and run the client review loop. Use when the folder has a `.motion-studio.json` (a linked Motion Studio project), when the user mentions Motion Studio, a creative, a composition or a review link from Motion Studio, or asks to clone, pull, push, export or apply client feedback for a Motion Studio project.
---

# Motion Studio

Motion Studio is a server a team shares: workspaces hold projects, projects hold **creatives** (one brief, several **formats**, a history of **versions**). On the server an agent makes the versions; with this plugin you make them here, in a local folder linked to a server project, and `push` turns your work into a normal version, checked by the server exactly like the agent's.

Tools (MCP server `motion-studio`): `login`, `whoami`, `list_projects`, `clone_project`, `pull`, `push`, `resolve`, `status`, `import_project`, `lock`, `unlock`, `validate`, `preview`, `export`, `generate_image`, `tts`, `sound_effect`, `music`, `list_voices`, `stock_search`, `stock_download`, `fonts_fetch`, `start_subtitles`, `check_feedback`, `share_with_client`, `reply`.

Every project tool takes an optional `project_dir` (the linked folder); without it the tools use the current folder.

## Signing in

If a tool says you are not signed in, or says to sign in again, call `login` with the server address the user gives you (e.g. `motion.example.com`; ask once if you don't know it). The browser opens: the user approves with a fresh two-factor code. Tell them to finish it there, then check with `whoami`. A sign-in stops working when it is revoked from Account, expires (90 days), the user is disabled or turns 2FA off: `login` again. Viewers of a workspace cannot use the plugin.

## Getting a project

- `list_projects` lists the projects (with `whoami` for the workspaces).
- `clone_project` downloads one into a new or empty folder, linked through `.motion-studio.json`. Pass that folder as `project_dir` afterwards.
- `pull` brings in what changed on the server (versions made in the app, by the server's agent or by colleagues). It merges with your local changes; conflicts are left as `<<<<<<<` / `=======` / `>>>>>>>` markers in the files it lists. Fix them by editing. For a conflict git could not mark (a binary file, or a file changed on one side and deleted on the other), `resolve` keeps the listed files as they are now.
- `status` shows what a push would send, the locks you hold and unresolved conflicts.
- `import_project` uploads a folder made with the old Motion Studio desktop app (it has `project.json` and its own `.git`) as a new server project; then `clone_project` it.

## The project layout

```
.motion-studio.json            the link to the server project (do not edit)
.motion-studio/                the plugin's private git (never touch it; the user's own .git is not used)
project.json                   project metadata (managed by Motion Studio)
.studio/context.md             the composition contract and the project rules — read it before writing a composition
.studio/composition.schema.json  the full JSON Schema of composition.json
brand/brand-kit.json           colors, fonts, logos, tone, dos and don'ts
brand/guidelines.md            narrative guidelines
assets/                        the project library (assets.json + files)
creatives/<c>/creative.json    the creative and its brief (formats, languages, variants)
creatives/<c>/versions.json    the history of versions
creatives/<c>/work/            the creative's scratch space
creatives/<c>/outputs/v<N>/compositions/<format>/   the latest version's compositions (downloaded by clone and pull)
```

`outputs/` is not in the project's git: clone and pull download each creative's latest compositions into `outputs/v<N>/compositions/`, where `N` is its latest version.

## Where new work goes

- A **new version** of creative `<c>` goes in `creatives/<c>/outputs/v<N+1>/compositions/<format>/`, with `N` the creative's latest version. Start by copying the format folder from `outputs/v<N>/compositions/<format>/` and change the copy.
- Write only the formats you change: the server carries over the other formats of the creative. `<format>` must be a primary format of the brief (a format linked to another follows its primary: never write it).
- **Scratch** (scripts, sources, intermediate files) goes in `creatives/<c>/work/`, never in `work/editor/` or `work/tmp/`.
- The brand kit: `brand/brand-kit.json` (it must stay valid) and `brand/guidelines.md`.

### What the server owns

A push may change only:
- `creatives/<c>/outputs/v<N+1>/compositions/<format>/**`
- `creatives/<c>/work/**`, except `work/editor/**` and `work/tmp/**`
- `brand/brand-kit.json`
- `brand/guidelines.md`

Everything else (`project.json`, `creative.json`, `versions.json`, older `outputs/v*`, `.studio/`, `assets/`, `references/`) is managed by Motion Studio: a push that touches it is refused with «`<path>` is managed by Motion Studio: change it from the app». New creatives, briefs, formats, translations and variants are made in the app.

## The composition contract

Read `.studio/context.md` (the "Output contract" section; its lines about turns and requests are for the server's agent) and `.studio/composition.schema.json` before writing a composition (a project where the server's agent never ran may lack the schema: `validate` checks the same contract). In short:
- A format folder holds `composition.json` (schema `motion-studio/composition@1`), an `assets/` folder with every file it uses (copies; paths relative, no `..`, no URLs), and optional `layers/*.html`.
- Width and height are the format's. Each format is its own layout (a recomposition), never a crop of another format.
- Every font is a local file declared in `fonts[]`; no generic families.
- No network, no workers, no audio contexts, no media playing on their own in HTML layers.
- Never render media and never install renderers: Motion Studio renders the compositions itself.
- Keep `assets/lib/` of a composition as it is (the editor's files) and never put your own files there.

## The loop

1. `pull` when the server may have moved on (always before starting on a creative someone else worked on).
2. `lock` the creative (`@project` for the brand kit) before editing, so nobody changes it meanwhile. The app shows the user as its editor, «(Claude Code)». The lock is kept while this session is open; when the session closes it expires after 2 minutes. `unlock` when you stop without pushing.
3. Edit the draft in `outputs/v<N+1>/compositions/<format>/`.
4. `validate`: the local contract check, then a server dry run of the whole push (no version, no lock). Fix every problem it lists.
5. `preview` opens a composition in the browser (served from this computer). Video clips play their own files there; only the app's preview shows them exactly as rendered.
6. `push` with a short `message` saying what changed: it becomes the versions' request. Each creative touched gets a new version, labelled «Claude Code · <name>» in the app. A successful push releases the locks of the creatives it versioned.

If `push` answers that someone else changed the project, run `pull`, check the result, then push again. If it lists problems, nothing was applied: fix them all and push again.

## Formats and brand

- The brief in `creatives/<c>/creative.json` lists the formats (preset ids such as `instagram-post-1x1`) and their links. Use the brand: colors, fonts and logos from `brand/brand-kit.json`, the tone from `brand/guidelines.md`.
- `fonts_fetch` downloads a Google Fonts family into the project's `assets/` and adds it to the brand kit, then pulls; copy the font file into the composition's `assets/`.

### A brand from a local codebase

When the user points you at a folder on this computer (a website or app codebase) to take the brand from:
1. Read the folder: colors, fonts, logos, tone of voice, dos and don'ts.
2. `lock` `@project`, `pull`, then write `brand/brand-kit.json` (keep its schema: `schemaVersion: 1`, ids in lowercase, `#RRGGBB` colors, a `"source"` on each entry — `{ "kind": "manual", "ref": null }` for what you read locally) and, if useful, `brand/guidelines.md`.
3. Fonts: `fonts_fetch` for Google Fonts families. Logo files cannot be pushed (the project library changes only through the services or the app): ask the user to upload them in the app's Brand page.
4. `validate`, then `push`.

## Variants

A creative with variants is a group: `<c>` is variant A, and `<c>~b`, `<c>~c`… are their own creatives with their own folders, versions and drafts. Locking any of them locks the group. A discarded variant is read-only. New variants are made in the app.

## Languages and subtitles

- Translations stay in the app (the Languages panel): never write translated copies of a composition.
- `start_subtitles` transcribes the latest version's speech into subtitle files with the workspace's method, waits, then pulls. If the workspace has no method set it lists the choices (some cost money): ask the user, then call again with `method`. If the workspace's saved method is a paid service, the transcription runs without an estimate here, as in the app (the workspace budget still applies). Subtitles drawn into the video are made by editing the composition.

## Paid services

`generate_image`, `tts`, `sound_effect` and `music` run on the workspace's provider keys and budget. Called without `confirm` they only answer the estimated cost (and the budget's warning, when the workspace is at 80% or more). Tell the user the cost and ask; call again with `confirm: true` and the `max_usd` the answer gave only after they say yes. Never set `confirm: true` on your own. If the cost went up since, nothing runs and the new cost is the answer: ask again. The files land in the project's `assets/` and are pulled into the folder: copy what a composition uses into its own `assets/`.

Free: `list_voices` (voice ids for `tts`), `stock_search` and `stock_download` (Pexels, Unsplash; keep the attribution), `fonts_fetch`.

## Export

`export` has the server render what is missing and downloads the files of a creative to this computer (by default `~/Downloads/Motion Studio/<project>/<creative>/`), never overwriting a file. It exports one version (the latest, or the one named) for every format, or the formats named; the ★ selection across versions and variants is exported from the app.

## The client review loop

The review link of a creative is created in the app (the Client tab). Then:
1. `check_feedback`: the client's notes (with their ids), decisions and replies so far. If the client has not finished the round, tell the user what is there and ask before applying it.
2. `lock`, make the changes in a new draft, `validate`, `push`.
3. `share_with_client` with the new version and a short changelog in the link's language, without `confirm`: it answers what would be published. Ask the user, and call again with `confirm: true` only if they agree. The client is not told: the user shares the link.
4. `reply` to every note, in the link's language (`check_feedback` names it): `resolved` when the new version deals with it, `answered` for a reply without a change.

## Speaking to the user

Answer in the user's language. Name things as the app does: creative, version, format, brand kit, review link.
