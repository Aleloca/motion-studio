import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, retentionDays, setRetentionDays } from '../src/platform/audit.ts';
import { openPlatformDb, type PlatformDb } from '../src/platform/db.ts';

const DAY = 86_400_000;
let p: PlatformDb;
let clock: number;
let log: AuditLog;

beforeEach(async () => {
  p = openPlatformDb(await mkdtemp(join(tmpdir(), 'ms-audit-')));
  clock = 1_800_000_000_000;
  log = new AuditLog(p, () => clock);
});
afterEach(() => p.close());

const add = (action: string, extra: Record<string, unknown> = {}) =>
  log.append({ actorType: 'user', actorId: 'u1', actorLabel: 'Ann', action, ...extra });

describe('audit log', () => {
  it('append then query by workspace, actor and time range', () => {
    add('a.one', { workspaceId: 'w1' });
    clock += 1000;
    log.append({ actorType: 'system', actorLabel: 'system', action: 'a.two' });
    clock += 1000;
    add('a.three', { workspaceId: 'w2', details: { k: 1 }, costUsd: 0.5 });
    expect(log.query({ workspaceId: 'w1' }).entries.map((e) => e.action)).toEqual(['a.one']);
    expect(log.query({ workspaceId: null }).entries.map((e) => e.action)).toEqual(['a.two']);
    expect(log.query({ actorId: 'u1' }).entries.map((e) => e.action)).toEqual(['a.three', 'a.one']);
    const t0 = 1_800_000_000_000;
    expect(log.query({ from: t0 + 500, to: t0 + 1500 }).entries.map((e) => e.action)).toEqual(['a.two']);
    expect(log.query({ action: 'a.three' }).entries[0]).toMatchObject({ details: { k: 1 }, costUsd: 0.5 });
  });

  it('cursor paging returns older pages without overlap', () => {
    for (let i = 0; i < 5; i++) add(`a.${i}`);
    const p1 = log.query({ limit: 2 });
    const p2 = log.query({ limit: 2, before: p1.nextBefore! });
    const p3 = log.query({ limit: 2, before: p2.nextBefore! });
    expect([...p1.entries, ...p2.entries, ...p3.entries].map((e) => e.action)).toEqual(['a.4', 'a.3', 'a.2', 'a.1', 'a.0']);
    expect(p3.nextBefore).toBeNull();
  });

  it('CSV quotes commas, quotes and newlines', () => {
    add('a.x', { target: 'say "hi", ok\nbye' });
    const csv = log.toCsv(log.query().entries);
    const [head, ...rest] = csv.split('\r\n');
    expect(head).toBe('at,actor,workspace,action,target,details,ip,client,cost_usd');
    expect(csv).toContain('"say ""hi"", ok\nbye"');
    expect(rest[0]).toMatch(/^2027-/);
  });

  it('CSV neutralises spreadsheet formulas', () => {
    log.append({ actorType: 'user', actorLabel: '=HYPERLINK("x")', action: 'a.x', target: '+1' });
    const row = log.toCsv(log.query().entries).split('\r\n')[1]!;
    expect(row).toContain(',"\'=HYPERLINK(""x"")",');
    expect(row).toContain(",\'+1,");
  });

  it('purge removes only entries older than N days', () => {
    add('old');
    clock += 40 * DAY;
    add('new');
    expect(log.purge(30)).toBe(1);
    expect(log.query().entries.map((e) => e.action)).toEqual(['new']);
  });

  it('the module has no update or delete besides purge', () => {
    const own = Object.getOwnPropertyNames(AuditLog.prototype).filter((n) => n !== 'constructor');
    expect(own).toEqual(['append', 'query', 'toCsv', 'purge']);
  });

  it('retention defaults to 365 and has a floor of 30', () => {
    expect(retentionDays(p)).toBe(365);
    setRetentionDays(p, 10);
    expect(retentionDays(p)).toBe(30);
    setRetentionDays(p, 90);
    expect(retentionDays(p)).toBe(90);
  });
});
