# Client review links: live check

Date: 2026-12-11. Machine: macOS, system Chrome and FFmpeg, Claude Code as installed. Branch `feat/server-review-links`.

## Automated live check

Command (from the repository root; it uses real Claude quota):

```bash
MS_LIVE=1 pnpm vitest run packages/core/test/platform-review-e2e.test.ts
```

What it does is described in `CONTRIBUTING.md` ("The live check of phase 5").

### Results

Status: **NOT PASSED YET**. There were three runs, the cap set for Task 7. In all three, the failure came from the test harness, not the product.

What worked in every run, through HTTP only:
- The account was added through the admin route; the server checked the token with one real turn.
- The workspace was created and the account assigned to it.
- The creative was created and its v1 (written by the test) rendered with Chrome.
- The Italian link was created.
- Round 1 was published through the team route: the `review-publish` job succeeded, the round was recorded, and its media copy was in the bucket (`MemoryObjectStore`).
- The client read the state with its client key, and the signed media answered 206 to a Range request.
- The client added two notes (one at 1.5 s and the point 50% × 25%, one on the whole video) and sent «Chiedi modifiche».
- The creative turn started and ended `succeeded`.

What failed:
- Runs 2 and 3 were traced. In both, the agent called `check_feedback`, read both notes and planned the change (background `#000000` → blue).
- To write the new version it needed two permission cards: Write of `outputs/v2/compositions/instagram-post-1x1/composition.json`, and a Bash `mkdir … && sed …`. The bridge's `approve` answered **500 «Errore interno di Motion Studio»** each time, so no card reached the starter (0 approval requests).
- The agent then stopped on purpose without replying or publishing, and said why in the chat: «Se rispondessi alle note o pubblicassi adesso, il cliente riceverebbe come "v2" un video che ha ancora lo sfondo nero». So there was no round 2, no reply, and no `review.replied`.

Cause:
- Found in run 3, with a temporary log line in the bridge's catch (since removed): `Error: test isolation: defaultConfigDir() needs MOTION_STUDIO_CONFIG_DIR in the temp folder under vitest`.
- The stack was `ApprovalBroker.request` → `ruleFor` → `safeDir` → `defaultConfigDir`.
- `startPlatformServer` sets the process's `TMPDIR` to `<dataDir>/tmp`. After that, the test isolation's `MOTION_STUDIO_CONFIG_DIR` is no longer "in the temp folder", and the vitest-only guard throws.
- Outside vitest, `defaultConfigDir()` does not throw.

Fix:
- The test now sets `MOTION_STUDIO_CONFIG_DIR` inside the new temp folder right after the server starts, and puts it back afterwards.
- Checked without Claude: after `startPlatformServer`, `ApprovalBroker.request` for that Write threw before the fix and does not throw after it.
- The data folder is also taken by its real path. macOS's temp folder sits behind `/var` → `/private/var`, and the production server's data folder is a real path.

Still to do: **one more live run** with the fixed test. Expected: 4 passed.

Run 1 had no trace of the agent's tool calls (the test added it for run 2). It ended the same way: the turn succeeded, no card was shown, and there was no round 2.

No output showed the Claude token or the link's token. The tests count them in the audit and the server log, and mask them in every message.

## Manual check with `pnpm platform:dev` — da fare a mano

Start the server as in `CONTRIBUTING.md` ("Running the platform server locally"), with the web build (`pnpm --filter @motion-studio/web build`). Use a workspace with a Claude account, and a creative with at least one rendered version.

Squadra (finestra normale):
- [ ] Scheda **Cliente**: «Crea il link per il cliente» (Italiano), then Copia and Apri.
- [ ] «Pubblica per il cliente»: version, formats, changelog. While it runs, the progress «Pubblico per il cliente N%» shows. Then round 1 shows «In attesa del cliente».

Cliente (finestra privata, link copiato):
- [ ] The player shows the video. The format picker works, and so does the language picker if the brief has languages.
- [ ] Pause the video, then click on a point: «Come ti chiami?» appears, then the note. A note on the whole video also works. Edit and delete your own note.
- [ ] Open the same link in a second private window with another name: the first person's notes cannot be edited or deleted there.
- [ ] «Chiedi modifiche» with a message, then the line «Inviato. Riceverai la prossima versione su questo stesso link.».

Squadra:
- [ ] The toast «<nome> ha chiesto modifiche a <titolo>» appears, and «Apri» opens the Cliente tab.
- [ ] The markers on the timeline and the points on the frame match the notes; picking a note in the list seeks to its time.
- [ ] Reply «Risolta» / «Risposta»: the round becomes «Importata».
- [ ] A creative turn with the agent: «leggi le note del cliente, cambia … come chiesto, pubblica per il cliente e rispondi a ogni nota». The «Pubblicare per il cliente?» card appears without the «Servizio esterno» label. At the end of the turn the chat says «Pubblicato per il cliente: giro 2, versione N».
- [ ] A viewer: sees the tab, plays the video, downloads the files; cannot create, publish or reply.

Cliente:
- [ ] Reload: «Novità nella versione 2» shows the changelog and the replies to the notes of version 1.
- [ ] «Approva»: the team gets the toast «… ha approvato …».
- [ ] Sola lettura (from the team): the client watches but cannot write. Disattiva, then Rigenera: the old link shows only «Questo link non è più attivo».

Write here what was seen (date, browser, anything that did not match).
