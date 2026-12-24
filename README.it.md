<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo.svg" alt="Motion Studio" height="72">
  </picture>
</p>

<h1 align="center">Motion Studio</h1>

<p align="center"><strong>Brief in. Motion out.</strong><br>
App open-source sopra Claude Code che trasforma un brief in video di motion graphics per ogni formato. Gira su un server che il tuo team condivide.</p>

<p align="center">🇬🇧 <a href="README.md">English</a></p>

<p align="center">
  <a href="https://github.com/Aleloca/motion-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Aleloca/motion-studio?label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="https://github.com/Aleloca/motion-studio/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Aleloca/motion-studio/ci.yml?branch=main&label=CI" alt="CI status"></a>
  <a href="https://github.com/Aleloca/motion-studio/actions/workflows/pages.yml"><img src="https://img.shields.io/github/actions/workflow/status/Aleloca/motion-studio/pages.yml?branch=main&label=Pages" alt="Pages status"></a>
</p>

<p align="center">
  <a href="https://aleloca.github.io/motion-studio/#final-cut"><img src="docs/assets/hero.gif" alt="Un brief diventa tre varianti, poi una modifica in chat, poi ogni formato ricomposto" width="720"></a><br>
  <a href="https://aleloca.github.io/motion-studio/#final-cut">Guarda il film completo</a>
</p>


## Cosa fa

- **Dal brief alle varianti:** un brief, fino a cinque direzioni creative affiancate, ognuna con tutti i formati.
- **Modifiche in chat o a mano:** chiedi le modifiche all'agente, oppure cambia la composizione direttamente nell'editor.
- **Il tuo brand:** letto dal tuo sito o dalla tua codebase (palette, font, loghi, tono).
- **Immagini, voce, musica e clip video:** generate con le tue chiavi dei provider (OpenAI, ElevenLabs, Higgsfield), chiedendo sempre prima di una chiamata a pagamento.
- **Ogni formato ricomposto:** un layout dedicato per ogni canale, non un ritaglio.
- **Lingue e sottotitoli:** traduci fino a 10 lingue; i sottotitoli si trascrivono sul server e si esportano in .srt o .vtt.
- **Esportazione:** un mp4 per i video e un'immagine per le fisse, con nomi e cartelle per formato.
- **Link di revisione per il cliente:** il cliente apre un link, lascia note su un momento del video e approva, senza account.

L'agente è [Claude Code](https://docs.claude.com/claude-code), che gira sul tuo server in una sandbox. I progetti sono cartelle con file JSON/Markdown versionate con git, copiate nel tuo bucket S3. Motion Studio è gratuito e con licenza MIT; l'account Claude è tuo e serve un piano che includa Claude Code (oppure una chiave API di Anthropic).

## Per iniziare

