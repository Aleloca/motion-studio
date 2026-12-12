# App desktop come guscio del server: controllo a mano

Data: 2026-12-12. Ramo `feat/server-desktop-shell` (fase 6 del server). Le prove automatiche coprono le parti una per una; questo controllo prova il giro intero con una persona.

## Controllo a mano — da fare a mano

**Stato (2026-12-12): non ancora fatto.** Serve una persona: due persone, oppure una persona con due browser (decisione 2177). Va fatto prima di unire il ramo.

Prima di iniziare, dalla radice del repository:

```bash
pnpm install
pnpm --filter @motion-studio/web build
DATA_DIR=/tmp/ms-check SECRET_KEY=$(openssl rand -hex 32) ADMIN_EMAIL=admin@example.test \
  PLATFORM_INSECURE_COOKIES=1 MS_DEV_UI_ORIGIN=http://localhost:5173 pnpm dev
```

`DATA_DIR` deve essere una cartella nuova. Il server ascolta su `http://127.0.0.1:4400` (con la build web) e Vite su `http://localhost:5173`; l'anteprima è su `http://preview.localhost:4400`. Usa Chrome o Firefox: Safari non risolve `*.localhost`.

### 1. Server e primo amministratore
- [ ] Il terminale stampa `First admin invite: …/invite/<token>`. Apri il link, crea l'amministratore e accedi.
- [ ] In **Amministrazione** crea uno spazio di lavoro, poi un progetto. Aggiungi un account Claude allo spazio di lavoro se vuoi creare una creatività con l'agente (altrimenti importa un progetto che ne ha già una).

### 2. Anteprima dal vivo nel browser
- [ ] In Chrome apri una creatività con una versione: l'anteprima dal vivo parte e si vede muoversi.
- [ ] Negli strumenti per sviluppatori, l'indirizzo della cornice dell'anteprima è su `preview.localhost` (non su `127.0.0.1` né su `localhost:5173`).

### 3. Eliminare una creatività
- [ ] Dal menu **…** di una creatività, «Elimina…», poi «Sposta nel Cestino»: la creatività sparisce dalla lista.
- [ ] La sua cartella compare in `<DATA_DIR>/trash/<id dello spazio>/<data>-<8 caratteri>/`.

### 4. Esportare e scaricare
- [ ] Esporta due formati. A fine esportazione il messaggio dice quanti file sono pronti.
- [ ] «Scarica lo zip (…)» (con la dimensione) salva uno zip che si apre e contiene i due file.
- [ ] «Scarica» su una riga salva un solo file.

### 5. App desktop
Lascia il server acceso e, in un altro terminale:

```bash
pnpm --filter motion-studio-desktop build
pnpm --filter motion-studio-desktop dev
```

- [ ] Alla prima apertura compare la pagina dell'indirizzo del server.
- [ ] Un indirizzo sbagliato mostra il suo messaggio (per esempio `http://example.com` chiede un indirizzo https://; `studio.example.com/percorso` chiede solo l'indirizzo, senza percorso; un server che non risponde dice che non si raggiunge).
- [ ] `http://127.0.0.1:4400` si collega e mostra l'accesso del server.
- [ ] Accedi con l'amministratore del passo 1.
- [ ] L'anteprima dal vivo di una creatività parte anche nell'app.
- [ ] Dopo un'esportazione, «Salva in una cartella…» chiede una cartella e ci scrive i file. Un secondo salvataggio nella stessa cartella aggiunge ` (2)` ai nomi, senza sovrascrivere.
- [ ] Nello spazio di lavoro, «Importa una cartella» importa la cartella di un progetto fatto con l'app 0.1.x (con `project.json` e `.git`): il progetto compare nella lista.
- [ ] «Cambia server…» (nel menu dell'app su macOS, nel menu «Aiuto» su Windows e Linux) torna alla pagina dell'indirizzo.

### 6. Il pacchetto npm
- [ ] `pnpm --filter @motion-studio/cli build`, poi `node apps/cli/dist/main.js`: stampa che Motion Studio ora funziona su un server ed esce. Con `LANG=it_IT.UTF-8` il messaggio è in italiano. (Dopo la pubblicazione della fase 8: `npx @motion-studio/cli`.)

Scrivi qui cosa hai visto (data, browser, sistema, quello che non tornava).
