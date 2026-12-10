---
stubwise:
  project: motionstudio
  backlogItem: e57e13cc-a3f8-4a6c-8452-8c1093e99887  # https://stubwise.thecove.it/#/p/MOST/requests?request=e57e13cc-a3f8-4a6c-8452-8c1093e99887
  ticket: 1  # https://stubwise.thecove.it/#/p/MOST/tasks?task=MOST-1
---

# Motion Studio su server: workspace, team, Claude Code integrato — design

Data: 2026-12-10. Stato: approvato dall'utente in chat (2026-12-10), dopo la revisione di un revisore indipendente. Le decisioni marcate **(utente)** sono state prese dall'utente in chat,
una per una; quelle marcate **(scelta mia)** sono proposte del designer da confermare o correggere.
Riferimento: il pivot di Prototyper (`~/git/prototyper`, `docs/DESIGN.md`, commit `f412b43`), da cui riprendiamo
login, 2FA, workspace, OAuth del plugin, git interno dei sorgenti e link di revisione per i clienti.

## 1. Intento

Oggi Motion Studio è un'app locale per una persona: il core (Fastify) gira sul computer dell'utente, ascolta solo su
loopback, tiene le chiavi nel portachiavi, lancia il Claude Code installato sul computer e salva i progetti in
`~/MotionStudio` come cartelle git.

Vogliamo che diventi **uno strumento di team su un server**: un server Motion Studio, installato da noi su Hetzner,
con workspace e persone; chiavi dei servizi, trascrizione e account Claude configurati **sul workspace**; file su
**S3**; un **audit log completo**; un **Claude Code integrato sul server** per chi non ce l'ha sul proprio computer;
e un **link di revisione per i clienti finali**. Browser, app desktop e Claude Code locale (con un plugin) diventano
tre modi di entrare nello stesso server.

Perché: lavorarci in più persone sugli stessi progetti, non dipendere dal computer e dall'abbonamento di ciascuno,
avere costi e chiavi sotto controllo del workspace, sapere chi ha fatto cosa, e chiudere il giro con il cliente senza
mandare file per email.

## 2. Obiettivi

1. **Server obbligatorio (utente).** Non resta una modalità solo locale: app desktop e browser lavorano sempre con un
   server.
2. **Workspace e persone (utente).** L'admin generale crea workspace e decide chi entra dove; dentro un workspace i
   ruoli sono **Admin**, **Membro**, **Sola lettura** (utente).
3. **Accesso come Prototyper (utente).** Email e password, 2FA (TOTP) facoltativa per browser e app, **obbligatoria
   per collegare un Claude Code locale**; l'admin generale può renderla obbligatoria per tutti.
4. **Claude Code integrato (utente).** Installato sul server. L'admin generale collega uno o più **account Claude** con
   un token di lunga durata (quello di `claude setup-token`, che non scade dopo poche ore) e assegna a ogni workspace
   uno o più account. Con più account: **rotazione con fallback** (il meno carico; al limite d'uso si passa al
   successivo; una conversazione già avviata resta sul suo account finché può) (utente).
5. **Claude Code locale (utente).** Chi ha Claude Code sul proprio computer installa il plugin, lavora su una **copia
   locale sincronizzata** del progetto (come il git interno di Prototyper) e usa i servizi del workspace passando dal
   server (utente).
6. **Tutto ciò che è configurazione di servizi sta sul workspace (utente):** chiavi di OpenAI, ElevenLabs, Pexels,
   Unsplash; motore di trascrizione; credenziali per leggere codebase. Browser, app e plugin non vedono mai le chiavi:
   le chiamate ai servizi passano dal server.
7. **Budget (utente).** Tetto mensile per workspace, per servizio o totale: avviso all'80%, blocco al 100%; resta la
   conferma prima di ogni chiamata a pagamento, con il costo stimato.
8. **Storage su S3 (utente).** Un bucket Hetzner per tutto il server, con prefisso per workspace e progetto; i file
   passano sempre dal server, con link firmati a scadenza, mai pubblici (utente).
9. **Render (utente).** L'export finale (mp4, immagini da consegnare) si fa **sempre sul server**; l'anteprima dal vivo
   resta nel browser/app con il runtime delle composizioni, come oggi.
10. **Coda con limiti configurabili (utente)** per esecuzioni dell'agente e render: un limite per il server e uno per
    workspace, con la posizione in coda visibile.
11. **Una creatività, una persona alla volta (utente).** Chi la modifica (o il cui agente ci lavora) la tiene
    bloccata; gli altri la vedono aggiornarsi dal vivo in sola lettura, con «la sta modificando Marco», e possono
    chiedere di subentrare.
12. **Audit log completo (utente):** azioni delle persone, ogni esecuzione dell'agente con i file toccati e gli
    strumenti usati, ogni chiamata a servizi esterni con costo stimato e account/chiave usata (mai i valori). Lo vede
    l'admin del workspace per il suo workspace e l'admin generale per tutto; conservazione 12 mesi configurabile, export
    CSV (utente).
