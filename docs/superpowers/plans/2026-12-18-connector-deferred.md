# Connector deferred items Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the four deferred connector items: per-connector OAuth limits, automatic clean-up, ended draft previews and long route parameters, `open_draft(from_version)` and a contract guide for the person's Claude.

**Architecture:** Each task touches its own module (OAuth routes, platform main + connections store + mirror excludes, preview service + Fastify options, drafts + MCP guide). No task depends on another.

**Tech Stack:** TypeScript, Fastify, node:sqlite, vitest.

**Spec:** docs/superpowers/specs/2026-12-18-connector-deferred-design.md

## Global Constraints

- Token limit per `client_id`: 30 a minute; per IP cap: 600 a minute. Register per IP: 100 an hour.
- Sweep: hourly and at start; 30 days for revoked/idle connections and unused clients.
- `.studio/drafts` excluded from the bucket mirror.
- `maxParamLength: 2048` on both Fastify apps.
- `from_version` only for a new draft; base = latest version.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; one decisions-log entry per task (2243–2246).

## Review Focus

- A client_id that rotates per request must still meet the per-IP cap (test: 601st request from one IP with new client ids → 429).
- The sweep never removes a connection with a live refresh token, nor a client a connection uses.
- A draft preview of another person, or of the same person's other creative, keeps working after one draft is saved.
- `from_version` greater than the latest, or a version without that format: a clear error / that format absent, as seeding does today.
- The contract guide keeps every composition rule of `CONTEXT_MD` (test: its composition section is a substring of `CONTEXT_MD`).

---

### Task 1: OAuth limits by connector

**Files:** Modify `packages/core/src/platform/mcp/oauth-server-routes.ts` (register, token). Test: the OAuth server test file (`packages/core/test/platform-mcp-oauth*.test.ts`).

- [ ] Test: 31 token requests with one client_id from one IP → the 31st is 429; 25 requests each from two client_ids from one IP → none 429; register 11 times from one IP → not 429.
- [ ] Implement: `oauth-token:${clientId}` 30/min after the client_id check is parsed (keyed by the raw value, capped length), `oauth-token-ip:${req.ip}` 600/min first; register 100/hour.
- [ ] Run the OAuth tests; commit.

### Task 2: Automatic clean-up

**Files:** Modify `packages/core/src/platform/mcp/connections.ts` (add `sweep(at)`), `packages/core/src/platform/mcp/oauth-clients.ts` (or the sweep, for unused clients), `packages/core/src/platform/main.ts` (hourly timer, unref), `packages/core/src/platform/storage/folder-mirror.ts` (`projectExclude`: `.studio/drafts`). Tests: connections test, folder-mirror test.

- [ ] Test `sweep`: expired token gone, live kept; revoked 31 days ago gone (tokens cascade), revoked 1 day ago kept; no live refresh for 31 days gone; live refresh kept; unused client older than 30 days gone, used one kept, new unused one kept; expired codes gone.
- [ ] Test `projectExclude('.studio/drafts', true)` is true and `.studio/other` false.
- [ ] Implement; wire `sweep` once at start and every hour in main.ts (errors logged, timer cleared on close like the others).
- [ ] Run; commit.

### Task 3: Ended draft previews and long parameters

**Files:** Modify the preview service holding `mintDraftPreview` (track sessions per draft dir; `endDraftPreviews(draftDir)`), `packages/core/src/server/draft-routes.ts` (call it after save and discard), `packages/core/src/platform/app.ts` and `packages/core/src/server/app.ts` (`maxParamLength: 2048`). Tests: draft routes / preview test; a route test with a 300-character parameter.

- [ ] Test: mint a draft preview, save the draft → the session no longer works (`/p/<token>` 404 or `isLive` false); same for discard; another draft's preview stays live.
- [ ] Test: a download or asset route with a 300-character name answers not 414.
- [ ] Implement; run; commit.

### Task 4: `open_draft(from_version)` and the contract guide

**Files:** Modify `packages/core/src/creatives/drafts.ts` (`open(..., formats?, fromVersion?)`), `packages/core/src/server/draft-routes.ts` (body `fromVersion`), `packages/core/src/platform/mcp/tools/drafts.ts` (`from_version` arg), `packages/core/src/platform/mcp/instructions.ts` (contract topic). Tests: drafts test, MCP drafts tool test, instructions test.

- [ ] Test: creative with v1 (file A=1) and v2 (A=2); open with fromVersion 1 → draft file A=1, view base 2; save → v3 with A=1, no conflict. A colleague's v3 meanwhile changing A → save reports A's unit as a conflict. Open again with fromVersion while a draft exists → error `draft-exists`. fromVersion 9 → `version-not-found`.
- [ ] Test: guide `contract` contains `validate_draft` and `copy_from_assets`, not `outputs/vN`; its composition part is contained in `CONTEXT_MD`.
- [ ] Implement: seed compositions from the chosen version, seeded hashes from the latest version's folders; the guide = an MCP intro + the composition part of `CONTEXT_MD` (split at its first composition heading).
- [ ] Run; commit.

### Final

- [ ] Typecheck and full vitest; one whole-branch review (most capable model); fix wave; ask the user before push.
