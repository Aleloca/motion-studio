// @vitest-environment node
/** Server phase 5, Task 1: the review store (links, rounds, notes, replies) and schema v8. */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PlatformActor, ReviewFile } from '@motion-studio/shared';
import { sha256 } from '../src/platform/crypto.ts';
import { SCHEMA_VERSION, openPlatformDb, type PlatformDb } from '../src/platform/db.ts';
import { PlatformError } from '../src/platform/guards.ts';
import { ReviewStore } from '../src/platform/review-store.ts';

const WS = '00000000-0000-4000-8000-000000000001';
let dir: string;
let p: PlatformDb;
let clock: number;
let rs: ReviewStore;
const ann: PlatformActor = { userId: 'u-ann', label: 'ann@x.test', role: 'member' };
const file = (key: string): ReviewFile => ({ key, format: key, locale: null, kind: 'video', name: `${key}.mp4`, width: 1080, height: 1920, durationSec: 12, sha256: 'a'.repeat(64) });
const round = (linkId: string, version = 1) => rs.addRound(linkId, { creative: 'promo', version, files: [file('a'), file('b')], changelog: 'v' + version, by: ann });
const note = (roundId: string, extra: Partial<Parameters<ReviewStore['addNote']>[1]> = {}) =>
  rs.addNote(roundId, { file: 'a', t: 1.5, x: 0.2, y: 0.3, text: 'hi', author: 'Cleo', clientKey: 'k1', ...extra });
const fails = (fn: () => unknown, status: number, code: string) => {
  try { fn(); } catch (err) {
    expect(err).toBeInstanceOf(PlatformError);
    expect((err as PlatformError).status).toBe(status);
    expect((err as PlatformError).platformCode).toBe(code);
    return;
  }
  throw new Error('did not throw');
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ms-review-'));
  p = openPlatformDb(dir);
  clock = Date.UTC(2026, 11, 11, 12, 0, 0);
  p.db.prepare('INSERT INTO workspaces (id, name, created_at, created_by) VALUES (?, ?, ?, ?)').run(WS, 'W', clock, 'u-ann');
  rs = new ReviewStore(p, randomBytes(32), () => clock);
});
afterEach(() => { try { p.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }); });

describe('ReviewStore links', () => {
  it('create stores the token only hashed and sealed; ofScope rebuilds the url; a second link for the scope is 409', () => {
    const { link, token } = rs.create(WS, 'acme', 'promo', 'it', ann);
    expect(token).toHaveLength(43);
    expect(link).toMatchObject({ status: 'open', locale: 'it', createdAt: clock, rounds: [], url: `/r/${token}` });
    const row = p.db.prepare('SELECT token_hash, token_sealed FROM review_links').get() as { token_hash: string; token_sealed: string };
    expect(row.token_hash).toBe(sha256(token));
    expect(JSON.stringify(row)).not.toContain(token);
    expect(rs.ofScope(WS, 'acme', 'promo', 'https://ms.test')?.url).toBe(`https://ms.test/r/${token}`);
    expect(rs.ofScope(WS, 'acme', 'other', 'https://ms.test')).toBeNull();
    fails(() => rs.create(WS, 'acme', 'promo', 'en', ann), 409, 'review-link-exists');
    expect(rs.linkOf(WS, 'acme', 'promo')?.id).toBe(link.id);
  });

  it('resolve: unknown and disabled are null; read-only resolves', () => {
    const { link, token } = rs.create(WS, 'acme', 'promo', 'it', ann);
    expect(rs.resolve('nope')).toBeNull();
    expect(rs.resolve(token)).toMatchObject({ ws: WS, project: 'acme', scope: 'promo' });
    rs.setStatus(link.id, 'read-only');
    expect(rs.resolve(token)?.link.status).toBe('read-only');
    rs.setStatus(link.id, 'disabled');
    expect(rs.resolve(token)).toBeNull();
    rs.setStatus(link.id, 'open');
    expect(rs.resolve(token)).not.toBeNull();
  });

  it('regenerate: the old token resolves to null, the new one resolves, generation is incremented', () => {
    const { link, token } = rs.create(WS, 'acme', 'promo', 'it', ann);
    const next = rs.regenerate(link.id);
    expect(next).not.toBe(token);
    expect(rs.resolve(token)).toBeNull();
    expect(rs.resolve(next)?.link.generation).toBe(2);
    expect(rs.ofScope(WS, 'acme', 'promo', 'https://x')?.url).toBe(`https://x/r/${next}`);
  });
});

