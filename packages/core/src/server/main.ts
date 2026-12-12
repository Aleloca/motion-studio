import { createRenderEngine } from '../render/renderer.ts';
import { findFfmpeg } from '../render/encode.ts';
import type { ChromiumProviderFactory } from '../render/chromium-provider.ts';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { LanguageSetting, Locale, UpdatesState } from '@motion-studio/shared';
import type { FastifyInstance } from 'fastify';
import open from 'open';
import { sweepRunDir } from '../agent/launcher.ts';
import { sweepRenderTempDirs } from '../render/render-sweep.ts';
import { ClaudeCodeRunner, claudeCommandFromEnv } from '../agent/claude-code-runner.ts';
import { cachedSandboxDetection } from '../agent/sandbox.ts';
import { AppConfigStore, defaultConfigDir } from '../app-config.ts';
import { AgentBridge } from '../bridge/bridge.ts';
import { homedir } from 'node:os';
import { readBilling, runDoctor, type ShellPathOrigin } from '../doctor.ts';
import { parseClaudeVersion } from '../agent/agent-capabilities.ts';
import { LanguageController, detectSystemLocales, t } from '../i18n.ts';
import { execCommand } from '../exec.ts';
import { Git } from '../git.ts';
import { createFfmpegTools, reloadableMediaTools } from '../media/media-tools.ts';
import { refreshToolPath } from '../setup/tool-path.ts';
import { SetupService } from '../setup/setup-service.ts';
import { ffmpegBuildFor } from '../setup/ffmpeg-download.ts';
import { hostArch } from '../render/arch.ts';
import { KeyringVault, type SecretsVault } from '../secrets/vault.ts';
import { WorkspaceError } from '../workspace-store.ts';
import { buildServer, type ServerDeps } from './app.ts';
import { revealTarget } from './reveal.ts';
import { moveToTrash, type TrashFn } from '../trash.ts';
import { DownloadArea } from '../creatives/download-area.ts';
import { join } from 'node:path';
import { acquireBootLock, type BootLock } from './boot-lock.ts';
import { findRunningInstance, type RunningInstance } from './running-instance.ts';
import { loadOrCreateUiToken, removeServerInfo, uiUrl, writeServerInfo } from './ui-token.ts';

/** The `studio` MCP server in the source tree (dev); packaged builds pass their own path. */
const DEV_MCP_SERVER = fileURLToPath(new URL('../../../mcp-studio/src/server.mjs', import.meta.url));

/** Shows a folder to the user: selected in the Finder on macOS (never "opened" as an app bundle), opened elsewhere. */
async function revealFolder(p: string): Promise<void> {
  if (process.platform === 'darwin') {
    // The folder itself, not its parent (user report 21): an entry inside is selected.
    const r = await execCommand('open', ['-R', await revealTarget(p)]);
    if (r.code !== 0) throw new WorkspaceError(500, t().errors.revealFailed);
    return;
  }
  await open(p);
}

/** 4318 first (stable between runs), any free port when it is taken. */
async function listenAuto(app: FastifyInstance, host: string): Promise<string> {
  try {
    return await app.listen({ port: 4318, host });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    return app.listen({ port: 0, host });
  }
}

/** Thrown by startServer when another live Motion Studio already serves the same config folder: open its address instead. */
export class AlreadyRunningError extends Error {
  constructor(readonly alreadyRunning: RunningInstance) {
    super(t().errors.alreadyRunning({ port: alreadyRunning.port }));
    this.name = 'AlreadyRunningError';
  }
}

