# Video analysis through the remote MCP

Status: draft for the user's approval · 2026-12-17 · extends 2026-12-17-remote-mcp-design.md (ships in 0.3.0).

## Intent
The person attaches a video in a Claude chat and asks to analyse and transcribe it. Their Claude uploads it to Motion
Studio; the **server's** Claude and Whisper do the analysis and the transcript; the result comes back in the same chat, with
links to see it in a browser and to download the files. (The user's words, 2026-12-17.)

## Non-goals
- The person's own Claude doing the analysis. The user chose the server's Claude for this case.
- Starting the server's Claude for anything else. The remote MCP's rule stands; this is its one exception.
- Audio-only files, analysis of several videos in one call, translation of the transcript.
- Receiving chat attachments directly: Claude's file transfer is in beta and excludes connectors added by URL.

## What was checked (2026-12-17)
- An MP4 attached in claude.ai reaches Claude's own environment. With `motionstudio.thecove.it` among the allowed domains
  in claude.ai's Capabilities settings, Claude sent it with `curl` to an `upload_link`: 19,134,230 bytes, intact.
- The server has whisper-cli and the large-v3-turbo model, so transcription there is free.
- The app already has the whole analysis (`analysis/video-analysis.ts`): scenes, frames, transcript, agent, result saved as
  `assets/.analysis/<video>.md`. Its transcript lines keep start and end times, enough for subtitles files.

## Approaches
1. **Tools over the app's analysis, plus a result page** (chosen): the existing job runs unchanged, the result is the same one
   the app shows, and only the links are new.
2. The server sends frames and transcript, the person's Claude writes the analysis. Nothing spent on the workspace's
   account, but it is not what the user asked for.
3. Upload and analyse in one call. The upload must go outside the MCP anyway, so it saves nothing.

## Design
**Upload.** `upload_link` and the server instructions tell Claude to send an attached file itself with `curl` when it has an
environment that can. If the network refuses, it tells the person which domain to allow and where, and gives the link to
use by hand.

**`analyze_video(workspace, project, video, …)`**, members only:
- A ready, current analysis is returned as it is; `redo: true` makes it again. One the person edited in the app is never
  overwritten unless they agree.
- Otherwise it starts the app's job and waits about 200 s. Not done: `{ job, done: false }`, then `wait_job`.
- It stops and asks, in words Claude can pass on, when:
  - the video is over 20 minutes: full or lighter analysis, with both token estimates;
  - no free transcription method is ready, or the saved one is paid: the methods with their cost. A paid one needs the
    person's yes, `confirm: true` and `max_usd`, like every paid call. "Without transcript" is always offered.
- Its description says that it uses the workspace's Claude account.

**`get_video_analysis(workspace, project, video)`**, viewers too: the state or the result.

**The result** in both tools: summary, timeline, on-screen text, usable moments, look, transcript with times, language, and
the links below. Text above the chat's size limit is cut with a note pointing to the links.

**Result page** `<PLATFORM_ORIGIN>/v/<token>`: the video in a player, the analysis and the transcript; clicking a time moves
the video there. Downloads: transcript as `.txt`, `.srt` and `.vtt`, the analysis as `.md`, the original video. No login,
24 hours, for that video and that project only. Same headers, signing and audit as `/p` and `/d`. No transcript: no
transcript downloads.

**Budget and limits.** The job takes the workspace's Claude account, queue limits and usage records, as from the app. Audit
says via Claude, with the person's name.

**Also in this round**
- The connector says "Assets", not "library", in tool texts and the upload page, as the app does.
- Guide and READMEs: how to allow the server's domain in claude.ai, and what to do without it.

## Errors a person can meet
- Not a video, or gone: said plainly, nothing starts.
- Deleted or replaced during the analysis: the app's own message.
- No Claude account available in the workspace: the app's message, and that an admin assigns one.
- Two people ask for the same video: both follow the one job.
- A link past 24 hours: an "ended" page that says to ask Claude for a new one.

## Testing
- Through the MCP client with the fake agent and fake Whisper: done in time; `wait_job`; long video; paid method without and
  with consent; ready, edited and redo; viewer refused to start and allowed to read; the two start routes are the only
  ones on the allow-list that run the server's Claude.
- The page and downloads: bytes, SRT and VTT times, tampered and expired links, range requests on the video, hostile text in
  a transcript shown as text.
- Live, with the user, on the video already uploaded: from claude.ai, attachment to result.

## My calls to check
1. Links need no login and last 24 hours, like exports: whoever has one sees that video and its analysis.
2. Uploaded videos stay in the project's Assets until someone deletes them.
3. The transcript stays in the language spoken; Claude translates it in chat if asked.
