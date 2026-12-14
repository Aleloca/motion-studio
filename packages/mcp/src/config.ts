import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/** Where the plugin keeps its sign-ins: one token per server, in a file only the user can read. */
export const CREDENTIALS_FILE = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'motion-studio', 'credentials.json');

export interface ServerCredentials {
  token: string;
  email: string;
  name: string;
  expiresAt: string;
}

export interface Credentials {
  default?: string;
  servers: Record<string, ServerCredentials>;
}

export async function readCredentials(): Promise<Credentials> {
  try {
    const c = JSON.parse(await readFile(CREDENTIALS_FILE, 'utf8')) as Credentials;
    return { servers: c.servers ?? {}, ...(c.default ? { default: c.default } : {}) };
  } catch {
    return { servers: {} };
  }
}

/** Written `0600` in a `0700` folder, through a temp file so a crash never leaves half a file. */
export async function saveCredentials(c: Credentials): Promise<void> {
  const dir = dirname(CREDENTIALS_FILE);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmp = `${CREDENTIALS_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, CREDENTIALS_FILE);
}

/** `ms.example.com` or `https://ms.example.com/` → `https://ms.example.com`. Plain http only on loopback hosts. */
export function normalizeServer(input: string): string {
  const raw = input.trim().replace(/\/+$/, '');
  const u = new URL(/^https?:\/\//.test(raw) ? raw : `https://${raw}`);
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname) && !u.hostname.endsWith('.localhost')) {
    throw new Error('The Motion Studio server must use https.');
  }
  return u.origin;
}

// --- per-folder link -------------------------------------------------------------------------

/** `.motion-studio.json` in the folder's root: which server project this folder works on. */
export interface ProjectLink {
  server: string;
  workspaceId: string;
  project: string;
  name?: string;
}

export const PROJECT_FILE = '.motion-studio.json';

export function projectRoot(dir?: string): string {
  return resolve(dir || process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

export async function readProjectLink(root: string): Promise<ProjectLink | undefined> {
  try {
    const p = JSON.parse(await readFile(join(root, PROJECT_FILE), 'utf8')) as ProjectLink;
    return p.server && p.workspaceId && p.project ? p : undefined;
  } catch {
    return undefined;
  }
}

export async function writeProjectLink(root: string, link: ProjectLink): Promise<void> {
  await writeFile(join(root, PROJECT_FILE), JSON.stringify(link, null, 2) + '\n');
}
