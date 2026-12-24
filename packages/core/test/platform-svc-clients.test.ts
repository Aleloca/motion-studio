// @vitest-environment node
/** Service API phase 1, Task 1: the platforms that call the service API with their own key. */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Accounts } from '../src/platform/accounts.ts';
import { buildPlatformApp } from '../src/platform/app.ts';
import { AuditLog } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { clientActor, ServiceClients } from '../src/platform/svc/clients.ts';
import { ServiceObjects } from '../src/platform/svc/objects.ts';
import { SvcOutbox } from '../src/platform/svc/webhooks.ts';
import { Workspaces } from '../src/platform/workspaces.ts';

const PW = 'correct horse battery';
const HOUR = 3_600_000;

let dir: string;
let secretKey: Buffer;
let p: PlatformDb;
let clock: number;
const now = () => clock;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ms-svc-clients-'));
  secretKey = randomBytes(32);
  clock = Date.UTC(2026, 11, 23, 12);
});
afterEach(async () => { p?.close(); await rm(dir, { recursive: true, force: true }); });

describe('ServiceClients', () => {
  const setup = () => {
    p = openPlatformDb(dir);
    p.db.prepare(`INSERT INTO users (id, email, name, password_hash, is_admin, disabled, created_at) VALUES ('u1','u1@x.test','N','h',0,0,1)`).run();
    const ws = new Workspaces(p, dir, now).create('A', 'u1').id;
    return { ws, clients: new ServiceClients(p.db, secretKey, now) };
  };

  it('creates a client and shows the key and secret once', () => {
    const { ws, clients } = setup();
    const made = clients.create(ws, 'Trion', 'u1', 'https://trion.example/hook');
    expect(made.key).toMatch(/^mss_[A-Za-z0-9_-]{43,}$/);
    expect(made.client.keyPrefix).toBe(made.key.slice(0, 12));
    const listed = JSON.stringify(clients.list(ws));
    expect(listed).not.toContain(made.key);
    expect(listed).not.toContain(made.webhookSecret);
    expect(clients.authenticate(made.key)?.id).toBe(made.client.id);
    expect(clients.authenticate(made.key + 'x')).toBeNull();
    expect(clients.authenticate('mss_nope')).toBeNull();
    expect(clients.get(made.client.id)?.lastUsedAt).toBe(new Date(clock).toISOString());
    expect(clients.webhookSecret(made.client.id)).toBe(made.webhookSecret);
    const raw = p.db.prepare('SELECT webhook_secret_enc, key_hash FROM service_clients').get() as { webhook_secret_enc: string; key_hash: string };
    expect(raw.webhook_secret_enc).not.toContain(made.webhookSecret);
    expect(raw.key_hash).not.toContain(made.key);
    expect(clientActor(made.client)).toEqual({ userId: `client:${made.client.id}`, label: 'Trion', role: 'member', via: 'service', tokenName: 'Trion' });
  });

  it('rotation keeps the old key 24 h; revocation is immediate', () => {
    const { ws, clients } = setup();
    const { client, key: oldKey } = clients.create(ws, 'Trion', 'u1', null);
    const { key: newKey } = clients.rotateKey(client.id);
    expect(newKey).not.toBe(oldKey);
    expect(clients.authenticate(oldKey)?.id).toBe(client.id);
    expect(clients.authenticate(newKey)?.id).toBe(client.id);
    clock += 24 * HOUR + 1000;
    expect(clients.authenticate(oldKey)).toBeNull();
    expect(clients.authenticate(newKey)?.id).toBe(client.id);
    const second = clients.rotateKey(client.id).key;
    expect(clients.authenticate(newKey)).not.toBeNull();
    clients.revoke(client.id);
    expect(clients.authenticate(newKey)).toBeNull();
    expect(clients.authenticate(second)).toBeNull();
    expect(clients.get(client.id)?.revokedAt).not.toBeNull();
  });

  it('rotating the webhook secret replaces it', () => {
    const { ws, clients } = setup();
    const made = clients.create(ws, 'Trion', 'u1', null);
    const { webhookSecret } = clients.rotateWebhookSecret(made.client.id);
    expect(webhookSecret).not.toBe(made.webhookSecret);
    expect(clients.webhookSecret(made.client.id)).toBe(webhookSecret);
  });
});

