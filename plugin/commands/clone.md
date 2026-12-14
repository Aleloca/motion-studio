---
description: Clone a Motion Studio project into a local folder to work on it
argument-hint: "[server] [project name]"
---

Clone a Motion Studio project following the motion-studio skill.

1. If no server is signed in (`whoami` says so), ask the user for the server address when it is not given below, then call `login` and wait until they approve it in the browser.
2. If the project is not given or not clear, call `list_projects` and ask which one (and which workspace, when the name is in more than one).
3. Call `clone_project` with the workspace and the project (and a folder, if the user named one).

Finish with the folder, the creatives and their latest versions as the clone listed them, and remind the user to `lock` a creative before editing it.

Arguments: $ARGUMENTS
