# Plugin per Claude Code locale: controllo a mano

Data: 2026-12-14. Ramo `feat/server-local-plugin` (fase 7 del server). Le prove automatiche coprono le parti una per una (server con un'API finta per il plugin, git vero, blocchi con un orologio finto); questo controllo prova il giro intero con una persona e un Claude Code vero.

## Controllo a mano — da fare a mano

**Stato (2026-12-14): non ancora fatto.** Serve una persona con Claude Code installato, un'app di autenticazione (TOTP) e git 2.38 o successivo (decisione 2207). Va fatto prima di unire il ramo.

Prima di iniziare, dalla radice del repository:

```bash
pnpm install
pnpm --filter @motion-studio/composition-runtime build
pnpm build:plugin
pnpm --filter @motion-studio/web build
DATA_DIR=/tmp/ms-plugin-check SECRET_KEY=$(openssl rand -hex 32) ADMIN_EMAIL=admin@example.test \
  PLATFORM_INSECURE_COOKIES=1 MS_DEV_UI_ORIGIN=http://localhost:5173 pnpm dev
```

`DATA_DIR` deve essere una cartella nuova. Il server ascolta su `http://127.0.0.1:4400` e Vite su `http://localhost:5173`. Usa Chrome o Firefox.

Prepara il server: apri il link `First admin invite: …` stampato dal terminale, crea l'amministratore, accendi la 2FA in **Account**, crea uno spazio di lavoro e un progetto con almeno una creatività che abbia una versione (con l'agente, con un account Claude dello spazio di lavoro, oppure importando un progetto che ne ha già una). Per il passo 8 serve una chiave OpenAI nello spazio di lavoro; per il passo 10, un link di revisione creato nella scheda **Cliente** della creatività. Per il passo 7 serve una seconda persona, oppure un secondo browser con lo stesso amministratore.

### 1. Installare il plugin dal marketplace locale
- [ ] In Claude Code, aperto in una cartella vuota: `/plugin marketplace add <percorso di questo repository>`, poi `/plugin install motion-studio@motion-studio`. Riavvia Claude Code se lo chiede.
- [ ] `/mcp` elenca il server `motion-studio` connesso; i comandi `/motion-studio:clone`, `/motion-studio:feedback` e `/motion-studio:export` compaiono nell'elenco dei comandi.

### 2. Accedere, con la 2FA
- [ ] Chiedi a Claude di accedere a `http://127.0.0.1:4400`. Si apre il browser sulla pagina «Collega Claude Code» del server.
- [ ] Un codice TOTP sbagliato è rifiutato; un codice nuovo approva e la pagina dice di tornare a Claude Code.
- [ ] `whoami` mostra server, email e lo spazio di lavoro con il ruolo.
- [ ] `~/.config/motion-studio/credentials.json` ha permessi `0600` (`ls -l`); il token non compare nella conversazione.
- [ ] In **Account → Computer collegati con Claude Code** compare il computer.

### 3. Clonare
- [ ] `/motion-studio:clone` con il nome del progetto: Claude lo trova e lo clona.
- [ ] La cartella ha `.motion-studio.json`, `.motion-studio/` (con `.gitignore` = `*`), `.studio/context.md`, `brand/brand-kit.json` e le composizioni dell'ultima versione in `creatives/<c>/outputs/v<N>/compositions/<formato>/`.

### 4. Prendere il blocco
- [ ] Chiedi a Claude di lavorare sulla creatività: chiama `lock`.
- [ ] Nel browser, la creatività mostra la persona come chi la modifica, con «(Claude Code)».

### 5. Modificare una composizione con Claude
- [ ] Chiedi un cambio visibile (per esempio il colore di sfondo o un testo). Claude scrive la bozza in `outputs/v<N+1>/compositions/<formato>/`, non nella versione `v<N>`.

### 6. Controllare, vedere, inviare
- [ ] `validate` risponde «Ready to push» (prova anche a rompere un campo di `composition.json`: il problema è elencato con `<creatività>/<formato>:`).
- [ ] `preview` dà un link su `127.0.0.1`: la composizione si muove nel browser con il cambio fatto.
- [ ] `push` con un messaggio: nel browser compare una nuova versione con l'etichetta «Claude Code · <nome>» e la richiesta uguale al messaggio; il blocco è libero.
- [ ] Nella cronologia git del progetto (o nell'audit dello spazio di lavoro) il commit è attribuito alla persona.

### 7. Un invio dietro al server è rifiutato
- [ ] Nel browser (o con la seconda persona) fai una nuova versione della stessa creatività, per esempio una modifica diretta.
- [ ] Senza fare pull, Claude cambia di nuovo la composizione e chiama `push`: la risposta dice che qualcuno ha cambiato il progetto e di fare pull. I file locali restano come erano.
- [ ] `pull`, poi `validate` e `push`: questa volta passa.

### 8. Un'immagine a pagamento dopo la conferma
- [ ] Chiedi un'immagine generata: Claude chiama `generate_image` senza conferma e ti dice il costo stimato.
- [ ] Rispondi di sì: l'immagine compare in `assets/` (dopo il pull fatto dallo strumento) e nei consumi dello spazio di lavoro, senza una scheda di approvazione nel browser.
- [ ] Se rispondi di no, non si spende niente.

### 9. Esportare
- [ ] `/motion-studio:export` della creatività: dopo il render i file sono in `~/Downloads/Motion Studio/<progetto>/<creatività>/`.
- [ ] Una seconda esportazione non sovrascrive: i nuovi file hanno ` (2)`.

### 10. Il giro con il cliente
- [ ] Pubblica una versione sul link di revisione dal browser, apri il link come cliente (finestra anonima), lascia due note e premi «Chiedi modifiche».
- [ ] `/motion-studio:feedback`: Claude legge le note, fa le modifiche, controlla e invia, poi chiede prima di pubblicare; pubblica solo dopo il sì.
- [ ] Il cliente vede il nuovo giro con il changelog, e ogni nota ha una risposta nella lingua del link.

### 11. Revocare da Account
- [ ] In **Account → Computer collegati con Claude Code** revoca il computer.
- [ ] La chiamata successiva del plugin (per esempio `status` o `pull`) chiede di accedere di nuovo con `login`, senza un errore grezzo né una richiesta di credenziali di git.
- [ ] Dopo `login` di nuovo, tutto funziona.

Scrivi qui cosa hai visto (data, sistema, versione di Claude Code e di git, quello che non tornava).
