---
description: Open a Motion Studio creative's draft to work on it
argument-hint: "[project] [creative]"
---

Open a creative's draft on the Motion Studio server, following the motion-studio skill.

1. If the `motion-studio` tools are missing, the connector is not added: tell me to run `claude mcp add --transport http motion-studio https://<your server>/mcp` and restart Claude Code, then stop.
2. If the project or the creative is not given or not clear, call `list_projects` (and `list_creatives`) and ask which one (and which workspace, when the name is in more than one).
3. Call `get_creative` to read its brief and versions, then `open_draft` for it.

Finish with the draft's formats and files as `open_draft` listed them, the version it starts from, and remind me that `save_draft` makes the next version and `discard_draft` drops it.

Arguments: $ARGUMENTS
