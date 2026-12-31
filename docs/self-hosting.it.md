# Installare il server di Motion Studio

[English](self-hosting.md)

Il server di Motion Studio è un'unica immagine Docker, `ghcr.io/aleloca/motion-studio`. Contiene la piattaforma multiutente, l'app web e tutti i programmi che usa: git, FFmpeg, Chrome for Testing, `whisper-cli`, Claude Code, bubblewrap e socat. I dati stanno in un volume, copiato in un bucket S3. Questa guida lo mette in piedi dietro HTTPS. I file sono in [`deploy/`](../deploy/), e [`deploy/README.md`](../deploy/README.md) ha i comandi in ordine.

## Requisiti

- **Un host Linux con Docker Engine e Compose v2**, `amd64` o `arm64`.
- **AppArmor 4, quindi Ubuntu 24.04 o successiva.** La sandbox degli agenti ha bisogno di un profilo AppArmor sull'host (vedi [Opzioni di sicurezza del container](#opzioni-di-sicurezza-del-container)) scritto per AppArmor 4. Su un'altra distribuzione le tre opzioni di sicurezza vanno misurate di nuovo: il server parte anche senza, ma agenti e render non funzionano.
- **Due nomi host** che puntano all'host: uno per l'app, uno per l'anteprima dal vivo (vedi [DNS](#dns)).
- **HTTPS.** O un reverse proxy già presente sull'host in Docker (Caddy, nginx, Traefik), o il file compose standalone, che ha un suo Caddy sulle porte 80 e 443.
- **Un bucket compatibile S3** (Hetzner Object Storage, AWS S3, MinIO…) con una chiave che possa leggere, scrivere, elencare e cancellare. Tiene i backup; il server funziona anche senza, con i dati solo sul disco dell'host, ma non è adatto alla produzione.
  - **Versioni degli oggetti.** La cancellazione definitiva dell'API di servizio (la foto di un cliente eliminata per sempre) cancella anche le vecchie versioni dei file eliminati quando il bucket le conserva: la chiave deve allora poter elencare le versioni (`s3:ListBucketVersions`) e cancellarle (`s3:DeleteObjectVersion`). Tieni il versioning spento se la chiave non ha questi permessi, e non usare Object Lock o regole di conservazione sul bucket: una versione che non si può cancellare conserva una foto eliminata.
- **Un account Claude** per gli agenti (il token di un abbonamento Claude da `claude setup-token`, o una API key). Si aggiunge dopo, nell'app, mai in un file.

## Dimensionamento

Un render e due esecuzioni dell'agente insieme richiedono circa **4 vCPU e 8 GB** di memoria. Disco: ogni spazio di lavoro aperto resta sull'host per intero, più i modelli Whisper (circa 2 GB entrambi) e l'immagine (circa 2 GB).

I file compose mettono un tetto al container, così un render o un agente fuori controllo non toglie risorse agli altri servizi dell'host:

| Impostazione | Valore nei file | Come dimensionarla |
|---|---|---|
| `mem_limit` | `12g` | Quello che l'host può cedere dopo gli altri servizi, e almeno 8 GB. Al limite il kernel ferma un processo dentro il container (un render o un'esecuzione dell'agente fallisce), mai un vicino. |
| `cpus` | `8` | Metà delle vCPU dell'host se è condiviso; tutte se è dedicato. |
| `pids_limit` | `4096` | Basta per Chrome e qualche agente con i loro strumenti; una fork bomb in una sandbox si ferma lì. |
| `logging` | `json-file`, 5 file da 20 MB | I log del container restano sotto i 100 MB sul disco dell'host. |

I valori nei file sono quelli del primo server, un host da 16 vCPU e 30 GB condiviso con altri servizi. Cambiateli nel file compose; tenete i limiti della coda al di sotto.

Partite con limiti di coda bassi e alzateli quando l'host ha margine. In **Amministrazione → Coda**, sull'intero server: **esecuzioni dell'agente 2, render 1** (i valori predefiniti sono 4 e 2). I lavori oltre i limiti aspettano in coda e partono da soli.

