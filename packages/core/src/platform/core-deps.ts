import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseClaudeVersion } from '../agent/agent-capabilities.ts';
import { ClaudeCodeRunner } from '../agent/claude-code-runner.ts';
import { cachedSandboxDetection } from '../agent/sandbox.ts';
import { readBilling, runDoctor, type ShellPathOrigin } from '../doctor.ts';
import { execCommand } from '../exec.ts';
import { Git } from '../git.ts';
import { createFfmpegTools, reloadableMediaTools } from '../media/media-tools.ts';
import type { ChromiumProviderFactory } from '../render/chromium-provider.ts';
import { findFfmpeg } from '../render/encode.ts';
import { createRenderEngine } from '../render/renderer.ts';
import type { ServerDeps } from '../server/app.ts';
import { refreshToolPath } from '../setup/tool-path.ts';

/** The `studio` MCP server in the source tree (dev); a packaged server passes its own path. */
const DEV_MCP_SERVER = fileURLToPath(new URL('../../../mcp-studio/src/server.mjs', import.meta.url));

export interface SharedCoreDepsOptions {
  /** The server's data folder: Doctor checks, the tool folders on the PATH and the Chrome for Testing the renderer looks for. */
  configDir: string;
  claudeCommand: string[];
  mcpServerPath?: string;
  mcpEnv?: Record<string, string>;
  renderProvider?: ChromiumProviderFactory;
  shellPath?: ShellPathOrigin;
}

/** The core deps that are the machine's, not a workspace's: built once per process, shared by every core it runs. */
export type SharedCoreDeps = Required<Pick<ServerDeps, 'git' | 'runner' | 'doctor' | 'claudeVersion' | 'billing' | 'media' | 'render' | 'sandbox'>>
  & Pick<ServerDeps, 'mcpCommand' | 'mcpEnv'>;

/**
 * The machine's programs as the workspace cores see them (Git, Claude Code, the Doctor, FFmpeg, the renderer, the sandbox,
 * the `studio` MCP server command), built once by the platform's `startPlatformServer`. `toolPath` re-reads the PATH
 * additions (the tool folders); `refreshMedia` re-detects FFmpeg.
 */
export async function createSharedCoreDeps(opts: SharedCoreDepsOptions): Promise<{ deps: SharedCoreDeps; toolPath: () => Promise<string>; refreshMedia: () => Promise<void> }> {
  const { configDir, claudeCommand } = opts;
  // User report 91: the folders where Claude Code (~/.local/bin) and FFmpeg are installed, and on Windows the PATH the
  // registry holds now, appended to this process's PATH, at start and before every check.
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
    doctor: async (extra) => { await toolPath(); await media.refresh(); return runDoctor({ exec: execCommand, claudeCommand, sandbox: extra.sandbox, workspacePath: extra.workspacePath ?? null, configDir, home: homedir(), ...(opts.shellPath ? { shellPath: opts.shellPath } : {}), ffmpegInfo: () => findFfmpeg(), ...(extra.agentOptIn ? { agentOptIn: extra.agentOptIn } : {}) }); },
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