13. **Link di revisione per i clienti, subito (utente).** Il cliente, senza account, guarda i video, lascia **note su
    un momento e un punto del fotogramma**, **approva** o chiede modifiche; **nessuna modifica diretta** di testi o
    immagini (utente). Stesso link per le versioni successive, con le novità e le risposte alle note.
14. **Trascrizione (utente):** Whisper (whisper.cpp) installato sul server, gratuito per tutti i workspace, più OpenAI
    ed ElevenLabs con le chiavi del workspace; l'admin del workspace sceglie il metodo predefinito.
15. **Brand da codebase (utente):** un repository git indicato per URL (con un token di lettura salvato sul workspace)
    che il server clona in sola lettura, oppure uno zip caricato; chi usa Claude Code locale può indicare una cartella
    sul proprio computer.
16. **Import dei progetti esistenti (utente)** da app e CLI/plugin, in un workspace scelto, con la storia git conservata.
17. **Release (utente):** il lavoro server esce come **nuova versione maggiore**; la linea 0.1.x (ultima: 0.1.5) resta
    congelata come ultima versione locale. Chi ha l'app 0.1.x non riceve la versione server con l'aggiornamento
    automatico (canale/feed di aggiornamento diverso). Su `main` la modalità locale si può togliere fin dalla fase 1:
    non deve restare funzionante durante le fasi.
18. **Deploy (utente):** una macchina Hetzner nuova e dedicata, un container Docker con HTTPS incluso (come
    Prototyper).

## 3. Non obiettivi

- Collaborazione in tempo reale sulla stessa creatività (cursori, fusione delle modifiche): c'è il blocco (§11).
- Modifica diretta dei contenuti da parte del cliente.
- Modalità solo locale, senza server.
- Un bucket o credenziali S3 per workspace.
- Più server federati, worker di render separati: un solo server (la coda resta pronta a crescere, non è un obiettivo).
- Fatturazione verso i workspace: il budget è un tetto, non un sistema di pagamento.

## 4. Anti-obiettivi (cose che lo renderebbero un fallimento anche se funziona)

- Una chiave di un servizio, un token di un account Claude o le credenziali S3 che arrivano a un browser, all'app, al
  plugin locale o **all'agente** (oggi l'agente non vede le chiavi: deve restare così).
- Un agente che gira sul server e può leggere o scrivere fuori dal proprio progetto: altri workspace, il database,
  i dati del server, i token degli account.
- Un file che esiste solo sul disco del server: se il disco si perde, si perde lavoro.
- Spese a pagamento senza conferma o oltre il budget.
- Un'azione rilevante (configurazione, chiave, membro, spesa, export, link al cliente) che non lascia traccia
  nell'audit.
- Perdere quello che il core fa bene oggi: validazione delle composizioni, versioni con git, varianti, lingue, render
  affidabile, i ~8.300 test.

## 5. Vincoli

- **Codice esistente.** Il core (`packages/core`) è già un server Fastify con API REST, WebSocket (`event-hub`), coda di
  lavori (`jobs/job-queue.ts`), render (`render/`), registro dei costi (`usage/`), conferma delle spese
  (`approvals/confirm-paid.ts`), permessi dell'agente (`approvals/broker.ts`), sandbox dell'agente
  (`agent/sandbox.ts`: sandbox-exec su macOS, bubblewrap su Linux) e un MCP `studio` (`packages/mcp-studio`) con cui
  l'agente chiede al core di fare il lavoro (chiavi comprese). La UI (`packages/web`) è già un client del core. L'app
  desktop (`apps/desktop`) oggi avvia il core nello stesso processo e ne apre l'indirizzo in una finestra. Il design
  riusa tutto questo.
- **Account Claude.** L'utente ha scelto di collegare account Claude con token di lunga durata e di condividerli tra
  le persone di un workspace. Se sono abbonamenti personali (Pro/Max), verificare che l'uso sia ammesso dai termini del
  piano è responsabilità dell'utente; con un piano Team (un account per persona) il problema non si pone. Il design
  funziona con entrambi.
- **Licenza e natura del progetto:** open source (MIT), self-hosted: noi installiamo il nostro server su Hetzner, e
  chiunque altro può installare il proprio.
- **Fiducia tra workspace (utente):** i workspace di un server sono **gruppi interni di un solo team**, che si fida. Va
  protetto il server dall'agente (dati, database, vault, S3, token: §10); non serve una separazione forte dei
  workspace tra loro. Un account Claude può essere assegnato a più workspace e tenere una sola cartella di sessioni.
- **Node 22+**, pnpm, TypeScript, Fastify 5, React 19: lo stack resta questo.
- **Claude Code sul server** è un binario di terze parti con il suo formato di sessioni (`CLAUDE_CONFIG_DIR`): il core
  già ne gestisce versioni e capacità (`agent-capabilities.ts`); la versione nell'immagine Docker è fissata.