## DNS

Due record `A` (e, con IPv6, `AAAA`) verso l'host:

| Host | Serve per | Variabile |
|---|---|---|
| `studio.example.com` | l'app, la sua API, il connettore di Claude (`/mcp`) | `PLATFORM_ORIGIN=https://studio.example.com` |
| `preview.studio.example.com` | l'anteprima dal vivo delle composizioni | `PREVIEW_ORIGIN=https://preview.studio.example.com` |

L'anteprima deve stare su un host suo (un'altra porta non basta): così il browser tiene le composizioni in anteprima lontane dalla sessione dell'app. Entrambi gli host vanno allo stesso container, e il proxy deve passare `Host` invariato, perché il server riconosce da lì le richieste dell'anteprima. Caddy fa entrambe le cose da sé; il file nginx imposta `proxy_set_header Host $host`.

Il proxy manda al server ogni percorso dell'host dell'app, non solo `/api`: il connettore di Claude ha bisogno di `/mcp`, `/.well-known/` (i suoi documenti di scoperta) e `/oauth/` (il suo accesso), e i link che Claude dà alle persone di `/p/` (anteprime delle bozze), `/u/` (caricamenti, fino a 200 MB a file), `/d/` (download) e `/v/` (la pagina dell'analisi di un video). I file Caddy e nginx qui passano tutto; un proxy che filtra i percorsi deve lasciar passare questi.

## Opzioni di sicurezza del container

Il server esegue ogni agente dentro bubblewrap, e Chrome fa i render dentro una sua sandbox. Entrambi hanno bisogno dei namespace utente, che il profilo predefinito dei container Docker vieta, e Ubuntu 24.04 li limita per i processi non privilegiati (`kernel.apparmor_restrict_unprivileged_userns = 1`). I file compose avviano il container con tre opzioni, l'insieme minimo che funziona, misurato su Ubuntu 24.04 (ognuna è necessaria), più una che toglie soltanto:

| Opzione | Perché |
|---|---|
| `seccomp=./seccomp-bwrap.json` | Il profilo seccomp predefinito di Docker più `clone`, `unshare`, `mount`, `umount2` e `pivot_root` con namespace nuovi, per l'utente del container (nessuna capability in più). |
| `apparmor=motion-studio-bwrap` | Il profilo `docker-default` di Docker più `userns`, `mount` e `pivot_root`, così le sandbox possono creare i loro namespace e costruire la loro vista del file system. |
| `systempaths=unconfined` | Permette a bubblewrap di montare un `/proc` nuovo per la sandbox. Il profilo AppArmor nega comunque `/proc/kcore`, `/proc/sysrq-trigger` e le scritture in `/proc/sys`; l'utente del container ha uid 1000 e nessuna capability. |
| `no-new-privileges:true` | Un irrigidimento, che le sandbox non richiedono: nessun processo nel container può ottenere privilegi da un binario setuid o dalle capability di un file. I controlli dell'isolamento passano con questa opzione (`scripts/linux-gates.sh`). |

Il profilo AppArmor si carica sull'host una volta, da root, e si tiene in `/etc/apparmor.d/` così viene ricaricato all'avvio:

```bash
install -m 644 deploy/docker/apparmor-motion-studio-bwrap /etc/apparmor.d/motion-studio-bwrap
apparmor_parser -r -W /etc/apparmor.d/motion-studio-bwrap
```

Non cambia nulla per gli altri container dell'host, e l'impostazione generale dell'host resta com'è: non spegnete mai `kernel.apparmor_restrict_unprivileged_userns` per questo.

- **Profilo non caricato:** Docker si rifiuta di avviare il container («unable to apply apparmor profile»).
- **Container avviato senza le opzioni** (un altro orchestratore, un file compose modificato): il server parte, ma ogni esecuzione dell'agente è rifiutata con `isolation-unavailable` e i render falliscono perché Chrome non ha una sandbox utilizzabile. **Amministrazione → Stato del server** dice, sotto **Agenti**, «Isolamento non disponibile» con il motivo. Il server non esegue mai un agente senza la sua sandbox.

## La rete del proxy

Dietro un reverse proxy che gira già in Docker, il server entra in una rete sua, `ms_proxy`, su cui stanno solo lui e il proxy, e non pubblica porte. Non mettetelo mai sulla rete che il proxy ha già: gli altri servizi che ci stanno, e i loro database, sarebbero a un passo dal container in cui girano gli agenti.

```bash
docker network create ms_proxy                      # una volta
docker network connect ms_proxy <container del proxy>   # dal vivo, il proxy continua a girare
```

Il collegamento dal vivo si perde quando il container del proxy viene ricreato. Per un proxy avviato da Compose, aggiungete la rete al suo servizio in un `compose.override.yaml` accanto al suo file compose ([`deploy/examples/proxy-compose.override.yaml`](../deploy/examples/proxy-compose.override.yaml)); vale dalla prossima ricreazione del proxy. `PLATFORM_TRUST_PROXY` è la sottorete di `ms_proxy`: `docker network inspect ms_proxy -f '{{(index .IPAM.Config 0).Subnet}}'`.

## `.env`

Copiate `deploy/.env.example` in `.env` accanto al file compose, `chmod 600`, e compilatelo. Il server legge:

| Variabile | Valore |
|---|---|
| `DATA_DIR` | `/data`, il volume. |
| `PORT` | `4400`. |
| `PLATFORM_ORIGIN` | L'indirizzo dell'app, solo `https://`. |
| `PREVIEW_ORIGIN` | L'indirizzo dell'anteprima, su un altro host. |
| `SECRET_KEY` | **Segreto.** 32 byte casuali come 64 caratteri esadecimali, generati sull'host (`openssl rand -hex 32`, scritto direttamente in `.env`, vedi sotto). Cifra i segreti salvati e i backup nel bucket: tenetene una copia al sicuro, e non cambiatela mai su un server che ha già girato. |
| `ADMIN_EMAIL` | L'indirizzo del primo amministratore del server. Obbligatoria finché il server non ha un amministratore (o un invito da amministratore in attesa): senza, il server non parte. |
| `PLATFORM_TRUST_PROXY` | La sottorete di `ms_proxy`, la rete che il server condivide col proxy (vedi [La rete del proxy](#la-rete-del-proxy)), per esempio `172.20.0.0/16`. Il server prende allora l'indirizzo del client da `X-Forwarded-For`, solo da un peer dentro quella sottorete, così i limiti di frequenza e il registro di audit vedono il client vero. È sicuro perché Caddy non inoltra l'`X-Forwarded-For` scritto dal client: lo sostituisce con l'indirizzo da cui arriva la connessione. |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` | Il bucket: tutte e cinque o nessuna. Le due chiavi sono **segrete**. `S3_PATH_STYLE=0` passa all'indirizzamento virtual-hosted. |
| `TZ` | Il fuso orario del server, per esempio `Europe/Rome`. |
| `SVC_LLM_RPM`, `SVC_LLM_CONCURRENT`, `SVC_LLM_SERVER_CONCURRENT`, `SVC_LLM_AUDIO_DEADLINE_MS` | Facoltative. I limiti delle chiamate ai modelli dell'API di servizio: richieste al minuto per client (predefinito 600), chiamate in corso per client (12) e sull'intero server (16), e il tempo massimo delle chiamate con audio in millisecondi (600000, che è anche il massimo: un valore più alto non lo allunga). Interi positivi; un altro valore tiene il predefinito. Vedi [Le chiamate ai modelli dell'API di servizio](#le-chiamate-ai-modelli-dellapi-di-servizio). |

Il file compose legge anche `MS_TAG` (il tag dell'immagine), `PROXY_NETWORK` (la rete condivisa col proxy, predefinita `ms_proxy`) e, per il file standalone, `MS_PANEL_HOST` e `MS_PREVIEW_HOST`. Il Caddy del file standalone legge `caddy/Caddyfile.standalone` accanto a esso: copiate `deploy/caddy/Caddyfile.standalone` in una cartella `caddy/` lì.

`SECRET_KEY` si genera sull'host direttamente in `.env`, mai su una riga di comando. Il comando si rifiuta se `.env` ha già una chiave:

```bash
if grep -q '^SECRET_KEY=.' .env; then echo "SECRET_KEY already set: not replacing it" >&2; false
else (umask 077; { grep -v '^SECRET_KEY=' .env; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)"; } > .env.new) && mv .env.new .env
fi
```

**Una `SECRET_KEY` cambiata rende illeggibili il bucket e i suoi backup:** il server rifiuta un bucket marcato con un'altra chiave, e i backup e i segreti salvati si aprono solo con la chiave che li ha sigillati.

Ogni valore è controllato prima che il server parta. Uno mancante o sbagliato (niente `SECRET_KEY`, una chiave corta, l'anteprima sull'host dell'app, un insieme `S3_*` parziale, un bucket che rifiuta le credenziali su un volume vuoto, niente `ADMIN_EMAIL` finché il server non ha un amministratore) ferma il container con una riga che nomina la variabile, senza segreti. Il cookie di sessione è sempre `Secure`: in produzione non esiste una modalità HTTP in chiaro.

**Gli account Claude non si configurano mai in `.env` né nell'ambiente.** Li aggiunge un amministratore del server nell'app (vedi [Amministrazione](#amministrazione)). Lo stesso vale per le chiavi dei servizi dei workspace (OpenAI, ElevenLabs, Gemini, Anthropic...): le inserisce un amministratore del workspace nelle sue impostazioni, e il server non le legge mai dal proprio ambiente.

**Fuso orario.** Gli orari che il server scrive («al limite fino alle HH:MM» di un account Claude, la stima della coda, «riprende alle HH:MM» della chat) usano `TZ`. Chi guarda da un altro fuso vede comunque gli orari del server.

Altre due variabili riguardano i programmi, e l'immagine le imposta già: `CHROME_PATH` (il browser dei render, `/opt/chrome/chrome-headless-shell`) e `MOTION_STUDIO_CLAUDE_COMMAND` (non impostata: `claude`, il Claude Code fissato).

## Primo avvio e invito dell'amministratore

Prima che il proxy mandi qualcosa al server, controllate l'ambiente, in quest'ordine:

1. **Il profilo AppArmor è caricato:** `aa-status | grep motion-studio-bwrap`.
2. **L'immagine si scarica senza credenziali:** `DOCKER_CONFIG="$(mktemp -d)" docker pull ghcr.io/aleloca/motion-studio:<tag>` (una configurazione Docker vuota, così non si usano gli accessi dell'host). I pacchetti GHCR nascono privati: rendete pubblico il pacchetto, oppure fate accedere l'host con un token che può solo leggere i pacchetti, `docker login ghcr.io -u <utente> --password-stdin < file-del-token`.
3. **Parte sano:**
   ```bash
   docker compose up -d
   docker compose ps                                     # aspettate "healthy"
   ```
4. **Gira sotto il profilo:** `docker compose exec motion-studio cat /proc/1/attr/current` stampa `motion-studio-bwrap (enforce)`.
5. **Si ferma in modo pulito:** `docker compose restart`, poi `docker compose logs --since 3m motion-studio` non ha `Shutdown timed out`, e il riavvio ha preso molto meno dei 70 s concessi (nessun SIGKILL; `docker compose stop` lascia `Exited (0)`, non `137`).
6. **L'invito è nei log:** `docker compose logs motion-studio | grep 'First admin invite'`.

Finché il server non ha un amministratore, crea un invito per `ADMIN_EMAIL` e ne stampa il link una volta. Apritelo, scegliete una password e attivate la verifica in due passaggi in **Il mio account** (il menu del bollino rotondo). Arrivate in **Amministrazione** (`/admin`), dove create il primo spazio di lavoro e invitate gli altri.

Link perso: aggiungete `ADMIN_INVITE_REISSUE=1` a `.env`, eseguite `docker compose up -d`, leggete il nuovo link nei log, poi togliete la riga.

Con un reverse proxy già sull'host, aggiungete adesso il suo blocco del sito (`deploy/caddy/motion-studio.caddy` per Caddy, `deploy/nginx/motion-studio.conf` per nginx):

1. `dig +short` di ciascuno dei due nomi host restituisce l'indirizzo dell'host (il proxy chiede i loro certificati appena li carica).
2. La cartella in cui copiate lo snippet è quella che il proxy legge: per Caddy, la cartella dell'host montata su `/etc/caddy/conf.d` (`docker inspect <container di caddy> -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}'`).
3. `caddy validate`, e solo se passa, `caddy reload` (mai un riavvio del proxy). Validazione fallita: togliete lo snippet; non è stato ricaricato niente.

Poi, quando l'amministratore esiste: **Amministrazione → Stato del server** dice «Isolamento attivo» sotto **Agenti**, un'esecuzione vera dell'agente va a buon fine (dopo aver aggiunto un account Claude), un render si completa, e il registro attività del server mostra il vostro indirizzo sull'accesso. [`deploy/README.md`](../deploy/README.md) ha la sequenza completa per un host condiviso con altri servizi.

## Amministrazione

In **Amministrazione**, come amministratore del server:

- **Account Claude.** Aggiungete uno o più account: il token di `claude setup-token` (eseguito sul vostro computer), o una API key. Il server lo verifica con una breve chiamata prima di salvarlo, e lo conserva cifrato con `SECRET_KEY`. Poi assegnate gli account a ogni spazio di lavoro, in ordine: quando uno arriva al limite, l'agente passa al successivo. Solo un amministratore del server li vede e li cambia; non arrivano mai da `.env` né da una variabile d'ambiente.
- **Trascrizione (Whisper)**, in **Stato del server**. L'immagine ha `whisper-cli`, ma nessun modello: installate qui **Small** o **Large v3 Turbo**. I modelli si scaricano nel volume e servono tutti gli spazi di lavoro.
- **Verifica in due passaggi.** In **Sicurezza**, attivate **Richiedi la verifica in due passaggi a tutti**. A chi non ce l'ha viene chiesto di attivarla; collegare Claude la richiede comunque.
- **Agenti**, in **Stato del server**. Deve dire «Isolamento attivo». «Isolamento non disponibile» vuol dire che mancano le [opzioni di sicurezza del container](#opzioni-di-sicurezza-del-container).
- **Coda.** I limiti del [Dimensionamento](#dimensionamento).
- **Archivio e backup**, in **Stato del server**. Il bucket, le unità sincronizzate e l'ultimo backup del database.
- **Cestino.** In un workspace un amministratore può archiviare un progetto (esce dall'elenco dei progetti ma resta su disco) o eliminarlo. Un progetto eliminato non sparisce subito: va nel cestino del server per 30 giorni, i suoi link di revisione smettono di funzionare e compare qui. Si ripristina nel suo workspace (con un nome libero se l'originale è occupato; non è possibile se il workspace non esiste più) o si elimina definitivamente scrivendone il nome. Dopo 30 giorni sparisce per sempre.

## Backup e ripristino

Con `S3_*` impostate, il server si copia nel bucket:

- **I progetti** arrivano nel bucket pochi secondi dopo una modifica.
- **Il database della piattaforma** (utenti, spazi di lavoro, impostazioni, chiavi cifrate, audit) ha un backup ogni ora, all'avvio e allo spegnimento, e circa 30 s dopo che si crea uno spazio di lavoro, cambia un membro o si accetta un invito. **Fai un backup ora** in **Amministrazione → Stato del server** (sotto **Archivio e backup**) ne fa uno subito. I backup sono cifrati con `SECRET_KEY`.

All'avvio il server controlla che il bucket sia il suo (il suo marcatore si apre con `SECRET_KEY`). Un bucket di un'altra chiave è rifiutato.

**Ripristino**, dopo un disco perso o su un host nuovo: avviate la stessa immagine con un **volume vuoto**, la **stessa `SECRET_KEY`** e le stesse `S3_*`. Il server ripristina l'ultimo backup del database prima di aprirlo, e i progetti di ogni spazio di lavoro tornano dal bucket la prima volta che lo spazio si apre. I log dicono `the platform database was restored from the bucket's latest backup`.

Cosa può perdere un ripristino: le modifiche al database dopo il suo ultimo backup (al massimo un'ora: sessioni, impostazioni, righe di audit). I file dei progetti non ne risentono. Senza `SECRET_KEY` i backup non si aprono: tenetela fuori dall'host.

Si può anche copiare il volume (`docker volume inspect motion-studio_ms-data`) a container fermo, ma il bucket è il backup che il server sa ripristinare.

## Aggiornare

```bash
docker compose pull && docker compose up -d
```

Il container viene sostituito e il volume `ms-data` resta: database, spazi di lavoro e lo stato di sincronizzazione col bucket sopravvivono. Al SIGTERM il server prima finisce di caricare nel bucket; i file compose gli danno 70 s. `MS_TAG` in `.env` fissa una versione (`0.3.0`, o `0.3` per le sue correzioni); senza, è `latest`, costruita da `main`. Su un host condiviso fissate una versione: il server cambia solo quando lo decidete voi. Tornare a un'immagine più vecchia non è garantito su un database che una più nuova ha già aggiornato.

Quando un rilascio cambia `compose.yaml` o `seccomp-bwrap.json`, ricopiateli accanto a `.env` prima di `up -d`; quando cambia il profilo AppArmor, reinstallatelo e ricaricatelo (`apparmor_parser -r -W /etc/apparmor.d/motion-studio-bwrap`). Lo dicono le note del rilascio, e [`deploy/README.md`](../deploy/README.md) ha i comandi.

## Collegare Claude

I membri collegano il proprio Claude (claude.ai, le app di Claude, Claude Code) al server come connettore MCP remoto. Il suo indirizzo è l'host dell'app seguito da `/mcp`, `PLATFORM_ORIGIN` + `/mcp` (per esempio `https://studio.example.com/mcp`), mai l'host dell'anteprima. In claude.ai e nelle app di Claude si aggiunge da **Impostazioni → Connettori → Aggiungi connettore personalizzato**; in Claude Code con `claude mcp add --transport http motion-studio https://studio.example.com/mcp`. Il membro approva sul server con un codice della verifica in due passaggi; **Il mio account → App collegate a Motion Studio** elenca i collegamenti e li scollega. Il proxy deve passare al server `/mcp`, `/.well-known/`, `/oauth/`, `/p/`, `/u/`, `/d/` e `/v/` (vedi [DNS](#dns)).

Il plugin di Claude Code della 0.2.0 (il suo accesso, `/git` e i push da una cartella locale) è stato ritirato con la 0.3.0: l'aggiornamento revoca i suoi accessi, e il server cancella i repository git del plugin (`plugin-git/` nel volume dei dati) al primo avvio. Le versioni inviate con lui tengono l'etichetta "Claude Code". Il plugin della 0.3.0 aggiunge solo una skill e dei comandi, e lavora tramite il connettore.

## Le chiamate ai modelli dell'API di servizio

Le piattaforme collegate chiamano i modelli Gemini, Anthropic e OpenAI con `POST /api/svc/v1/llm` ([API di servizio](service-api.md#model-calls-llm)), con le chiavi del workspace:

- **Chiavi.** Un amministratore del workspace inserisce la chiave Gemini e la chiave API di Anthropic nelle impostazioni del workspace. La chiave Anthropic è una chiave API, non un account Claude, e si inserisce solo nell'app. Le chiamate OpenAI usano la chiave OpenAI che il workspace ha già, prendono solo testo, e la loro spesa conta nel tetto OpenAI del workspace, condiviso con le immagini e gli altri servizi OpenAI. Nessuna di queste chiavi viene da `.env`.
- **Il reverse proxy deve accettare un corpo di 32 MB e aspettare 300 s una risposta, 600 s per le chiamate con audio** (quindi almeno 11 minuti), su quella rotta. I file Caddy e nginx forniti lo permettono (Caddy non ha per impostazione predefinita né un limite al corpo né un timeout della risposta; il file di nginx accetta 2 GB e aspetta 11 minuti). Un proxy vostro deve permettere un corpo di 32 MB e una risposta di 600 s, quindi un timeout di almeno 11 minuti.
- **Limiti.** 600 richieste al minuto e 12 chiamate in corso per client, 16 sull'intero server. Si alzano con `SVC_LLM_RPM`, `SVC_LLM_CONCURRENT` e `SVC_LLM_SERVER_CONCURRENT` in `.env` e un riavvio del container; non serve una nuova versione. `SVC_LLM_AUDIO_DEADLINE_MS` (predefinito 600000) può solo accorciare il tempo massimo delle chiamate con audio: 600 s è il massimo, perché il modulo Gemini e i file del proxy forniti si fermano lì. Ogni chiamata grande può tenere in memoria alcune volte il proprio corpo: alzate i limiti delle chiamate in corso solo con memoria da vendere.
- **Niente conservato.** Nessun prompt, allegato o risposta viene scritto da nessuna parte: una riga di metadati per chiamata (token, costo, tag, esito), la spesa del workspace e una riga di audit. Le righe di errore nel log contengono solo la classe dell'errore e le righe dello stack.
- **Le migrazioni 18 e 19.** La 18 aggiunge la tabella delle chiamate, la 19 la sua colonna delle ricerche. Copiate `platform.sqlite` prima del primo avvio di una versione che le contiene.

## Versioni fissate

L'immagine si costruisce con queste versioni, come argomenti di build del [`Dockerfile`](../Dockerfile):

| Componente | Versione | Argomento di build |
|---|---|---|
| Node.js | 24 (`node:24-bookworm-slim`) | `NODE_IMAGE` |
| Claude Code | 2.1.341, la versione con cui sono passati i controlli dell'isolamento degli agenti | `CLAUDE_CODE_VERSION` |
| whisper.cpp | `v1.9.6`, commit `96ec4d9823e9d0211944172da35f9f29134af990` (controllato dopo il clone) | `WHISPER_CPP_VERSION`, `WHISPER_CPP_COMMIT` |
| Chrome for Testing (`chrome-headless-shell`) | 159.0.8154.59, il suo zip controllato con SHA-256 per piattaforma | `CHROME_VERSION`, `CHROME_SHA256_LINUX64`, `CHROME_SHA256_LINUX_ARM64` |

Una nuova versione di Claude Code si adotta solo dopo che i controlli dell'isolamento degli agenti passano con lei (`scripts/linux-gates.sh`).

Per costruire l'immagine da sé: `docker build --target runtime -t motion-studio .` (aggiungete `--build-arg MS_VERSION=x.y.z` per la versione che riporta `/api/server-info`).

## Limiti noti

- **Il fuso orario del server vale per tutti** (vedi `TZ` sopra).
- **Le cartelle negate alla sandbox dell'agente si calcolano all'inizio di un'esecuzione.** Uno spazio di lavoro creato mentre è in corso una lunga esecuzione di un altro spazio è negato a quell'esecuzione solo dalla successiva.
- **Host diversi da Ubuntu 24.04** non sono misurati: lì le opzioni di sicurezza possono richiedere modifiche.