export interface StartServerOptions {
  /** 'auto': 4318, or a free port when busy. Default 4317. */
  port?: number | 'auto'; host?: string; configDir?: string; webDir?: string; claudeCommand?: string[]; mcpServerPath?: string;
  /** Extra env for the MCP server process (Electron passes { ELECTRON_RUN_AS_NODE: '1' }). */
  mcpEnv?: Record<string, string>;
  /** Defaults to the OS keychain. */
  vault?: SecretsVault;
  /** Where PATH came from (desktop): adds the optional `shell-path` Doctor check. */
  shellPath?: ShellPathOrigin;
  /** Desktop (decision 802): whether automatic updates are on; read per request by Settings → Updates and the Doctor. */
  updatesState?: () => UpdatesState;
  /** How long a live instance recorded in run/server.json gets to answer /api/health. Default 3 s. */
  healthTimeoutMs?: number;
  /** How long to wait for another boot holding run/boot.lock. Default 5 s. */
  bootLockWaitMs?: number;
  /** The user's preferred languages (first match wins) for the 'system' language setting. Default: detectSystemLocales(). */
  systemLocales?: string[];
  /**
   * The Chromium that renders compositions (spec §5.3): the desktop app injects its Electron provider here (Task 7).
   * Without it the core uses system Chrome, else a Chrome for Testing installed in `<configDir>/chromium/`.
   */
  renderProvider?: ChromiumProviderFactory;
  /**
   * Render settings of this app: `distDir`, the built composition runtime (a bundled core cannot find it next to its own
   * file: the desktop passes its resources' copy), and `parallel`, the pages (Electron windows) per render.
   */
  renderOptions?: { distDir?: string; parallel?: number };
  /**
   * Extra UI origins allowed to embed live previews, besides the core's own (`http://127.0.0.1:<port>`): the dev server
   * passes Vite's `http://localhost:5173` (src/server/dev.ts).
   */
  devUiOrigins?: string[];
  /**
   * Decision 915: where a deleted creative's folder goes. The desktop app passes Electron's `shell.trashItem`; default: the
   * core's own `moveToTrash` (macOS `~/.Trash`, the freedesktop Trash on Linux, refused elsewhere).
   */
  trash?: TrashFn;
  /**
   * Spec §7: the folder of the bundled `whisper-cli` and its Silero VAD model (the desktop app's resources). Absent (dev app,
   * npm CLI): no bundled Whisper; an installed one is still found or pointed to.
   */
  whisperDir?: string;
}

/**
 * The origins the core's own UI can be opened at: the one it listens on, and (when it listens on loopback) the other
 * loopback names of the same port, which the core's Host check accepts too (`http://localhost:<port>`, `[::1]`). They
 * all reach the same loopback listener, so allowing them as `frame-ancestors` of the live preview adds no origin another
 * program could take: a user who types `localhost:4317` gets previews (final wave C2).
 */
