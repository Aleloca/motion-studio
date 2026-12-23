<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img src="docs/assets/logo.svg" alt="Motion Studio" height="72">
  </picture>
</p>

<h1 align="center">Motion Studio</h1>

<p align="center"><strong>Brief in. Motion out.</strong><br>
An open-source app on top of Claude Code that turns a brief into motion-graphics videos for every format. It runs on a server your team shares.</p>

<p align="center">🇮🇹 <a href="README.it.md">Italiano</a></p>

<p align="center">
  <a href="https://github.com/Aleloca/motion-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Aleloca/motion-studio?label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="https://github.com/Aleloca/motion-studio/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Aleloca/motion-studio/ci.yml?branch=main&label=CI" alt="CI status"></a>
  <a href="https://github.com/Aleloca/motion-studio/actions/workflows/pages.yml"><img src="https://img.shields.io/github/actions/workflow/status/Aleloca/motion-studio/pages.yml?branch=main&label=Pages" alt="Pages status"></a>
</p>

<p align="center">
  <a href="https://aleloca.github.io/motion-studio/#final-cut"><img src="docs/assets/hero.gif" alt="A brief becomes three variants, then a change in the chat, then every format recomposed" width="720"></a><br>
  <a href="https://aleloca.github.io/motion-studio/#final-cut">Watch the full film</a>
</p>


## What it does

- **Brief to variants:** one brief, up to five creative directions side by side, each with every format.
- **Change it by chat or by hand:** ask the agent for changes, or edit the composition directly in the editor.
- **Your brand:** read from your website or your codebase (palette, fonts, logos, tone).
- **Images, voice-over, music and video clips:** generated on your own provider keys (OpenAI, ElevenLabs, Higgsfield), always asking before a paid call.
- **Every format recomposed:** a dedicated layout for each channel, not a crop.
- **Languages and subtitles:** translate into up to 10 languages; subtitles are transcribed on the server and exported as .srt or .vtt.
- **Export:** an mp4 for videos and an image for stills, named and organised for each format.
- **Client review links:** the client opens a link, leaves notes on a moment of the video and approves, with no account.

