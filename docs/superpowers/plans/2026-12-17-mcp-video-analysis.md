# Video Analysis through the Remote MCP: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From a Claude chat, a person has the server's Claude and Whisper analyse and transcribe a video, and gets the result with links to view and download it.

**Architecture:** Two MCP tools drive the app's existing analysis job through allow-listed routes. A signed, login-free page on the platform origin shows the video with its analysis and serves the downloads, all read from the analysis file the app already keeps.

**Tech Stack:** TypeScript, Fastify 5, zod 4, `@modelcontextprotocol/sdk`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-mcp-video-analysis-design.md`

## Global Constraints

- Tools: `analyze_video` (member) and `get_video_analysis` (viewer). The server's Claude is started by no other tool; the routes added for writing are exactly `POST …/video-analyses`, `…/confirm-long`, `…/transcription-choice`.
- A tool waits at most `JOB_WAIT_MS` (200 s), then answers `{ job, done: false }`.
- A paid transcription never runs without the person's yes: `confirm: true` and `max_usd` ≥ the cost. If the server cannot tell whether the method is free, it does not run a paid one.
- An analysis the person edited is never overwritten unless they agree (`redo: true` after asking).
- Links: `<PLATFORM_ORIGIN>/v/<token>`, no login, 24 hours, one video of one project. Signed with a key derived from `SECRET_KEY` (label `mcp-video`), compared in constant time. No cookie set. Headers as `/p`: nonce CSP, `no-referrer`, `no-store`, `nosniff`, `frame-ancestors 'none'`.
- Audit with `via: mcp`, as the other MCP calls and links.
- People read "Assets" (it: "Asset"), never "library"; `packages/shared/test/assets-wording.test.ts` stays green. Tool argument values (`scope: 'library'`) do not change.
- Page copy through `t()`, Italian and English. Tool texts in English.
- The server instructions stay within 4 096 characters.

## Review Focus

1. A video already analysed, asked again: the saved result comes back at once and nothing is spent (Task 2). Note that the start route always passes `overwrite: true`, so the tool must look first.
2. The workspace's saved transcription method is paid: today the job runs it without asking. From the MCP it must ask (Task 2).
3. A transcript containing `</script>` or `<img onerror>`: shown as text on the page (Task 1).
4. A video replaced by another with the same name while a link is live: the link ends; it never shows the new one (Task 1).
5. An analysis edited into free text: the page shows the text, and the transcript downloads are absent rather than empty (Task 1).

---

### Task 1: Result page and downloads

**Files:**
- Create: `packages/core/src/platform/mcp/video-links.ts`, `packages/shared/src/transcript-files.ts` (exported from `index.ts`)
- Modify: `packages/core/src/platform/app.ts` (register beside the `/p`, `/u`, `/d` routes; derive the key where `mcp-download` is), i18n `en.ts` and `it.ts` (`platform.videoLink`)
- Test: `packages/shared/test/transcript-files.test.ts`, `packages/core/test/platform-mcp-video-links.test.ts`

**Interfaces:**
- Consumes: `parseAnalysisBody` (shared), `GET …/video-analyses/view?file=` and `GET …/files/*` of the core, called as an internal actor the way `/d/*` does.
- Produces:
  - `transcriptTxt`, `transcriptSrt`, `transcriptVtt`: `(lines: ReadonlyArray<{ from: number; to: number; text: string }>) => string`.
  - `videoLinks(origin: string, target: { ws: string; project: string; file: string; sha256: string }, now: number, hasTranscript: boolean): { page: string; video: string; analysis: string; transcript: { txt: string; srt: string; vtt: string } | null; expiresAt: string }`. `file` is `assets/…`.
- Routes: `/v/*`, parsed by hand, because tokens exceed Fastify's 100-character parameter limit. `<token>` is base64url of `{ws, project, file, sha256, exp}` plus `.` plus the signature. Paths: `/v/<token>`, then `/video`, `/analysis.md`, `/transcript.txt`, `/transcript.srt`, `/transcript.vtt`.

- [ ] **Step 1: Failing tests.**
  - shared: lines `{0,2.5,'Ciao'}` and `{3661.2,3663,'a --> b'}` give SRT `1\n00:00:00,000 --> 00:00:02,500\nCiao\n\n2\n01:01:01,200 --> …` and VTT starting `WEBVTT\n\n` with dots. Text cannot break the format: `-->` and blank lines inside a line are neutralised, and VTT escapes `&` and `<`. A line whose `to` ≤ `from` gets at least 0.5 s.
  - core: `the page shows the analysis and the player, with no cookie and the headers of /p`; `the video honours Range (206)`; `downloads carry attachment names from the video's name`; `a tampered token is 403, an expired one 410 with the ended page`; Review Focus 3, 4 (410) and 5; `an asset deleted gives the ended page`; `each download is audited via mcp`.
- [ ] **Step 2: Run** both files. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement.** The page is server-rendered, with one nonce script that moves the player when a time is clicked. Its layout: video first, then summary, timeline, transcript, downloads; readable at 375 px; light and dark.
- [ ] **Step 4: Run** both files, plus `platform-mcp-links` and `platform-mcp-preview` tests and `assets-wording`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): a signed page for a video's analysis, with transcript downloads`.

### Task 2: The tools

**Files:**
- Create: `packages/core/src/platform/mcp/tools/video.ts`
- Modify: `endpoint.ts`, `allow-list.ts`, `tools/jobs.ts` (`wait_job` says to call `get_video_analysis` after a `video-analysis` job), `instructions.ts`, `packages/core/src/server/analysis-routes.ts` and `packages/core/src/analysis/video-analysis.ts` (`askPaid`)
- Test: `packages/core/test/platform-mcp-video.test.ts`, the existing analysis service tests

**Interfaces:**
- Consumes: `videoLinks` (Task 1), `waitForJob`, `stillRunning`, `jobFailed`.
- Produces:
  - `analyze_video({ workspace, project, video, redo?, density?: 'full'|'reduced', transcription?: 'whisper'|'openai'|'elevenlabs'|'none', confirm?, max_usd? })`. `video` is the path under `assets/`, with or without that prefix.
  - `get_video_analysis({ workspace, project, video })`.
  - Start body `askPaid?: true` → `ensure(…, { askPaid: true })`: when the settings resolve to `openai` or `elevenlabs`, the job is held with the same `transcription` question as "ask". If the audio check fails or times out with `askPaid`, a paid method is not run: the analysis goes on without a transcript.
- Questions come back as normal results with `{ done: false, question: 'length' | 'transcription', options }` and a sentence for the person. The job stays held; calling `analyze_video` again with the answer continues the same job.

- [ ] **Step 1: Failing tests**, through the MCP client with the fake agent and fake transcriber:
  - `analyses a video and answers summary, timeline, transcript and links`;
  - `a ready analysis is returned without a job` (Review Focus 1); `redo makes a new one`;
  - `an edited analysis asks before redo`: `redo: true` on an edited one answers that it was edited; `redo: true, confirm: true` replaces it;
  - `over 1200 s asks full or reduced with both token counts, then continues the same job`;
  - `a saved paid method asks with its cost; confirm below the cost is refused; confirm within it runs once` (Review Focus 2);
  - `askPaid with a failing audio check never calls the paid provider`; `without askPaid the app behaves as before`;
  - `a slow job answers { job, done: false }; wait_job then get_video_analysis give the result`;
  - `a viewer is refused analyze_video with the UI's message and can read get_video_analysis, links included`;
  - `not a video, or missing: an error and no job`; `no Claude account: the app's message`;
  - `the static allow-list test still passes, and the three write routes are the only ones that start the agent`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** `analyze_video`'s description says it uses the workspace's Claude account. Results over 100 000 characters are cut, with a note pointing to the links. `upload_link`'s description and the instructions tell Claude to send an attached file itself with `curl -F` when it has an environment for it and, if the network refuses the server's domain, to name that domain, say it is allowed in claude.ai under Settings → Capabilities, and give the link.
- [ ] **Step 4: Run** `npx vitest run test/platform-mcp-*.test.ts` and the analysis and transcription tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(platform): analyze_video and get_video_analysis on the remote MCP`.

### Task 3: "Assets" in the tool texts, guide and READMEs

**Files:**
- Modify: `packages/core/src/platform/mcp/instructions.ts`, `tools/{brand,projects,creatives,files,library,services}.ts`, `plugin/skills/motion-studio/SKILL.md` and `plugin/commands/*.md`, `site/src/guide.html` (chapter «Collegare Claude»), `README.md`, `README.it.md`, `docs/decisions-log.md`
- Test: extend `packages/core/test/platform-mcp-tools.test.ts`, `site/test/readme.test.mjs`

- [ ] **Step 1: Failing tests:** `no tool description, argument description, instruction or guide text says "library"` (argument values excepted); the READMEs mention allowing the server's domain under Capabilities.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** The guide gains a short part: attach a video, what comes back, and how to allow the domain (Team and Enterprise: the organization's owner). The decisions log records the exception: the server's Claude, for videos only, at the user's request.
- [ ] **Step 4: Run** the full suites: every package (`npx vitest run` at the root, with `MS_LAYOUT_CHROME=1` for web), `node --test site/test/*.test.mjs`, typecheck. Expected: PASS, apart from `render-scale.chrome` and, at times, `render-process.chrome`.
- [ ] **Step 5: Commit** `docs: analysing a video from Claude; the connector says Assets`.

### Task 4: Live check (controller, with the user)

- [ ] Merge, push and deploy with the user's yes.
- [ ] On the video already on the server: analysis, page on a phone, downloads. Then from claude.ai: attach, analyse, result.
- [ ] Delete the test video and the creative «Prova app Claude».
