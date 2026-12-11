# Client review links: live check

Date: 2026-12-11. Machine: macOS, system Chrome and FFmpeg, Claude Code as installed. Branch `feat/server-review-links`.

## Automated live check

Command (from the repository root; it uses real Claude quota):

```bash
MS_LIVE=1 pnpm vitest run packages/core/test/platform-review-e2e.test.ts
```

What it does is described in `CONTRIBUTING.md` ("The live check of phase 5").

### Results

Status: **PASSED** on the 4th run (2026-12-11, macOS, system Chrome): `Tests 4 passed (4)`.

Output of the passing run:

```
live check: 1 approval requests; tools: use ToolSearch | use Bash | use mcp__studio__report_progress | use mcp__studio__check_feedback | use Read | use Bash | use mcp__studio__name_formats | use mcp__studio__validate_composition | use mcp__studio__preview_frames | use mcp__studio__reply | use mcp__studio__share_with_client; text: Ho finito la versione 2 e sta per essere pubblicata per il cliente.
live check: round 2 = v2, changelog: "Versione 2: lo sfondo, prima nero, è ora blu (#1d4ed8), come richiesto. Il resto del video è invariato."
live check: reply (resolved) "Fatto: lo sfondo nero è ora blu (#1d4ed8) per tutta la durata del video." — Anna Rossi (agente)
live check: reply (resolved) "Grazie! Il resto del video è rimasto invariato." — Anna Rossi (agente)
 ✓ test/platform-review-e2e.test.ts (4 tests)
```

What passed:
- The agent followed the intended order: `check_feedback`, the change, `reply`, then `share_with_client`.
- The one card was the publish card, and the starter approved it.
- Round 2 was published when the turn ended. Its changelog is in Italian.
- Both notes of round 1 got a reply (`resolved`, signed «Anna Rossi (agente)»), and round 1 is `imported`.
- The audit holds `review.sent` (from the client), `review.published` twice and `review.replied`.
- Neither the Claude token nor the link's token appears in the audit or the server log. No output showed either token.

#### The first three runs (failed: a test-harness defect)

The setup worked in every run: the account check, the v1 render, the link, round 1, the media (206), the client's notes and «Chiedi modifiche».

In runs 2 and 3, which were traced, the agent read the notes with `check_feedback`. It could not write v2, because every permission card answered **500 «Errore interno di Motion Studio»** (0 cards reached the starter). It then stopped on purpose without replying or publishing.

Cause:
- `startPlatformServer` sets the process's `TMPDIR` to `<dataDir>/tmp`.
- After that, the vitest-only guard of `defaultConfigDir()` rejects the isolation's `MOTION_STUDIO_CONFIG_DIR` and throws. The stack was `ApprovalBroker.request` → `ruleFor` → `safeDir` → `defaultConfigDir`.
- Outside vitest it does not throw.

Fix in the test: `MOTION_STUDIO_CONFIG_DIR` is moved into the new temp folder right after the start, and the data folder is taken by its real path.

Open for the final review: on the server, the broker falls back to the single-user app's config folder.

## Manual check with `pnpm platform:dev` — da fare a mano

**Status (2026-12-11, after the final review's fix wave): not done yet.** No person has run it; it needs a person with two browsers, so it is not automated (ruling F-B, decision 2157). The fix wave changed the client page: a note on a point now starts with «Lascia una nota su questo momento» (the steps below say so).

Start the server as in `CONTRIBUTING.md` ("Running the platform server locally"), with the web build (`pnpm --filter @motion-studio/web build`). Use a workspace with a Claude account, and a creative with at least one rendered version.

Squadra (finestra normale):
- [ ] Scheda **Cliente**: «Crea il link per il cliente» (Italiano), then Copia and Apri.
- [ ] «Pubblica per il cliente»: version, formats, changelog. While it runs, the progress «Pubblico per il cliente N%» shows. Then round 1 shows «In attesa del cliente».

Cliente (finestra privata, link copiato):
- [ ] The player shows the video. The format picker works, and so does the language picker if the brief has languages.
- [ ] The first click on the video plays it (no name prompt). On a phone, the player's own play button works when paused.
- [ ] Press «Lascia una nota su questo momento»: the video pauses and «Come ti chiami?» appears; then tap or click a point of the frame and write the note. «Annulla» and Esc leave note mode. A note on the whole video also works. Edit and delete your own note.
- [ ] Open the same link in a second private window with another name: the first person's notes cannot be edited or deleted there.
- [ ] «Chiedi modifiche» with a message, then the line «Inviato. Riceverai la prossima versione su questo stesso link.».

Squadra:
- [ ] The toast «<nome> ha chiesto modifiche a <titolo>» appears, and «Apri» opens the Cliente tab.
- [ ] The markers on the timeline and the points on the frame match the notes; picking a note in the list seeks to its time.
- [ ] While the client is still writing, the newest round has no «Rispondi» and says «Il cliente sta ancora scrivendo: potrai rispondere quando invia.». After «Chiedi modifiche», reply «Risolta» / «Risposta»: the round becomes «Presa in carico», and the tab's count keeps the notes still open. The note numbers match the client page's.
- [ ] A creative turn with the agent: «leggi le note del cliente, cambia … come chiesto, pubblica per il cliente e rispondi a ogni nota». The «Pubblicare per il cliente?» card appears without the «Servizio esterno» label. At the end of the turn the chat says «Pubblicato per il cliente: Versione 2 (vN)».
- [ ] A viewer: sees the tab, plays the video, downloads the files; cannot create, publish or reply.

Cliente:
- [ ] Reload: «Novità nella versione 2» shows the changelog and the replies to the notes of version 1.
- [ ] «Approva»: the team gets the toast «… ha approvato …».
- [ ] Sola lettura (from the team): the client watches but cannot write. Disattiva, then Rigenera: the old link shows only «Questo link non è più attivo».

Write here what was seen (date, browser, anything that did not match).