The agent is [Claude Code](https://docs.claude.com/claude-code), running on your server in a sandbox. Projects are folders of JSON/Markdown files versioned with git, mirrored to your own S3 bucket. Motion Studio is free and MIT licensed; the Claude account is yours, and needs a plan that includes Claude Code (or an Anthropic API key).

## Start

1. **Install the server.** One Docker image, behind your own HTTPS. Follow the [install chapter of the user guide](https://aleloca.github.io/motion-studio/guide.html#install), or the full reference, [docs/self-hosting.md](docs/self-hosting.md) ([italiano](docs/self-hosting.it.md)). The files are in [deploy/](deploy/README.md).
2. **Create the admin.** `docker compose logs motion-studio | grep 'First admin invite'` prints the invite link: open it, set a password, turn on two-step verification ([The first admin](https://aleloca.github.io/motion-studio/guide.html#first-admin)).
3. **Add a Claude account.** In **Administration → Claude accounts → Add account**, paste a token from `claude setup-token` or an API key. Accounts are added only in the app, never in a file.

Then create a workspace and a project, open **Creatives → New creative**, write the brief and press **Generate**.

## Server

A team runs one server and everyone signs in to it from a browser or the desktop app. It is a single container (`ghcr.io/aleloca/motion-studio`, tags `0.3.1`, `0.3`, `latest`) with everything it runs inside: git, FFmpeg, Chrome, Whisper and Claude Code.

- **Where things run.** The app and the live preview are served on two hostnames of your own; the agents and the renders run in the container, in a sandbox, away from the database and other workspaces; projects live on the host's disk and are mirrored to an S3 bucket.
- **Needs.** A Linux host with Docker Engine and Compose v2, Ubuntu 24.04 or later (AppArmor 4), about 4 vCPU and 8 GB of memory, two hostnames, HTTPS (your reverse proxy, or the standalone compose file with its own Caddy) and, recommended, an S3-compatible bucket for backups (the server also runs without one).
- **People.** Workspaces with members and roles, one editor per creative at a time, a queue for agent runs and renders, Claude accounts per workspace.
- **Updating and backups:** [docs/self-hosting.md](docs/self-hosting.md#updating), [backups](docs/self-hosting.md#backups-and-restore).

## Desktop app

The app opens your server. At first start it asks for the server's address (`https://`, or `http://` only for a server on the same computer), then shows the server's sign-in. It adds **Save to a folder…** for exports and **Import a folder**. Download it from [Releases](https://github.com/Aleloca/motion-studio/releases/latest): version 0.2.0 and later.

- **macOS:** the `.dmg` for Apple Silicon (`arm64`) or Intel (`x64`), signed and notarized. Updates install on restart.
- **Windows:** the `.exe`, not signed yet: when SmartScreen shows "Windows protected your PC", click **More info**, then **Run anyway**.
- **Linux:** the `.AppImage`: `chmod +x Motion*.AppImage`, then run it.

The 0.1.x installers on Releases are the old single-computer app: they do not update to 0.2.0.

## Connect Claude

Work on the server's projects from your own Claude: claude.ai, the Claude apps or Claude Code. Your server's address followed by `/mcp` is a remote MCP connector (here `https://studio.example.com/mcp`; use your own `PLATFORM_ORIGIN`).

- **claude.ai and the Claude apps:** **Settings → Connectors → Add custom connector**, with the URL `https://studio.example.com/mcp`.
- **Claude Code:** run

```
claude mcp add --transport http motion-studio https://studio.example.com/mcp
```

The first time, the browser opens on your server: approve with a fresh two-step code (two-step verification must be on). Claude then acts as you, with your role in each workspace: it opens a creative's draft, saves it as a new version, exports and answers the client's review; paid services always ask you first. **My account → Apps connected to Motion Studio** lists the connections and disconnects them. See [Connect Claude](https://aleloca.github.io/motion-studio/guide.html#connect-claude).

**Analyse a video from the chat:** attach it and ask, for example, "analyse and transcribe this video in project X". The server's own Claude and Whisper do the work and Claude brings back the summary, the transcript and links (no sign-in, 24 hours) to watch it and download TXT, SRT and VTT. For Claude to upload the file itself, open claude.ai in the browser, **Settings → Capabilities**: turn on code execution and, under it, network egress, then add the server's domain (`studio.example.com`, without `https://`) to the additional allowed domains; on Team and Enterprise plans the organization's owner does it under **Organization settings → Capabilities**. Without it, Claude gives you a link to upload by hand.

For Claude Code there is also a plugin with the skill and the commands (`/motion-studio:open`, `/motion-studio:export`, `/motion-studio:feedback`):

```
/plugin marketplace add Aleloca/motion-studio
/plugin install motion-studio@motion-studio
```

Since 0.3.0 the plugin no longer signs in by itself: it needs the connector above. Sign-ins made with plugin 0.2.0 stopped working at 0.3.0.

The npm package `@motion-studio/cli` no longer starts Motion Studio: it only says that Motion Studio now runs on a server.

Other platforms (Trion, ...) can have graphics and videos made by Motion Studio through a stable API with their own key, signed webhooks and true deletion: see [Service API](docs/service-api.md).

## Language

Motion Studio is available in English and Italian. The language is one setting for the whole server: an admin changes it in **Settings → General → Language**. To add another language, see [CONTRIBUTING.md](CONTRIBUTING.md#adding-a-language).

## Learn more

- [User guide](https://aleloca.github.io/motion-studio/guide.html): every feature, step by step, with screenshots.
- [Self-hosting](docs/self-hosting.md), [deploy files](deploy/README.md), [Security](SECURITY.md).
- For developers: [CONTRIBUTING.md](CONTRIBUTING.md) (running from source), [output contract](docs/output-contract.md), [providers](docs/providers.md), [agent backends](docs/agent-backends.md).

## License

MIT
