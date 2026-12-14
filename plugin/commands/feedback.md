---
description: Apply the client's feedback on a Motion Studio creative and answer every note
argument-hint: "[creative]"
---

Run the client review loop on a creative of this folder's Motion Studio project, following the motion-studio skill. If the creative is not given below and the project has more than one, ask which.

1. Call `check_feedback`. If the client has not sent the round yet, tell me what is there and ask before applying it.
2. `pull`, then `lock` the creative, and apply every note in a new draft (`outputs/v<latest+1>/compositions/<format>/`).
3. `validate` until it is clean, then `push` with a message summing up the changes.
4. Tell me the new version and the changelog you would publish, in the link's language. Call `share_with_client` without `confirm`, show me its answer, and call it again with `confirm: true` only if I agree.
5. `reply` to every note in the link's language: `resolved` for the notes the new version deals with, `answered` (with the reason) for the others.

Creative: $ARGUMENTS
