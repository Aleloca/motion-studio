import { execFile, spawn } from 'node:child_process';
import { chmod, mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { hardenedGitEnv } from '../git-safety.ts';
import { KeyedMutex } from '../keyed-mutex.ts';

const exec = promisify(execFile);

/** At most this many git requests per plugin token in the window (a clone or a push is 2 or 3 requests). */
export const PLUGIN_GIT_RATE = { max: 120, windowMs: 60_000 } as const;

/**
 * Only `refs/incoming/<uuid v4>` (lowercase) can be pushed, and only once: a push is a proposal the server checks (Task 4) before anything
 * reaches the project. Nothing else of the quarantine repository can be changed.
 */
const PRE_RECEIVE = `#!/bin/sh
z=0000000000000000000000000000000000000000
while read old new ref; do
  if ! printf '%s\\n' "$ref" | grep -Eqx 'refs/incoming/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'; then
    echo "Motion Studio: push to refs/incoming/<id> only (got $ref)" >&2; exit 1
  fi
  if [ "$old" != "$z" ]; then echo "Motion Studio: $ref already exists" >&2; exit 1; fi
done
`;

export type GitService = 'git-upload-pack' | 'git-receive-pack';

const INCOMING_REF = /^refs\/incoming\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const isReadable = (v: unknown): v is Readable =>
  typeof v === 'object' && v !== null && typeof (v as Readable).pipe === 'function' && typeof (v as Readable).on === 'function';

/** Writes a file aside and renames it into place. */
async function replaceFile(path: string, data: string, mode: number): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, data);
  await chmod(tmp, mode);
  await rename(tmp, path);
}

/**
 * Server phase 7: the project sources over git's smart HTTP protocol (`git http-backend`), for the plugin of a local Claude
 * Code. Fetches are served from the project's own repository; pushes land in a quarantine repository per project
 * (`<dataDir>/plugin-git/<ws>/<slug>.git`, borrowing the project's objects), never in the project itself.
 */
export class GitGateway {
  private ready: Promise<boolean> | undefined;
  private readonly lock = new KeyedMutex();

  constructor(private readonly dataDir: string, private readonly log: (line: string) => void) {}

  /** Whether git is installed on the server (checked once). */
  available(): Promise<boolean> {
    this.ready ??= exec('git', ['--version'], { env: hardenedGitEnv() }).then(
      () => true,
      () => {
        this.log('git: not installed, the plugin cannot clone or push (install git, or use the Docker image)');
        return false;
      },
    );
    return this.ready;
  }

  /** The quarantine repository of a project's pushes. */
  incomingDir(ws: string, slug: string): string {
    return join(this.dataDir, 'plugin-git', ws, `${slug}.git`);
  }

  private git(gitDir: string, args: string[]) {
    return exec('git', ['--git-dir', gitDir, ...args], { env: hardenedGitEnv(), maxBuffer: 16 * 1024 * 1024 });
  }

  /**
   * The quarantine repository, created on first use. Its alternates, config and hook are written every time (cheap), so a
   * repository left half-made by an interrupted call is completed by the next. One call per repository at a time, and each
   * file replaced whole (written aside, then renamed): a push in flight never reads a half-written one.
   */
  ensureIncoming(ws: string, slug: string, projectDir: string): Promise<string> {
    const dir = this.incomingDir(ws, slug);
    return this.lock.run(dir, async () => {
      if (!(await stat(join(dir, 'HEAD')).then(() => true, () => false))) {
        await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
        await exec('git', ['init', '--quiet', '--bare', dir], { env: hardenedGitEnv() });
      }
      await mkdir(join(dir, 'objects', 'info'), { recursive: true });
      await replaceFile(join(dir, 'objects', 'info', 'alternates'), `${join(projectDir, '.git', 'objects')}\n`, 0o644);
      for (const [k, v] of [['receive.fsckObjects', 'true'], ['receive.denyDeletes', 'false'], ['http.receivepack', 'true']] as const) {
        await this.git(dir, ['config', k, v]);
      }
      await mkdir(join(dir, 'hooks'), { recursive: true });
      await replaceFile(join(dir, 'hooks', 'pre-receive'), PRE_RECEIVE, 0o755);
      return dir;
    });
  }