describe('ReviewStore rounds and notes', () => {
  let linkId: string;
  beforeEach(() => { linkId = rs.create(WS, 'acme', 'promo', 'it', ann).link.id; });

  it('rounds are numbered per link; only the newest open round takes notes; an older open round answers review-round-closed', () => {
    const r1 = round(linkId);
    expect(r1.number).toBe(1);
    note(r1.id);
    const r2 = round(linkId, 2);
    expect(r2.number).toBe(2);
    expect(rs.currentRound(linkId)?.id).toBe(r2.id);
    expect(rs.previousRound(linkId)?.id).toBe(r1.id);
    expect(rs.previousRound(linkId)?.notes).toHaveLength(1);
    fails(() => note(r1.id), 409, 'review-round-closed');
    expect(note(r2.id).status).toBe('open');
    expect(rs.ofScope(WS, 'acme', 'promo', '')!.rounds.map((r) => r.number)).toEqual([2, 1]);
    const other = rs.create(WS, 'acme', 'other', 'en', ann).link.id;
    expect(round(other).number).toBe(1);
    expect(rs.previousRound(other)).toBeNull();
  });

  it('a note with only x, x outside 0..1, or an unknown file is refused', () => {
    const r = round(linkId);
    fails(() => note(r.id, { y: null }), 400, 'invalid-request');
    fails(() => note(r.id, { x: 1.2 }), 400, 'invalid-request');
    fails(() => note(r.id, { t: -1 }), 400, 'invalid-request');
    fails(() => note(r.id, { file: 'zzz' }), 400, 'invalid-request');
    fails(() => note(r.id, { text: '' }), 400, 'invalid-request');
    fails(() => note(r.id, { author: 'x'.repeat(81) }), 400, 'invalid-request');
    expect(note(r.id, { t: null, x: null, y: null }).x).toBeNull();
    expect(note(r.id, { x: 0, y: 1 }).y).toBe(1);
  });

  it('changeNote/removeNote by another client key is review-not-yours', () => {
    const r = round(linkId);
    const n = note(r.id);
    fails(() => rs.changeNote(n.id, 'k2', 'x'), 403, 'review-not-yours');
    fails(() => rs.removeNote(n.id, 'k2'), 403, 'review-not-yours');
    expect(rs.changeNote(n.id, 'k1', 'new').text).toBe('new');
    rs.removeNote(n.id, 'k1');
    expect(rs.currentRound(linkId)?.notes).toEqual([]);
    expect(JSON.stringify(p.db.prepare('SELECT * FROM review_notes').all())).not.toContain('k1');
  });

  it('read-only link refuses writes; disabled link is not found', () => {
    const r = round(linkId);
    rs.setStatus(linkId, 'read-only');
    fails(() => note(r.id), 409, 'review-read-only');
    rs.setStatus(linkId, 'disabled');
    fails(() => note(r.id), 404, 'review-not-found');
  });

  it('send closes the round to client writes; reply sets the note status and moves a sent round to imported', () => {
    const r = round(linkId);
    const n = note(r.id);
    rs.send(r.id, { decision: 'changes', message: 'fix', author: 'Cleo' });
    fails(() => note(r.id), 409, 'review-round-closed');
    fails(() => rs.changeNote(n.id, 'k1', 'y'), 409, 'review-round-closed');
    let cur = rs.currentRound(linkId)!;
    expect(cur).toMatchObject({ status: 'sent', decision: 'changes', message: 'fix', sentBy: 'Cleo', sentAt: clock });
    clock += 1000;
    const done = rs.reply(n.id, { status: 'answered', text: 'done', authorType: 'agent', authorLabel: 'Agent' });
    expect(done.status).toBe('answered');
    expect(done.replies).toEqual([{ id: expect.any(String), status: 'answered', text: 'done', author: 'Agent', at: clock }]);
    cur = rs.currentRound(linkId)!;
    expect(cur.status).toBe('imported');
    fails(() => rs.reply('nope', { status: 'resolved', text: 'x', authorType: 'user', authorLabel: 'A' }), 404, 'review-not-found');
  });

  it('a reply on an open round leaves it open', () => {
    const r = round(linkId);
    const n = note(r.id);
    rs.reply(n.id, { status: 'resolved', text: 'ok', authorType: 'user', authorLabel: 'Ann' });
    expect(rs.currentRound(linkId)?.status).toBe('open');
  });

  it('the 301st note is review-too-many-notes', () => {
    const r = round(linkId);
    for (let i = 0; i < 300; i++) note(r.id);
    fails(() => note(r.id), 409, 'review-too-many-notes');
  });

  it('markViewed is true only the first time per client; viewedAt is the earliest', () => {
    const r = round(linkId);
    expect(rs.currentRound(linkId)?.viewedAt).toBeNull();
    expect(rs.markViewed(r.id, 'k1')).toBe(true);
    const first = clock;
    clock += 5000;
    expect(rs.markViewed(r.id, 'k1')).toBe(false);
    expect(rs.markViewed(r.id, 'k2')).toBe(true);
    expect(rs.currentRound(linkId)?.viewedAt).toBe(first);
  });

  it('deleting the workspace removes everything', () => {
    const r = round(linkId);
    note(r.id);
    rs.markViewed(r.id, 'k1');
    p.db.prepare('DELETE FROM workspaces WHERE id = ?').run(WS);
    for (const tbl of ['review_links', 'review_rounds', 'review_notes', 'review_replies', 'review_views']) {
      expect((p.db.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get() as { n: number }).n).toBe(0);
    }
  });
});

describe('schema v8', () => {
  it('migration 8 (and the later ones) applies on a v7 database', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    // The later migrations (9 to 12) are undone too, so the database is a real v7 one.
    p.db.exec('DROP TABLE upload_links; DROP TABLE mcp_tokens; DROP TABLE mcp_connections; DROP TABLE mcp_codes; DROP TABLE oauth_clients; DROP TABLE project_trash; ALTER TABLE creative_locks DROP COLUMN via; DROP TABLE api_tokens; DROP TABLE review_views; DROP TABLE review_replies; DROP TABLE review_notes; DROP TABLE review_rounds; DROP TABLE review_links; DELETE FROM schema_version WHERE version >= 8');
    p.close();
    const raw = new DatabaseSync(join(dir, 'platform.sqlite'));
    expect((raw.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(7);
    raw.close();
    p = openPlatformDb(dir);
    expect((p.db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(SCHEMA_VERSION);
    const names = (p.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const n of ['api_tokens', 'review_links', 'review_rounds', 'review_notes', 'review_replies', 'review_views']) expect(names).toContain(n);
    expect((p.db.prepare('PRAGMA table_info(creative_locks)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('via');
    expect(names).not.toContain('oauth_codes'); // v15: the retired plugin's codes
  });
});