export function uiOriginsOf(url: string, host: string): string[] {
  const u = new URL(url);
  const list = [u.origin];
  if (['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    for (const name of ['localhost', '[::1]']) { const o = `${u.protocol}//${name}:${u.port}`; if (!list.includes(o)) list.push(o); }
    const v4 = `${u.protocol}//127.0.0.1:${u.port}`;
    if (!list.includes(v4)) list.push(v4);
  }
  return list;
}

export async function startServer(opts: StartServerOptions = {}) {
  const configDir = opts.configDir ?? defaultConfigDir();
  // One running instance per config folder: two cores would share workspace, jobs and run/ files. The boot lock makes
  // "check, then start and write server.json" atomic between two launches.
  const lock = await lockAndCheck(configDir, opts);
  try {
    return await startLocked(configDir, opts);
  } finally {
    await lock.release();
  }
}



/** Takes the boot lock and confirms no other instance runs; throws AlreadyRunningError when one does. */
async function lockAndCheck(configDir: string, opts: StartServerOptions): Promise<BootLock> {
  const check = async () => {
    const running = await findRunningInstance(configDir, { healthTimeoutMs: opts.healthTimeoutMs });
    if (running) throw new AlreadyRunningError(running);
  };
  let lock = await acquireBootLock(configDir, { waitMs: opts.bootLockWaitMs });
  if (lock === 'waited') {
    // The other boot has likely started by now.
    await check();
    lock = await acquireBootLock(configDir, { waitMs: 0 });
    if (lock === 'waited') throw new Error(t().errors.bootBusy);
  }
  try {
    await check();
  } catch (err) {
    await lock.release();
    throw err;
  }
  return lock;
}

/** Whether `host` is reachable only from this computer (user report 91: the setup's installs run only then). */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

export interface SharedCoreDepsOptions {
  /** The app data folder: Doctor checks, the setup's tool folders and the Chrome for Testing the renderer looks for. */
  configDir: string;
  claudeCommand: string[];
  mcpServerPath?: string;
  mcpEnv?: Record<string, string>;
  renderProvider?: ChromiumProviderFactory;
  shellPath?: ShellPathOrigin;
  updatesState?: () => UpdatesState;
}

/** The core deps that are the machine's, not a workspace's: built once per process, shared by every core it runs. */
export type SharedCoreDeps = Required<Pick<ServerDeps, 'git' | 'runner' | 'doctor' | 'claudeVersion' | 'billing' | 'media' | 'render' | 'sandbox'>>
  & Pick<ServerDeps, 'mcpCommand' | 'mcpEnv'>;

/**
 * The machine's programs as the cores see them (Git, Claude Code, the Doctor, FFmpeg, the renderer, the sandbox, the
 * `studio` MCP server command), shared by the single-user `startServer` and the platform's `startPlatformServer`.
 * `toolPath` re-reads the PATH additions (setup's folders); `refreshMedia` re-detects FFmpeg.
 */
export async function createSharedCoreDeps(opts: SharedCoreDepsOptions): Promise<{ deps: SharedCoreDeps; toolPath: () => Promise<string>; refreshMedia: () => Promise<void> }> {
  const { configDir, claudeCommand } = opts;
  // User report 91: the folders where the setup installs Claude Code (~/.local/bin) and FFmpeg, and on Windows the PATH
  // the registry holds now, appended to this process's PATH, at start and before every check.
  const toolPath = () => refreshToolPath({ env: process.env, home: homedir(), configDir, exec: execCommand }).catch(() => process.env.PATH ?? '');
  await toolPath();
  const media = reloadableMediaTools(await createFfmpegTools());
  const mcpServerPath = opts.mcpServerPath ?? DEV_MCP_SERVER;
  // Without the server file the agent runs as in phase 3 (anything that would prompt is denied) instead of failing to start.
  const mcpCommand = existsSync(mcpServerPath) ? [process.execPath, mcpServerPath] : null;
  // One detection shared by the agent launcher and the Doctor.
  const sandbox = cachedSandboxDetection();
  const deps: SharedCoreDeps = {
    git: new Git(),
    runner: new ClaudeCodeRunner(claudeCommand),
    mcpCommand, sandbox, ...(opts.mcpEnv ? { mcpEnv: opts.mcpEnv } : {}),
    doctor: async (extra) => { await toolPath(); await media.refresh(); return runDoctor({ updatesOff: opts.updatesState?.() === 'off', exec: execCommand, claudeCommand, sandbox: extra.sandbox, workspacePath: extra.workspacePath ?? null, configDir, home: homedir(), ...(opts.shellPath ? { shellPath: opts.shellPath } : {}), ffmpegInfo: () => findFfmpeg(), ...(extra.agentOptIn ? { agentOptIn: extra.agentOptIn } : {}) }); },
    // Phase 13: `claude --version` for the capability table (cached by the server).
    claudeVersion: async () => {
      const [bin, ...prefix] = claudeCommand;
      if (!bin) return null;
      const r = await execCommand(bin, [...prefix, '--version']);
      return r.code === 0 ? parseClaudeVersion(r.stdout) : null;
    },
    billing: () => readBilling({ exec: execCommand, claudeCommand }),
    media: media.tools,
    render: createRenderEngine({ ...(opts.renderProvider ? { provider: opts.renderProvider } : {}), appDataDir: configDir }),
  };
  return { deps, toolPath, refreshMedia: () => media.refresh() };
}

async function startLocked(configDir: string, opts: StartServerOptions) {
  const claudeCommand = opts.claudeCommand ?? claudeCommandFromEnv();
  const host = opts.host ?? '127.0.0.1';
  const shared = await createSharedCoreDeps({
    configDir, claudeCommand,
    ...(opts.mcpServerPath !== undefined ? { mcpServerPath: opts.mcpServerPath } : {}),
    ...(opts.mcpEnv ? { mcpEnv: opts.mcpEnv } : {}),
    ...(opts.renderProvider ? { renderProvider: opts.renderProvider } : {}),
    ...(opts.shellPath ? { shellPath: opts.shellPath } : {}),
    ...(opts.updatesState ? { updatesState: opts.updatesState } : {}),
  });
  const { toolPath } = shared;
  const setup = new SetupService({
    claudeCommand: () => claudeCommand, exec: execCommand, configDir, allowed: isLoopbackHost(host),
    ffmpegBuild: ffmpegBuildFor(process.platform, await hostArch()),
    onChanged: async () => { await toolPath(); await shared.refreshMedia(); },
  });
  // Leftovers (config and token files) of a run that was killed with the app; no other instance is alive here.
  await sweepRunDir(configDir).catch(() => {});
  // Render work folders and browser profiles a killed render left in the OS temp folder (only unused, old `ms-render-*`).
  void sweepRenderTempDirs().catch(() => {});
  const bridge = new AgentBridge();
  const uiToken = await loadOrCreateUiToken(configDir);
  const appConfig = new AppConfigStore(configDir);
  const language = new LanguageController((await appConfig.read()).language, opts.systemLocales ?? detectSystemLocales());
  language.apply();
  // Filled once the server listens (its port is known only then); read at every preview mint.
  const uiOrigins: string[] = [...(opts.devUiOrigins ?? [])];
  let compositionOrigin: string | null = null;
  const app = await buildServer({
    uiToken,
    appConfig, language,
    configDir,
    ...shared.deps,
    bridge,
    ...(opts.updatesState ? { updatesState: opts.updatesState } : {}),
    setup,
    webDir: opts.webDir,
    vault: opts.vault ?? new KeyringVault(),
    ...(opts.renderOptions ? { renderOptions: { ...opts.renderOptions } } : {}),
    onCompositionOrigin: (o) => { compositionOrigin = o; },
    openPath: revealFolder,
    trash: opts.trash ?? ((p) => moveToTrash(p)),
    // Server phase 6: exports are staged in the config folder until this single-user server goes (Task 8).
    downloads: new DownloadArea(join(configDir, 'downloads')),
    uiOrigins: () => uiOrigins,
    ...(opts.whisperDir ? { whisperDir: opts.whisperDir } : {}),
  });
  const url = opts.port === 'auto' ? await listenAuto(app, host) : await app.listen({ port: opts.port ?? 4317, host });
  bridge.setOrigin(url);
  // The core serves the UI itself (CLI and desktop): its own origin may embed live previews; dev adds Vite's.
  uiOrigins.push(...uiOriginsOf(url, host));
  const port = Number(new URL(url).port);
  // For `motion-studio --print-url`; removed on a clean shutdown.
  await writeServerInfo(configDir, { port, pid: process.pid, startedAt: new Date().toISOString() }).catch(() => {});
  return {
    url, port,
    /** The language the core currently uses, and a subscription to its changes (returns the unsubscribe). */
    locale: () => language.locale,
    onLocaleChange: (cb: (locale: Locale, setting: LanguageSetting) => void) => language.onChange(cb),
    /** The address to open: it carries the UI token in the fragment. */
    appUrl: uiUrl(port, uiToken),
    /** The live-preview composition server's exact origin, or null while it is not running (read it live: it may restart). */
    compositionOrigin: () => compositionOrigin,
    // server.json is removed only when it is still this process's.
    close: async () => { await app.close(); await removeServerInfo(configDir, process.pid); },
  };
}