  /** Deletes a pushed ref of the quarantine repository; a ref (or repository) that is not there is no error. */
  async deleteIncoming(ws: string, slug: string, ref: string): Promise<void> {
    if (!INCOMING_REF.test(ref)) throw new Error(`not an incoming ref: ${ref}`);
    const dir = this.incomingDir(ws, slug);
    if (!(await stat(join(dir, 'HEAD')).then(() => true, () => false))) return;
    const there = await this.git(dir, ['rev-parse', '--verify', '--quiet', ref]).then(() => true, () => false);
    if (!there) return;
    await this.git(dir, ['update-ref', '-d', ref]);
  }

  /** Which service a smart-HTTP request is for (anything else is refused). */
  static service(rest: string, query: Record<string, string | undefined>, method: string): GitService | undefined {
    if (method === 'GET' && rest === 'info/refs') {
      const s = query.service;
      return s === 'git-upload-pack' || s === 'git-receive-pack' ? s : undefined;
    }
    if (method === 'POST' && (rest === 'git-upload-pack' || rest === 'git-receive-pack')) return rest;
    return undefined;
  }

  /**
   * Runs `git http-backend` for a request (CGI) and streams its answer. `GIT_PROJECT_ROOT` is `root` (default: the parent
   * of `gitDir`) and `PATH_INFO` the path of `gitDir` under it, then `rest`. `config`: extra `-c` settings, given to git
   * through `GIT_CONFIG_COUNT` (protected config, which the repository cannot override).
   */
  async serve(
    req: FastifyRequest, reply: FastifyReply,
    o: { gitDir: string; rest: string; remoteUser: string; root?: string; config?: Array<[string, string]> },
  ): Promise<void> {
    // A POST's body must be the raw request stream (the git content types' parser): anything else is refused before a
    // child exists, so no git ever waits on a stdin nobody feeds.
    const body: Readable | undefined = req.method === 'POST' && isReadable(req.body) ? req.body : undefined;
    if (req.method === 'POST' && !body) throw new Error('git http-backend: the request body is not a stream');
    const root = o.root ?? dirname(o.gitDir);
    const under = o.root === undefined ? basename(o.gitDir) : relative(root, o.gitDir);
    const config = o.config ?? [];
    const query = req.raw.url?.split('?')[1] ?? '';
    const child = spawn('git', ['http-backend'], {
      env: {
        ...hardenedGitEnv(),
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: `/${under}/${o.rest}`,
        REQUEST_METHOD: req.method,
        QUERY_STRING: query,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        REMOTE_USER: o.remoteUser,
        REMOTE_ADDR: req.ip,
        ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}),
        ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
        ...(config.length ? {
          GIT_CONFIG_COUNT: String(config.length),
          ...Object.fromEntries(config.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
        } : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const res = reply.raw;
    try {
      child.stderr.on('data', (d: Buffer) => this.log(`git http-backend: ${d.toString().trim()}`));
      // A client that goes away mid-push: git's stdin closes with an error, which is git's to report.
      child.stdin.on('error', () => {});
      reply.hijack();
      res.on('close', () => { if (child.exitCode === null) child.kill(); });
      if (body) {
        body.on('error', () => child.kill());
        body.pipe(child.stdin);
      } else child.stdin.end();
    } catch (err) {
      // Whatever failed while wiring the child up: it is stopped, and the request answered here (the reply is ours now).
      child.kill();
      this.log(`git http-backend: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
      return;
    }
    let head = Buffer.alloc(0);
    let headersSent = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (headersSent) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const crlf = head.indexOf('\r\n\r\n');
      const end = crlf >= 0 ? crlf : head.indexOf('\n\n');
      if (end < 0) return;
      const sep = crlf >= 0 ? 4 : 2;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString('latin1').split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10) || 200;
        else headers[k] = v;
      }
      res.writeHead(status, { ...headers, 'Cache-Control': 'no-store' });
      headersSent = true;
      const body = head.subarray(end + sep);
      if (body.length) res.write(body);
    });
    await new Promise<void>((done) => {
      let ended = false;
      const end = (ok: boolean) => {
        if (ended) return;
        ended = true;
        if (!headersSent) res.writeHead(ok ? 200 : 500);
        res.end();
        done();
      };
      child.on('close', (code) => end(code === 0));
      child.on('error', () => end(false));
    });
  }
}
