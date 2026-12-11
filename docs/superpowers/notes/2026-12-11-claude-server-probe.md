# Claude Code server probe

Date: 2026-12-11. Claude Code version: 2.1.341 (macOS). Script: `pnpm claude:probe` (`scripts/claude-probe.ts`).

Status: PARTIAL. The token in `.env` (`CLAUDE_TEST_OAUTH_TOKEN`) is well formed (non-empty, no stray whitespace, plain token characters), but the API rejected it in every turn with `Failed to authenticate. API Error: 401 OAuth access token is invalid.` It is probably revoked or expired; a new one from `claude setup-token` is needed. Questions 1, 2 and 5 were measured without a working model call. Questions 3, 4 and 6 need a working token: they are "probe pending" and use the fallbacks below. Re-run `pnpm claude:probe` after replacing the token and update this file.

## 1. Authentication

Measured with a fresh `CLAUDE_CONFIG_DIR`:

- Good-format token: `claude auth status` exits 0 and prints JSON with `loggedIn: true`, `authMethod: "oauth_token"`.
- Corrupted token: the same, exit 0, `loggedIn: true`. `auth status` does NOT contact the API, so it cannot tell "ok" from "invalid".
- No token: exit 1, `loggedIn: false`, `authMethod: "none"`. This is the only thing `auth status` can detect (token absent).
- A real turn with an invalid token (`claude -p ... --output-format stream-json --verbose`): process exit 1, and the `result` event has `is_error: true` and `result: "Failed to authenticate. API Error: 401 OAuth access token is invalid."`, with zero usage and zero cost. The session id is still created.
- Docs: the `system/api_retry` event has `error: "authentication_failed"` for this class of failure.

Use in the plan: check a stored account token with a real one-word turn (`-p "reply ok" --model haiku --max-turns 1`), never with `auth status`. "ok" = exit 0 and `result.is_error` false. "invalid" = `is_error` true and the result text starts with `Failed to authenticate` (or contains `401`). Use `auth status` only to detect a missing token (exit 1 / `loggedIn:false`).

## 2. Where the session lives

Measured: `<CLAUDE_CONFIG_DIR>/projects/<escaped cwd>/<sessionId>.jsonl`. The escaping replaces every character that is not a letter or digit with `-` (slashes, dots, underscores, spaces all become `-`; consecutive ones are not merged, so `/a/b.c d` becomes `-a-b-c-d`). The cwd is the resolved real path: a temp folder under `/var/...` on macOS appears as `-private-var-...`. The file is written even when the turn fails with a 401.

Very long cwd paths may be truncated or hashed by Claude Code (not measured), which is why the recipe below matches by id instead of trusting the computed folder name.

Use in the plan: compute the folder as `realpath(cwd).replace(/[^a-zA-Z0-9]/g, '-')`; do not rely on this to find a session, but list `<configDir>/projects/*/<sessionId>.jsonl` (match by session id) when copying a session.

## 3. Moving a session to another account

Partly measured. With the session file copied into a second empty config folder, `--resume <id>` finds it (same session id returned, no "No conversation found" error). Without the copied file, resume fails with stderr `No conversation found with session ID: <id>` (exit 1). Hypothesis (only the lookup was observed): the `.jsonl` is the whole state, so a different config folder is enough. Whether the model sees the history (answers "what did I ask before?") could not be checked because the token was rejected: probe pending.

Use in the plan: (fallback) copy `projects/<escaped cwd>/<id>.jsonl` into the new account's config dir (same relative path, same cwd) and pass `--resume <id>`; treat "No conversation found" as "start a new session". Confirm the history is kept once a working token is available.

## 4. Token scrubbing

Not measured (no model call, so no Bash tool run): probe pending. Counts: none.
Docs: `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` removes credentials from the environment of Bash commands, hooks and stdio MCP servers, recognizing them by variable name or value shape; it also removes `CLAUDE_CONFIG_DIR` from them. A name containing `TOKEN` is removed (the docs' example is `NPM_TOKEN`), so `CLAUDE_CODE_OAUTH_TOKEN` should be removed, but this is not verified. `GITHUB_TOKEN`/`GH_TOKEN` are kept. On Linux it also isolates the PID namespace and disables the default hidden-credentials list.

Use in the plan: Q4 is a HARD GATE. Task 5 sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` on every run (derived from the docs only; its name and behaviour are unverified). The sandbox restricts files and network, not environment variables, so it is not a substitute. Deny rules on `env`/`printenv` are bypassable (any other command or script can read the environment) and are NOT a mitigation. Before phase 4 merges, a re-run of this probe with a valid token, plus Task 10's live test, must measure count 0 for `env | grep -c CLAUDE_CODE_OAUTH_TOKEN` in Bash with the sandbox on. If the count is not 0, stop and redesign (for example, give credentials through the account's config folder instead of the environment).

## 5. Setting sources

Measured: with `cwd=<project>/sub` and a hook in `sub/.claude/settings.json` (UserPromptSubmit writing a marker file), the hook RAN with default sources and did NOT run with `--setting-sources user`. Docs add that `claude -p` runs project hooks even in a never-trusted folder, and `--bare` skips them.

Use in the plan: always pass `--setting-sources user` for server runs so a project's own `.claude/settings.json` (hooks, MCP, permissions) cannot run code; supply the server's own rules through `--settings`.

## 6. Rate-limit events

Observed: no `rate_limit_event` appeared (0 events), because every turn failed authentication before reaching the usage check. A limit cannot be forced.
Docs (Agent SDK reference): event shape `{ type: "rate_limit_event", rate_limit_info: { status: "allowed" | "allowed_warning" | "rejected", resetsAt?: number (unix seconds), utilization?: number (0..1), errorCode?: "credits_required", canUserPurchaseCredits?, hasChargeableSavedPaymentMethod?, overageEnabled? }, uuid, session_id }`. `allowed_warning` = approaching the limit; `rejected` = the limit was hit. Window types: five_hour, seven_day, seven_day_opus, seven_day_sonnet, overage. The exact result text when a usage limit stops a turn was not found in the docs; not observed.

Use in the plan (fallback, not observed): limited = a `rate_limit_event` with status `'rejected'`, OR a `result` with `is_error` true whose text matches `/usage limit|rate limit|limit reached/i`. Reset time = `resetsAt` (unix seconds) when present, else now + 1 hour. `errorCode: "credits_required"` counts as limited too; `allowed_warning` is only a warning.