## 6. Approcci considerati

**A. Il core diventa il server multi-workspace (scelto, scelta mia).** Aggiungiamo al core autenticazione, database,
workspace, ruoli, audit, vault delle chiavi, storage S3 e coda con limiti; le rotte attuali vengono messe sotto un
workspace e dietro i controlli di ruolo. `packages/web` diventa l'interfaccia servita dal server (con le schermate
nuove); l'app desktop diventa un guscio che apre il server; il plugin è un pacchetto nuovo, come in Prototyper.
*Pro:* un solo processo, un solo modello dei dati, si riusa tutto (rotte, test, render, agente); identità e audit
arrivano fino al singolo lavoro. *Contro:* va toccato quasi ogni punto del core che oggi assume "un utente, un
workspace, una cartella di configurazione" (configDir, vault, settings, workspace-store).

**B. Un server di controllo davanti a tanti core.** Un nuovo `apps/server` (stile Prototyper) gestisce login,
workspace, audit e S3, e avvia un core attuale per ogni workspace attivo, facendogli da proxy. *Pro:* il core cambia
poco. *Contro:* un processo pesante (render, agenti) per workspace; l'identità della persona si perde dentro il core,
quindi audit, ruoli, budget e blocchi vanno ricostruiti attraverso un proxy; due modelli dei dati da tenere allineati.

**C. Ripartire dal codice di Prototyper.** Prendere il suo server e portarci dentro i pezzi di Motion Studio. *Contro:*
butta via l'API e i test del core, che sono la parte più costosa del prodotto; Prototyper non ha agenti, render né
coda.

A è l'unico che tiene insieme audit fino al singolo strumento, blocchi e budget senza duplicare il modello. Da
Prototyper si **copiano** (adattandoli) i moduli di utenti, sessioni, 2FA, inviti, OAuth del plugin, git interno via
smart HTTP e certificati ACME.

## 7. Architettura

```
┌── Browser (UI web) ──┐  ┌── App desktop (guscio) ──┐  ┌── Computer con Claude Code ───────────┐
│ packages/web         │  │ finestra sul server,     │  │ plugin motion-studio: MCP locale,     │
│ servita dal server   │  │ menu, aggiornamenti,     │  │ skill, comandi; copia locale del      │
└──────────┬───────────┘  │ download, scelta file    │  │ progetto (.motion-studio/git)         │
           │ cookie        └───────────┬─────────────┘  └───────────────┬───────────────────────┘
           │ di sessione               │ cookie                         │ token MCP (OAuth + 2FA)
           ▼                           ▼                                ▼
┌──────────────────────────── Server Motion Studio (Docker, una macchina Hetzner) ───────────────────┐
│ Fastify (core esteso) · SQLite (node:sqlite) · cartella dati (DATA_DIR)                          │
│  /api/...           API dell'app, per workspace, con ruoli          /oauth/*  login del plugin     │
│  /api/v1/...        API del plugin (token)                          /git/*    sorgenti dei progetti│
│  /r/<token>         link di revisione per i clienti                 /ws       eventi dal vivo      │
│ Agente: Claude Code (versione fissata) in sandbox per esecuzione, account del workspace a rotazione│
│ Render: Chrome for Testing + ffmpeg · Whisper: whisper-cli + modelli · Coda con limiti             │
│ Vault: chiavi dei servizi e token degli account, cifrati con SECRET_KEY                            │
└───────────────┬───────────────────────────────────────────────┬────────────────────────────────────┘
                │ S3 API (credenziali solo sul server)          │ HTTPS verso i servizi (OpenAI,
                ▼                                               ▼ ElevenLabs, Pexels, Unsplash, git)
        Bucket S3 Hetzner: progetti, asset, export,     Servizi esterni, chiamati solo dal server
        media dei link di revisione, backup del DB
```

## 8. Concetti e modello dei dati

Database: **SQLite con `node:sqlite`** (come Prototyper) nella cartella dati, con backup periodico su S3 (§12).

- **Utente** (`users`): email, nome, password (scrypt), TOTP opzionale (segreto cifrato), `is_admin` (admin generale),
  disattivato sì/no. Il primo admin si crea da riga di comando/variabile d'ambiente, come in Prototyper.
- **Sessioni** (`sessions`), **inviti** (`invites`), **token API del plugin** (`api_tokens`), **codici OAuth**
  (`oauth_codes`): come Prototyper.
