# Connector: the deferred items (short design)

Approved by the user on 2026-12-18. Four small, independent changes left over from the remote MCP (spec
`2026-12-17-remote-mcp-design.md`, "Deferred"). Each ships with its own test; one whole-branch review at the end.

## Why

The connector is live and released (v0.3.0). The deferred items are the ones that can bite real use: people behind one
address blocking each other, rows and bucket copies that only grow, links that look alive when they are not, downloads
that fail on long names, and a guide written for the server's own agent.

## 1. OAuth rate limits: a wide cap per address only

- `/oauth/token`: 600 a minute per IP; nothing per `client_id`. (Changed after the final review: a CIMD client id, such as
  claude.ai's, is the same for every person, so a per-client limit could be spent by anyone and block them all; and made-up
  ids would have filled the shared limiter.)
- `/oauth/register`: per IP 100 an hour (was 10).
- Both count in a limiter of their own, so a flood never evicts the sign-in windows (password, TOTP).
- `/oauth/authorize` (page and consent) unchanged: the person's own browser, already per user where it matters.
- Tokens and codes are long random values: guessing stays useless; the limits only protect the server.

## 2. Automatic clean-up

- Hourly (and at start), in the platform DB:
  - expired `mcp_tokens`, expired `mcp_codes`, `upload_links` past their keep window (already swept on use);
  - `mcp_connections` revoked more than 30 days ago, or with no refresh token live for 30 days (their tokens and upload
    links go with them by cascade);
  - `oauth_clients` older than 30 days that no connection uses (DCR and cached CIMD alike).
- The bucket mirror excludes `.studio/drafts` (Claude's drafts are temporary). Cost, accepted by the user: a restore from
  the bucket loses drafts not saved yet; saved versions are all kept.

## 3. Links and long names

- A draft's live preview sessions end when the draft is saved or discarded: `/p/<token>` then shows the ended page (404).
- Fastify `maxParamLength` 2048 on the platform app and the workspace app: a route parameter longer than 100 characters
  (a long file name, encoded) no longer answers 414.

## 4. Claude's tools

- `open_draft` takes `from_version` (a version number). Only for a new draft: the compositions are seeded from that
  version, while the base (and the seeded hashes the conflict check uses) are the latest version's, so the save makes the
  next version and a colleague's change since is still a conflict. With a draft already open: an error asking to save or
  discard it first. `work/` is seeded as today (it is not versioned).
- Guide topic `contract` is written for the person's Claude: the parts about turns, `outputs/vN` and the project folder
  become the draft, `validate_draft` and `copy_from_assets`; the composition rules are the same text as `CONTEXT_MD`'s.

## Approaches

Only item 4 had a real alternative: telling Claude to copy an old version by hand (`read_version` + `write_file`) instead
of `from_version`. Rejected: binary files in a composition cannot be copied that way, and every copy would look like a
change of its own. The rest have one sensible way.

## Left to the builder

Names, where the sweep lives, the exact text of the guide's draft part, the messages.
