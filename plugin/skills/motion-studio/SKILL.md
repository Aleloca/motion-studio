---
name: motion-studio
description: Work on a Motion Studio server's projects from Claude Code through the server's remote MCP connector — open a creative's draft, edit its compositions (motion-graphics videos and images) and brand kit, save the work as new versions, use the workspace's paid services, export, and run the client review loop. Use when the user mentions Motion Studio, a creative, a composition or a review link from Motion Studio, or asks to open, edit, export or apply client feedback for a Motion Studio project.
---

# Motion Studio

## First: the connector

The work happens on the server, through its remote MCP tools (the `motion-studio` MCP server: `whoami`, `list_projects`, `open_draft`…). If those tools are missing, the connector is not added yet. Ask the user for their server's address, then tell them to run, in a terminal:

```
claude mcp add --transport http motion-studio https://<your server>/mcp
```

and to restart Claude Code. The first call opens the browser on the server: the user approves with a fresh two-step code (two-step verification must be on in their account). In claude.ai or the Claude apps the same address is added in Settings → Connectors → Add custom connector.

The plugin of Motion Studio 0.2.0 (clone, pull, push from a local folder) ended at 0.3.0: its sign-in no longer works. Nothing is cloned to this computer any more; never look for a `.motion-studio.json` folder.

## What Motion Studio is

Motion Studio is a server a team shares: workspaces hold projects, projects hold **creatives** (one brief, several **formats**, a history of **versions**). You act as the signed-in person, with their role in each workspace: viewers can read only.

Call `guide` first (topic `start`), and read `guide` topic `contract` before writing any composition: it is the composition contract (topic `schema` gives the JSON Schema of `composition.json`, by section).

## Finding the work

- `whoami`: who you act for, and their workspaces with the role in each.
- `list_projects`, `get_project`, `list_creatives`, `get_creative`: the projects and their creatives, with each creative's brief, formats and versions.
- `list_versions`, `read_version`, `preview_version`: what the versions hold, and a link to watch one.

New projects, creatives and variants are made with the project tools (`create_project`, `create_creative`, `create_variant`), never by writing files.

## The draft loop

1. `open_draft` takes the creative's lock for the person (colleagues see them as its editor, "via Claude") and gives you their private draft on the server, seeded from the latest version's compositions and the creative's `work/`. `open_brand_draft` does the same for the brand kit.
2. Work in the draft with `list_files`, `read_file`, `write_file`, `edit_file`, `delete_file`, and `copy_from_assets` to copy an Assets file into a composition's `assets/`.
   - Writable: `compositions/<main format>/**` and `work/**` (not `work/editor/**` nor `work/tmp/**`); in the brand draft only `brand/brand-kit.json` and `brand/guidelines.md`.
   - Write only the formats you change: the others are carried over from the latest version. A format linked to another follows its main format: never write it.
3. `validate_draft` until it reports no problem.
4. `preview_draft` gives a link (30 minutes, no sign-in) the user opens to watch the draft play.
5. `save_draft` with a short message saying what changed: it becomes the next version, labelled «Claude · <name>» in the app; the lock is released and the draft deleted. `discard_draft` drops the draft instead.

If a colleague changed the creative meanwhile, `save_draft` names the conflicting files (or formats). For each one: `rebase_draft` with `take_server` naming it puts the server's version in the draft and drops your edit to it; read it again, re-apply your change on that content, then `save_draft`. Only after the user agrees, `overwrite` naming it keeps your side over the colleague's instead. Nothing a colleague made is overwritten silently. The lock lapses after 15 minutes without a call; the draft is kept, and `open_draft` takes the lock again. `list_locks` and `request_takeover` show and ask for a colleague's lock.

## Formats and brand

- The brief (from `get_creative`) lists the formats (preset ids such as `instagram-post-1x1`) and their links. Use the brand from `get_brand`: colors, fonts and logos from the brand kit, the tone from the guidelines.
- `fonts_fetch` adds a Google Fonts family to the project's Assets and brand kit; copy the font file into the composition with `copy_from_assets`.
- Files from the user's computer: `upload_link` gives a link (15 minutes). When you can read the file here, send it yourself: `curl -F file=@<path> <url>`, one `-F` per file; otherwise the user opens the link and drops it there. `upload_status` tells what arrived. `import_from_url` takes a file from a public address.
- A video: `analyze_video` has the server's Claude describe and transcribe it (the one thing that starts the server's Claude) and `get_video_analysis` reads the saved result; both answer links to watch it and download the transcript. It may stop on a question: for a video over 20 minutes, the full or the lighter analysis; for the speech, how to transcribe it (some methods cost money). Ask the user, then call it again with their answer. If they no longer want it, `cancel_job` drops it.

### A brand from a local codebase

When the user points you at a folder on this computer (a website or app codebase) to take the brand from: read it (colors, fonts, logos, tone, dos and don'ts), then `open_brand_draft`, write `brand/brand-kit.json` (keep its schema) and, if useful, `brand/guidelines.md`, `validate_draft`, `save_draft`. Logo files go to Assets through `upload_link`.

## Languages and subtitles

Translations stay in the app. `start_subtitles` transcribes the latest version's speech with the workspace's method; if none is set it lists the choices (some cost money): ask the user, then call again with `method`.

## Paid services

`generate_image`, `tts`, `sound_effect` and `music` run on the workspace's provider keys and budget. Called without `confirm` they only answer the estimated cost: tell the user and ask. Call again with `confirm: true` and the `max_usd` the estimate gave only after they say yes. Never set `confirm: true` on your own. The files land in the project's Assets: copy what a composition uses into the draft with `copy_from_assets`.

Free: `list_voices`, `stock_search` and `stock_download` (keep the attribution), `fonts_fetch`.

## Export

`export` renders what is missing and answers download links (any browser, no sign-in, 24 hours), one per file and a zip. Give the user the links. Long work answers `{ job, done: false }` when not done in about 200 s: call `wait_job`.

## The client review loop

1. `check_feedback`: the client's notes, decisions and replies so far, and the link's language. If the client has not finished the round, tell the user what is there and ask before applying it.
2. Apply the notes with the draft loop (`open_draft`, edit, `validate_draft`, `save_draft`).
3. `share_with_client` with the new version and a short changelog in the link's language, without `confirm`: it answers what would be published. Ask the user, and call again with `confirm: true` only if they agree. The client is not told: the user shares the link.
4. `reply` to every note, in the link's language: `resolved` when the new version deals with it, `answered` for a reply without a change.

## Speaking to the user

Answer in the user's language. Name things as the app does: creative, version, format, brand kit, review link.