- **Workspace** (`workspaces`): nome, impostazioni (metodo di trascrizione, budget, limiti di coda del workspace,
  impostazioni dell'agente che oggi stanno in `.studio/settings.json`).
- **Membri** (`workspace_members`): utente, workspace, ruolo `admin | member | viewer`. L'admin generale vede e gestisce
  tutti i workspace anche senza esserne membro.
- **Account Claude** (`claude_accounts`): etichetta, token cifrato, tipo (abbonamento o chiave API: il core oggi
  distingue già i due metodi in `doctor.ts`), stato (attivo, al limite fino a…, errore), ultimo uso.
  **Assegnazioni** (`workspace_claude_accounts`): quali account può usare un workspace, in che ordine.
- **Segreti del workspace** (`workspace_secrets`): provider (`openai | elevenlabs | pexels | unsplash`), valore cifrato,
  chi l'ha impostato e quando. **Credenziali git** per le codebase (`workspace_git_credentials`): host, token cifrato.
- **Progetti**: restano cartelle con il formato di oggi (`project.json`, `brand/`, `assets/`, `creatives/`, `.studio/`,
  git), dentro la cartella del workspace sul server; la tabella `projects` li indicizza (id, workspace, nome, creato
  da) per ruoli, audit e link.
- **Blocchi** (`creative_locks`): creatività, chi la tiene (persona, esecuzione dell'agente o sessione del plugin),
  da quando, ultimo segnale di vita.
- **Esecuzioni dell'agente** (`agent_runs`): chi l'ha avviata, workspace, progetto/creatività, account Claude usato,
  inizio/fine, esito, costo riportato da Claude Code.
- **Utilizzo dei servizi** (`usage`): oggi `usage/usage-ledger.ts` su file; diventa una tabella per workspace, che
  alimenta budget e audit.
- **Link di revisione** (`review_links`), **giri di revisione** (`review_rounds`), **note** (`review_notes`),
  **risposte** (`review_replies`): §14.
- **Audit** (`audit_log`): §13.

## 9. Accesso, persone, ruoli

Come Prototyper per login (password, poi TOTP se attivo), inviti via link, blocco dopo troppi tentativi, cookie di
sessione `HttpOnly; Secure; SameSite=Lax`, controllo dell'`Origin` sulle richieste che modificano, CSP stretta.
L'admin generale ha in più l'interruttore «2FA obbligatoria per tutti» (utente).

Il `ui-token` di oggi (`server/ui-token.ts`) e il controllo «solo loopback» spariscono: l'autenticazione è la sessione.
Il token per esecuzione dell'MCP `studio` (bridge) resta: è come l'agente sul server parla al core.

Cosa può fare ciascuno:

| | Admin generale | Admin workspace | Membro | Sola lettura |
|---|---|---|---|---|
| Utenti, workspace, assegnare persone ai workspace | ✓ | — | — | — |
| Account Claude: collegare, assegnare ai workspace | ✓ | vede quali sono assegnati | — | — |
| Limiti della coda del server, bucket S3, 2FA obbligatoria | ✓ | — | — | — |
| Membri e ruoli del proprio workspace | ✓ | ✓ | — | — |
| Chiavi dei servizi, budget, trascrizione, credenziali git, limiti di coda del workspace | ✓ | ✓ | — | — |
| Audit del workspace | ✓ | ✓ | — | — |
| Audit di tutto il server | ✓ | — | — | — |
| Progetti e creatività: creare, modificare, agente, export, import, link ai clienti | ✓ | ✓ | ✓ | — |
| Vedere progetti, versioni, anteprime, export, note dei clienti; scaricare gli export | ✓ | ✓ | ✓ | ✓ |
| Collegare un Claude Code locale | ✓ | ✓ | ✓ | — (scelta mia) |

Chi è in più workspace li sceglie da un selettore nella UI, come in Prototyper.

## 10. Claude Code integrato

**Account.** L'admin generale incolla il token di lunga durata di un account (ottenuto con `claude setup-token`) o una
chiave API; il server lo prova (`claude auth status`, come fa oggi il Doctor) prima di salvarlo. Il token resta nel
vault; all'agente arriva solo come variabile d'ambiente del proprio processo (`CLAUDE_CODE_OAUTH_TOKEN` o
`ANTHROPIC_API_KEY`), mai in file che l'agente possa leggere.

**Scelta dell'account per un'esecuzione (utente: rotazione con fallback).**
1. Una conversazione già avviata (resume di una sessione) riparte sull'account che l'ha creata, se non è al limite.
2. Altrimenti, tra gli account assegnati al workspace e non al limite, quello con meno esecuzioni in corso (a parità,
   quello usato meno di recente).
3. Se l'esecuzione incontra il limite d'uso (eventi `rate_limit`/errore di limite che il parser già riconosce),
   l'account viene segnato «al limite fino a…» e l'esecuzione riparte sul successivo, continuando la stessa
   conversazione.
4. Se tutti sono al limite: l'esecuzione resta in coda con il messaggio «account Claude del workspace al limite fino
   alle …» e parte da sola quando uno torna disponibile.

Ogni account ha la propria cartella di configurazione di Claude Code (`CLAUDE_CONFIG_DIR` sotto la cartella dati),
dove Claude Code tiene le sessioni. **Da verificare nel piano (lasciato al builder):** come continuare una sessione su
un altro account (copiare il file della sessione nella cartella dell'altro account e fare resume); se non regge, si
riparte con un riassunto della conversazione e l'utente lo vede scritto.

**Isolamento (requisito fisso, tecnica lasciata al builder).** Ogni esecuzione dell'agente sul server:
- vede in scrittura solo la cartella del progetto su cui lavora (più le sue cartelle temporanee), in lettura solo ciò
  che il launcher già concede oggi (codebase collegate, ecc.);
- non vede la cartella dati del server, il database, altri workspace, il vault, le credenziali S3, i token di altri
  account, le variabili d'ambiente del server (`withoutSecrets` esiste già);
- ha la rete limitata come oggi (`DEFAULT_ALLOWED_DOMAINS` e la policy in `agent/policy.ts`);
- gira come utente di sistema senza privilegi.
Il core ha già la sandbox con bubblewrap su Linux; dentro Docker bubblewrap ha bisogno dei namespace utente (opzioni
del container da verificare). Se non è praticabile, l'alternativa è un container per esecuzione. Con workspace dello stesso team
(§5) basta isolare l'agente dal server e dagli altri progetti: un container per esecuzione non è richiesto. Il server
**rifiuta** di avviare agenti se l'isolamento non è attivo (non c'è più il ripiego «senza sandbox» di oggi, che sul computer
dell'utente era accettabile e su un server condiviso no).

**Permessi e conferme.** Le richieste di permesso dell'agente (broker) e le conferme di spesa arrivano, come oggi,
nella UI di chi ha avviato l'esecuzione; con il blocco (§11) è sempre una persona sola. **(scelta mia)** Se chi l'ha
avviata non c'è (pagina chiusa), riceve una notifica nella UI al rientro e la richiesta resta in attesa fino al
timeout che il bridge ha già oggi (15 minuti); può rispondere anche un Admin del workspace che apre la creatività.
Scaduto il timeout la richiesta vale come rifiutata, l'agente chiude il turno spiegando cosa aspettava, e il blocco,
il posto in coda e l'account Claude si liberano.

## 11. Blocchi sulle creatività

- Aprire una creatività in modifica (editor, chat con l'agente) prende il blocco; se è libera, lo prende chi la apre.
- Chi non ha il blocco la vede in **sola lettura dal vivo** (gli eventi arrivano già via WebSocket), con «la sta
  modificando Marco · da 12 min» e il pulsante **Chiedi di subentrare**: a chi la tiene appare la richiesta, con
  *Cedi* / *Tengo io*. **(scelta mia)** Senza risposta entro 2 minuti, o se chi la tiene è inattivo da 10 minuti
  senza agenti in esecuzione, il blocco passa a chi lo chiede.
- Un'esecuzione dell'agente tiene il blocco finché è in corso, anche se la persona chiude la pagina; non si può
  subentrare a un agente al lavoro, solo fermarlo (se si è Admin o chi l'ha avviato).
- Il plugin locale prende il blocco quando Claude inizia a lavorare su una creatività e lo rilascia quando
  sincronizza; un invio di modifiche a una creatività bloccata da altri viene rifiutato (§15).
- I blocchi sono anche a livello di progetto per le operazioni che toccano tutto il progetto (brand kit, import,
  sincronizzazione del plugin) **(scelta mia)**.

## 12. Storage: disco come lavoro, S3 come memoria

Requisito (utente): tutti i file e gli asset sono salvati dal server su S3. L'agente, git e il render però lavorano su
file veri; quindi:

- **Sul disco del server** c'è una **copia di lavoro** di ogni progetto (il formato di oggi, con il suo git). È una
  cache: si può cancellare e ricostruire da S3.
- **Su S3** (prefisso `workspaces/<id>/projects/<id>/…`) ci sono: la storia git del progetto (repository nudo o
  bundle incrementali dopo ogni commit) e i file binari (asset, export, media dei link di revisione) per contenuto
  (hash), più i backup del database (snapshot periodico **(scelta mia)**: ogni ora e a ogni spegnimento).
- **Regola:** un'operazione che crea o cambia file (commit di versione, asset caricato, export, import) è conclusa solo
  quando è anche su S3. Nessun file resta solo sul disco oltre quel momento.
- **Ripristino:** un server nuovo con il disco vuoto, lo stesso bucket e la stessa `SECRET_KEY` ricostruisce tutto
  (database dall'ultimo backup, progetti da S3, scaricati quando servono).
- I file verso i client (export da scaricare, anteprime, media dei link) si servono con **link firmati a scadenza**
  generati dal server, oppure passando dal server; mai bucket pubblici (utente).
- Il formato esatto della storia git su S3 e la politica di cache del disco sono lasciati al builder, nel rispetto di
  queste regole.

## 13. Audit log

Una riga per evento, **solo aggiunta** (nessuna API per modificarla o cancellarla; la cancella solo la pulizia per
anzianità). Campi: quando, chi (persona / esecuzione dell'agente con chi l'ha avviata / sessione del plugin / cliente
via link / sistema), workspace, azione, oggetto (progetto, creatività, file…), dettagli, IP e client (browser, app,
plugin), costo stimato se c'è.

Cosa entra (utente: persone + agente + servizi):
- **Persone:** login riusciti e falliti, 2FA, inviti, membri e ruoli, configurazioni (chiavi: solo «impostata/rimossa
  da X», mai il valore), budget, account Claude, progetti e creatività (creazione, modifica, versioni, eliminazione),
  export e download, import, link ai clienti (creato, disattivato, rigenerato), blocchi presi/ceduti.
- **Agente sul server:** inizio e fine di ogni esecuzione (chi, account Claude, esito, costo), ogni strumento usato
  (nome, file toccati, comandi) e ogni richiesta di permesso con la risposta.
- **Agente locale (plugin):** il server non vede i passi interni di un Claude Code sul computer di qualcuno; registra
  ogni chiamata del plugin (login, clone, sincronizzazioni con l'elenco dei file cambiati, servizi a pagamento,
  export, feedback). Il limite è dichiarato nell'interfaccia dell'audit.
- **Servizi esterni:** ogni chiamata (servizio, operazione, costo stimato e, quando c'è, quello reale, quale chiave
  del workspace, chi l'ha chiesta e chi l'ha confermata).
- **Clienti:** apertura del link, note, approvazioni.

Interfaccia: elenco filtrabile per persona, azione, progetto, periodo; export CSV. L'admin del workspace vede il suo
workspace, l'admin generale tutto (compresi eventi del server); conservazione 12 mesi, configurabile dall'admin
generale (utente).

## 14. Link di revisione per i clienti

- **Cosa si condivide (scelta mia).** Il link è **per creatività**. Chi lo crea sceglie variante e formati (e lingue)
  da mostrare; il server ne fa l'export (§2.9) e il link mostra quei file. Si condividono export già renderizzati
  (mp4, immagini), non le composizioni HTML: nessun contenuto eseguibile arriva al browser del cliente, quindi non
  servono domini di anteprima separati come in Prototyper; il link vive sullo stesso host del server sotto `/r/<token>`
  **(scelta mia)**.
- **Il cliente** (senza account; al primo commento scrive il proprio nome): guarda i video (selettore di formato e
  lingua), mette in pausa e lascia una **nota su un momento** (timecode) **e un punto** del fotogramma (x, y
  relativi) o sull'intero video; poi **Approva** o **Chiedi modifiche**, con un messaggio facoltativo.
- **Giri** come Prototyper: `aperto → inviato → importato`. **Stati del link:** aperto / sola lettura / disattivato;
  rigenerabile.
- **Nuova versione sullo stesso link:** «Novità nella versione 3» e la risposta a ogni nota (`risolta` / `risposta`).
- **Per il team:** nella creatività, una scheda *Cliente* con link, giri, note sul video (marcatori sulla timeline) e
  approvazioni. L'agente (sul server e dal plugin) ha `check_feedback` e `reply`, come in Prototyper: legge le note con
  timecode, formato e punto, applica le modifiche, pubblica la nuova versione con un changelog nella lingua del
  cliente e risponde a ogni nota.
- Sicurezza: token non indovinabile, limiti di frequenza sulle scritture pubbliche, media serviti con link firmati.

## 15. I tre punti di accesso

**Browser.** `packages/web`, servita dal server sul suo dominio. Schermate nuove: accesso e 2FA, accettazione invito,
selettore di workspace, Account (profilo, password, 2FA con QR, computer collegati con Claude Code e revoca),
Workspace (membri e ruoli, chiavi, budget e consumi, trascrizione, credenziali git, account Claude assegnati in sola
lettura, limiti, audit), Admin generale (utenti, workspace, account Claude, limiti della coda, stato di S3 e dei
backup, 2FA obbligatoria, audit). Le Impostazioni di oggi si dividono tra queste; spariscono le parti che riguardavano
il computer dell'utente (installazione di ffmpeg/Chrome/Whisper, PATH, portachiavi, Doctor locale), che diventano lo
stato del server nell'Admin. Ovunque la UI rispetta il ruolo (sola lettura: niente pulsanti di modifica).

**App desktop.** Resta (utente) e diventa un guscio: al primo avvio chiede l'indirizzo del server, poi mostra la UI del
server (login compreso) in una finestra. Tiene ciò che un browser non fa bene: menu e scorciatoie, aggiornamenti
automatici, download degli export in una cartella scelta, scelta di file e cartelle locali da caricare (asset, zip di
codebase, **import di un progetto**). Non contiene più il core, il render con Electron, Whisper né il portachiavi.

**Claude Code locale (plugin).** Un pacchetto `packages/mcp` raggruppato in `plugin/`, con il repository come
marketplace, come Prototyper:
- **Login** OAuth con PKCE e redirect su loopback, con 2FA obbligatoria e codice fresco; token salvato in
  `~/.config/motion-studio/credentials.json` (0600), revocabile da Account.
- **Progetti:** `list_projects`, `clone_project` (scarica il progetto in una cartella collegata, con
  `.motion-studio.json`), `pull` (fonde il lavoro dei colleghi, con conflitti segnati da risolvere), `push` (invia le
  modifiche: rifiutato se la creatività è bloccata da altri o se il server è avanti, come in Prototyper),
  `import_project` (carica una cartella esistente).
  **(scelta mia)** Un `push` è una versione come quelle dell'agente sul server: commit attribuito alla persona (non più
  «Motion Studio»), stessa storia, stessa voce nell'audit. Il server ri-valida progetto e composizioni (lo stesso
  validatore e `project-integrity`) e **rifiuta** il push che non passa, con l'elenco dei problemi; il plugin valida
  prima di inviare, quindi il rifiuto è raro.
  Il git del progetto sta in un repository privato (`.motion-studio/git`), servito dal server via smart HTTP e
  autenticato con il token del plugin: l'eventuale `.git` dell'utente non viene toccato.
- **Lavoro:** `lock`/`unlock` della creatività, `validate` (lo stesso validatore del runtime), anteprima locale con il
  runtime delle composizioni (aperta nel browser), `export` (fatto sul server, risultato scaricabile).
- **Servizi:** gli strumenti che oggi l'MCP `studio` offre per immagini, voce, musica, effetti, stock e trascrizione
  passano dal server, con le chiavi e il budget del workspace. La conferma della spesa avviene nella conversazione di
  Claude Code: lo strumento risponde prima con il costo stimato e procede solo con `confirm: true` dopo il sì
  dell'utente **(scelta mia)**.
- **Clienti:** `share_with_client`, `check_feedback`, `reply`.
- **Skill** che insegna a Claude il contratto delle composizioni (`docs/output-contract.md`), formati, brand, varianti,
  lingue e il giro di revisione; **comandi** `/motion-studio:clone`, `/motion-studio:feedback`,
  `/motion-studio:export`.

**CLI npm (`@motion-studio/cli`) (scelta mia).** Con il server obbligatorio, l'avvio locale (`npx @motion-studio/cli`)
non ha più senso: l'ultima versione stampa che Motion Studio ora si usa da un server e rimanda alla guida; il ruolo di
«Claude Code locale» passa al plugin, e l'import dei progetti a plugin e app.

## 16. Servizi a pagamento, budget, trascrizione, codebase

- **Vault del server:** sostituisce `KeyringVault` sul server; chiavi cifrate (AES-256-GCM con `SECRET_KEY`), lette
  solo dal core al momento della chiamata. Le variabili d'ambiente `OPENAI_API_KEY` & co. sul server non valgono come
  chiavi dei workspace.
- **Budget:** per workspace e mese, per servizio e/o totale. A ogni chiamata il core stima il costo (già lo fa:
  `confirm-paid.ts`, `paid-usage.ts`), controlla il tetto, chiede la conferma; all'80% avvisa gli admin del workspace
  (notifica nella UI e banner) e chi lancia; al 100% rifiuta con un messaggio chiaro finché un admin alza il tetto o
  inizia il mese nuovo. Il consumo degli account Claude si mostra (esecuzioni, costo riportato) ma non entra nel budget
  dei servizi **(scelta mia)**.
- **Trascrizione:** `whisper-cli` nell'immagine Docker; i modelli (Small, Large v3 Turbo) li installa l'admin generale
  nella cartella dati, condivisi da tutti i workspace. L'admin del workspace sceglie il metodo predefinito (Whisper sul
  server, OpenAI, ElevenLabs, Chiedi ogni volta, Mai). La scelta «Whisper già installato sul tuo Mac» sparisce.
- **Codebase:** URL di un repository git + credenziale del workspace per quell'host (clone superficiale in sola
  lettura nella cache del server, aggiornabile; gli
  indirizzi passano dai controlli che il core già usa, `safe-url.ts` **(scelta mia)**), oppure zip caricato; dal plugin, una cartella locale letta dal Claude
  Code locale, che poi invia al server il brand estratto.

## 17. Coda

La coda di oggi (`jobs/job-queue.ts`) diventa una coda con due risorse (esecuzioni dell'agente, render) e due livelli
di limite (server, workspace), impostati dall'admin generale (server e default dei workspace) e dagli admin dei
workspace (solo verso il basso rispetto al massimo del server) **(scelta mia)**. Chi è in coda vede la posizione e una
stima; un lavoro in coda si può annullare. Anteprime e validazione restano nel browser e non entrano in coda.

## 18. Import dei progetti esistenti

Dall'app (scegli una cartella) o dal plugin (`import_project`): la cartella viene inviata al server, che controlla il
formato con l'integrità di progetto già esistente (`project-integrity.ts`), la mette nel workspace scelto con la sua
storia git, la carica su S3 e la indicizza. Un progetto con lo stesso id già presente non viene sovrascritto: si
importa come copia con un nome nuovo **(scelta mia)**. Le chiavi locali non si importano mai.

## 19. Deploy

Un'immagine Docker con: Node, il server, Chrome for Testing, ffmpeg, whisper-cli, Claude Code (versione fissata), git,
bubblewrap. Un volume per la cartella dati. `.env`: `PANEL_HOST`, `ADMIN_EMAIL`, `SECRET_KEY`, `S3_ENDPOINT`,
`S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`. HTTPS gestito dal server (ACME, come Prototyper) oppure
dietro nginx; `deploy/` con compose standalone e dietro nginx, come Prototyper. Una macchina Hetzner nuova e dedicata
(utente); il dimensionamento (CPU/RAM per render e agenti in parallelo) è lasciato al builder, che lo indica nella
guida all'installazione insieme ai limiti di coda di partenza.

## 20. Cosa si riusa, cosa cambia, cosa sparisce

- **Si riusa:** runtime delle composizioni, validatore, formati, varianti, lingue, sottotitoli, store pack, identità,
  analisi dei video, render (Chrome + ffmpeg), runner di Claude Code e parser, MCP `studio` (bridge), broker dei
  permessi, conferma delle spese, registro dei costi, event hub, quasi tutte le rotte e la UI.
- **Cambia:** configurazione (da `configDir` dell'utente a database + cartella dati), vault, impostazioni del
  workspace, workspace-store (da «un workspace» a «molti, sotto il server»), rotte (dietro sessione e ruolo, per
  workspace), coda, sandbox (obbligatoria), registro dei costi (database), Settings della UI, app desktop (guscio),
  CLI npm (ritirata).
- **Sparisce** (su `main`, dalla fase 1; la 0.1.x resta com'è): `ui-token` e controllo loopback, `boot-lock`/`running-instance` (un'istanza per computer), portachiavi,
  installazione guidata di ffmpeg/Chrome/Whisper sul computer dell'utente, render con Electron, Whisper nell'app, PATH
  della shell, «Mostra nel Finder».

## 21. Fasi di consegna (scelta mia; ogni fase si chiude con test verdi e qualcosa che si può provare)

1. **Fondamenta del server:** database, utenti, sessioni, 2FA, inviti, workspace, ruoli, audit (scrittura e pagina);
   rotte esistenti spostate sotto workspace e dietro ruolo; un workspace su disco per ogni workspace del server.
2. **Configurazione del workspace:** vault, chiavi, budget, trascrizione sul server, credenziali git e codebase,
   schermate Workspace e Admin.
3. **Storage S3:** copia di lavoro + S3, backup del database, ripristino provato da disco vuoto; import dei progetti.
4. **Claude Code integrato:** account, rotazione, isolamento per esecuzione, coda con limiti, blocchi e sola lettura
   dal vivo.
5. **Link di revisione per i clienti:** export per il link, pagina del cliente, note con timecode e punto,
   approvazione, scheda Cliente, `check_feedback`/`reply` per l'agente del server.
6. **App desktop come guscio** e ritiro della CLI npm.
7. **Plugin per Claude Code locale:** OAuth, clone/pull/push via git interno, blocchi, servizi via server, export,
   feedback, skill e comandi.
8. **Deploy e release:** immagine Docker, compose, guida, README riscritto, primo server su Hetzner; release della nuova
   versione maggiore con canale di aggiornamento separato dalla 0.1.x.

Le fasi 6 e 7 possono andare in parallelo dopo la 4.

## 22. Lasciato al builder

- Formato della storia git su S3 e politica di cache del disco (nel rispetto di §12).
- Tecnica di isolamento dell'agente nel container (nel rispetto di §10).
- Come continuare una sessione di Claude Code su un altro account (§10), con il ripiego descritto.
- Forma esatta delle API nuove e delle migrazioni del database.
- Dimensionamento della macchina e limiti di coda di partenza.
- Libreria S3 (le API di Hetzner sono compatibili S3).

## 23. Le mie scelte da controllare

Sola lettura senza plugin locale (§9) · tempi del subentro nei blocchi, 2 e 10 minuti (§11) · blocchi anche di
progetto (§11) · backup del DB ogni ora (§12) · link di revisione per creatività, su export renderizzati, sullo stesso
host (§14) · conferma delle spese nel plugin con `confirm: true` (§15) · ritiro della CLI npm (§15) · consumo Claude
fuori dal budget dei servizi (§16) · richieste dell'agente senza risposta: timeout di 15 minuti, risponde anche un Admin (§10) · push del plugin = versione normale, ri-validata e rifiutata se non passa (§15) · clone delle codebase con i controlli di `safe-url.ts` (§16) · limiti di coda del workspace solo verso il basso (§17) · import in copia se l'id
esiste (§18) · ordine delle fasi (§21).
