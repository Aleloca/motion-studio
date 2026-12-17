---
description: Export a Motion Studio creative's files
argument-hint: "[creative] [version]"
---

Export a creative of a Motion Studio project with the `export` tool, following the motion-studio skill.

- The project and the creative: the ones named below, else the ones we are working on; if that is not clear, ask (`list_projects` and `list_creatives` help).
- The version: the one named below, else the creative's latest version (the tool's default). The ★ choice per format, across versions and variants, is exported from the app: say so if I ask for the starred files.
- Formats only if I named them.

Rendering can take minutes: if the answer is `{ job, done: false }`, call `wait_job` until it is done. Finish with the download links (they last 24 hours) and any format the export skipped.

Arguments: $ARGUMENTS