1. **Installa il server.** Una sola immagine Docker, dietro il tuo HTTPS. Segui il [capitolo di installazione della guida utente](https://aleloca.github.io/motion-studio/guide.html#install) (in inglese), o il riferimento completo, [docs/self-hosting.it.md](docs/self-hosting.it.md) ([English](docs/self-hosting.md)). I file sono in [deploy/](deploy/README.md).
2. **Crea l'amministratore.** `docker compose logs motion-studio | grep 'First admin invite'` stampa il link d'invito: aprilo, scegli una password, attiva la verifica in due passaggi ([Il primo amministratore](https://aleloca.github.io/motion-studio/guide.html#first-admin)).
3. **Aggiungi un account Claude.** In **Amministrazione → Account Claude → Aggiungi account** incolla un token di `claude setup-token` o una chiave API. Gli account si aggiungono solo nell'app, mai in un file.

Poi crea un workspace e un progetto, apri **Creatività → Nuova creatività**, scrivi il brief e premi **Genera**.

## Server

Un team usa un solo server e ognuno vi accede da un browser o dall'app desktop. È un unico container (`ghcr.io/aleloca/motion-studio`, tag `0.3.1`, `0.3`, `latest`) con dentro tutto ciò che usa: git, FFmpeg, Chrome, Whisper e Claude Code.

- **Dove gira cosa.** L'app e l'anteprima live sono servite su due hostname tuoi; gli agenti e i render girano nel container, in una sandbox, lontano dal database e dagli altri workspace; i progetti stanno sul disco dell'host e sono copiati in un bucket S3.
- **Cosa serve.** Un host Linux con Docker Engine e Compose v2, Ubuntu 24.04 o successivo (AppArmor 4), circa 4 vCPU e 8 GB di memoria, due hostname, HTTPS (il tuo reverse proxy, o il file compose standalone con il suo Caddy) e, consigliato, un bucket compatibile S3 per i backup (il server funziona anche senza).
- **Le persone.** Workspace con membri e ruoli, un solo editor alla volta per creatività, una coda per agenti e render, account Claude per workspace.
- **Aggiornamenti e backup:** [docs/self-hosting.it.md](docs/self-hosting.it.md#aggiornare), [backup](docs/self-hosting.it.md#backup-e-ripristino).

## App desktop

L'app apre il tuo server. Al primo avvio chiede l'indirizzo del server (`https://`, oppure `http://` solo per un server sullo stesso computer), poi mostra l'accesso del server. Aggiunge **Salva in una cartella…** per le esportazioni e **Importa una cartella**. Scaricala da [Releases](https://github.com/Aleloca/motion-studio/releases/latest): dalla versione 0.2.0.

- **macOS:** il `.dmg` per Apple Silicon (`arm64`) o Intel (`x64`), firmato e notarizzato. Gli aggiornamenti si installano al riavvio.
- **Windows:** l'`.exe`, non ancora firmato: quando SmartScreen mostra "Windows ha protetto il PC", clicca **Ulteriori informazioni**, poi **Esegui comunque**.
- **Linux:** l'`.AppImage`: `chmod +x Motion*.AppImage`, poi avviala.

Gli installer 0.1.x su Releases sono la vecchia app per un solo computer: non si aggiornano alla 0.2.0.

## Collegare Claude

Lavora sui progetti del server dal tuo Claude: claude.ai, le app di Claude o Claude Code. L'indirizzo del tuo server seguito da `/mcp` è un connettore MCP remoto (qui `https://studio.example.com/mcp`; usa il tuo `PLATFORM_ORIGIN`).

- **claude.ai e le app di Claude:** **Impostazioni → Connettori → Aggiungi connettore personalizzato**, con l'URL `https://studio.example.com/mcp`.
- **Claude Code:** esegui

```
claude mcp add --transport http motion-studio https://studio.example.com/mcp
```

La prima volta il browser si apre sul tuo server: approvi con un codice nuovo della verifica in due passaggi (che deve essere attiva). Claude poi agisce come te, con il tuo ruolo in ogni spazio di lavoro: apre la bozza di una creatività, la salva come nuova versione, esporta e risponde alla revisione del cliente; i servizi a pagamento ti chiedono sempre prima. **Il mio account → App collegate a Motion Studio** elenca i collegamenti e li scollega. Vedi [Connect Claude](https://aleloca.github.io/motion-studio/guide.html#connect-claude) (in inglese).

**Analizzare un video dalla chat:** allegalo e chiedi, per esempio, «analizza e trascrivi questo video nel progetto X». Il lavoro lo fanno il Claude e Whisper del server; Claude ti riporta il riassunto, la trascrizione e i link (senza accesso, 24 ore) per guardarlo e scaricare TXT, SRT e VTT. Perché Claude carichi il file da solo, apri claude.ai nel browser, **Settings → Capabilities**: attiva l'esecuzione di codice (code execution) e, al suo interno, l'accesso alla rete (network egress), poi aggiungi il dominio del server (`studio.example.com`, senza `https://`) ai domini aggiuntivi consentiti; con un piano Team o Enterprise lo fa il proprietario dell'organizzazione, in **Organization settings → Capabilities**. Senza, Claude ti dà un link per caricarlo a mano. Nel progetto il video è in Asset.

Per Claude Code c'è anche un plugin con la skill e i comandi (`/motion-studio:open`, `/motion-studio:export`, `/motion-studio:feedback`):

```
/plugin marketplace add Aleloca/motion-studio
/plugin install motion-studio@motion-studio
```

Dalla 0.3.0 il plugin non accede più da solo: serve il connettore qui sopra. Gli accessi fatti con il plugin 0.2.0 hanno smesso di funzionare con la 0.3.0.

Il pacchetto npm `@motion-studio/cli` non avvia più Motion Studio: dice solo che Motion Studio ora funziona su un server.

Altre piattaforme (Trion, ...) possono far fare a Motion Studio grafiche e video con un'API stabile, una chiave propria, webhook firmati e cancellazione vera: vedi [API di servizio](docs/service-api.md) (in inglese).

## Lingua

Motion Studio è disponibile in inglese e italiano. La lingua è un'unica impostazione per tutto il server: un amministratore la cambia in **Impostazioni → Generali → Lingua**. Per aggiungere un'altra lingua vedi [CONTRIBUTING.md](CONTRIBUTING.md#adding-a-language) (in inglese).

## Per saperne di più

- [Guida utente](https://aleloca.github.io/motion-studio/guide.html) (in inglese): ogni funzione, passo per passo, con screenshot.
- [Installazione del server](docs/self-hosting.it.md), [file di deploy](deploy/README.md), [Sicurezza](SECURITY.md).
- Per chi sviluppa (in inglese): [CONTRIBUTING.md](CONTRIBUTING.md) (avvio dal sorgente), [contratto di output](docs/output-contract.md), [provider](docs/providers.md), [backend dell'agente](docs/agent-backends.md).

## Licenza

MIT