describe('service client routes', () => {
  let app: FastifyInstance;
  let n = 0;
  const setup = async () => {
    app = await buildPlatformApp({ dataDir: dir, secretKey, insecureCookies: true });
    p = openPlatformDb(dir);
    const acc = new Accounts(p, secretKey);
    const wss = new Workspaces(p, dir);
    const make = async (isAdmin: boolean) => {
      const email = `u${++n}@x.test`;
      const { token } = acc.createInvite({ email, isAdmin, createdBy: null });
      return (await acc.acceptInvite(token, { name: 'N', password: PW })).user;
    };
    const boss = await make(true);
    const ws = wss.create('A', boss.id);
    const admin = await make(false); wss.setMember(ws.id, admin.id, 'admin', { isServerAdmin: true });
    const member = await make(false); wss.setMember(ws.id, member.id, 'member', { isServerAdmin: true });
    const as = async (email: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW }, remoteAddress: `10.0.1.${n}` });
      const cookie = String(res.headers['set-cookie']).split(';')[0]!;
      return (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
        app.inject({ method, url, payload: payload as object, headers: { cookie } });
    };
    return { ws: ws.id, admin, member, as };
  };
  afterEach(async () => { await app?.close(); });

  it('a member gets 403', async () => {
    const { ws, member, as } = await setup();
    const call = await as(member.email);
    expect((await call('GET', `/api/w/${ws}/service-clients`)).statusCode).toBe(403);
    expect((await call('POST', `/api/w/${ws}/service-clients`, { name: 'Trion' })).statusCode).toBe(403);
  });

  it('an admin creates, lists, rotates, revokes; only the creating answer carries secrets', async () => {
    const { ws, admin, as } = await setup();
    const call = await as(admin.email);
    const base = `/api/w/${ws}/service-clients`;
    const created = await call('POST', base, { name: 'Trion', webhookUrl: 'https://trion.example/hook' });
    expect(created.statusCode).toBe(200);
    const body = created.json();
    expect(body.key).toMatch(/^mss_/);
    expect(typeof body.webhookSecret).toBe('string');
    const id = body.client.id as string;

    const listed = await call('GET', base);
    expect(listed.json()).toHaveLength(1);
    expect(listed.body).not.toContain(body.key);
    expect(listed.body).not.toContain(body.webhookSecret);
    expect(listed.json()[0]).not.toHaveProperty('key');

    const rotated = await call('POST', `${base}/${id}/rotate-key`);
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().key).not.toBe(body.key);
    const hook = await call('POST', `${base}/${id}/rotate-webhook-secret`);
    expect(hook.json().webhookSecret).not.toBe(body.webhookSecret);
    expect((await call('PATCH', `${base}/${id}`, { webhookUrl: null })).json().webhookUrl).toBeNull();

    expect((await call('DELETE', `${base}/${id}`)).statusCode).toBe(200);
    expect((await call('GET', base)).json()[0].revokedAt).not.toBeNull();
    expect((await call('POST', `${base}/${id}/rotate-key`)).statusCode).toBe(409);
    expect((await call('DELETE', `${base}/nope`)).statusCode).toBe(404);

    const actions = new AuditLog(p).query({ workspaceId: ws }).entries.map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['service_client.created', 'service_client.rotated', 'service_client.revoked']));
    const created1 = new AuditLog(p).query({ action: 'service_client.created' }).entries[0]!;
    expect(created1.actorLabel).toBe(admin.email);
    expect(JSON.stringify(new AuditLog(p).query({ workspaceId: ws }).entries)).not.toContain(body.key);
  });

  it('the list carries the month cost, the live project count and the failed events of each client', async () => {
    const { ws, admin, as } = await setup();
    const call = await as(admin.email);
    const base = `/api/w/${ws}/service-clients`;
    const id = (await call('POST', base, { name: 'Trion' })).json().client.id as string;
    const other = (await call('POST', base, { name: 'Other' })).json().client.id as string;
    expect((await call('GET', base)).json()[0]).toMatchObject({ monthUsd: 0, projectCount: 0, failedEvents: 0 });
    const month = new Date().toISOString().slice(0, 7);
    const usage = p.db.prepare(`INSERT INTO workspace_usage (workspace_id, month, provider, cost_usd, kind, actor_id, at) VALUES (?, ?, ?, ?, 'x', ?, 1)`);
    usage.run(ws, month, 'openai', 1.25, `client:${id}`);
    usage.run(ws, month, 'claude', 0.5, `client:${id}`);
    usage.run(ws, '2020-01', 'openai', 9, `client:${id}`);
    usage.run(ws, month, 'openai', 4, `client:${other}`);
    const objects = new ServiceObjects(p.db);
    const add = (ref: string) => objects.add({ clientId: id, kind: 'project', externalRef: ref, workspaceId: ws, projectSlug: ref, internalId: ref });
    add('a'); const gone = add('b'); add('c');
    objects.markPurged(gone.publicId);
    const outbox = new SvcOutbox(p.db);
    const ev = outbox.enqueue(id, 'job.failed', { jobId: 'j' });
    outbox.enqueue(id, 'job.failed', { jobId: 'k' });
    p.db.prepare('UPDATE svc_outbox SET failed_at = 1 WHERE event_id = ?').run(ev.eventId);
    const row = (await call('GET', base)).json().find((c: { id: string }) => c.id === id);
    expect(row).toMatchObject({ monthUsd: 1.75, projectCount: 2, failedEvents: 1 });
    expect((await call('GET', base)).json().find((c: { id: string }) => c.id === other)).toMatchObject({ monthUsd: 4, projectCount: 0, failedEvents: 0 });
  });

  it('a webhook URL that is not https or is a private address is refused 400', async () => {
    const { ws, admin, as } = await setup();
    const call = await as(admin.email);
    const base = `/api/w/${ws}/service-clients`;
    for (const url of ['http://trion.example/hook', 'https://localhost/hook', 'https://127.0.0.1/hook', 'https://10.0.0.5/hook', 'https://192.168.1.1/x', 'ftp://a.example/', 'not a url']) {
      const res = await call('POST', base, { name: 'X', webhookUrl: url });
      expect(res.statusCode, url).toBe(400);
    }
    expect((await call('GET', base)).json()).toHaveLength(0);
    const ok = await call('POST', base, { name: 'X' });
    expect((await call('PATCH', `${base}/${ok.json().client.id}`, { webhookUrl: 'http://x.example' })).statusCode).toBe(400);
  });

  it('a webhook URL on another port than 443 is refused 400 (the safe fetch would never reach it); :443 is the default', async () => {
    const { ws, admin, as } = await setup();
    const call = await as(admin.email);
    const base = `/api/w/${ws}/service-clients`;
    for (const url of ['https://trion.example:8443/hook', 'https://trion.example:80/hook', 'https://trion.example:1/hook']) {
      const res = await call('POST', base, { name: 'X', webhookUrl: url });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().code, url).toBe('webhook-url');
    }
    const ok = await call('POST', base, { name: 'X', webhookUrl: 'https://trion.example:443/hook' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().client.webhookUrl).toBe('https://trion.example/hook');
    expect((await call('PATCH', `${base}/${ok.json().client.id}`, { webhookUrl: 'https://trion.example:8443/hook' })).statusCode).toBe(400);
  });
});
