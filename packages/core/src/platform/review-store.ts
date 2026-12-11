import { randomUUID } from 'node:crypto';
import type {
  PlatformActor, ReviewFile, ReviewLinkStatus, ReviewLinkView, ReviewNoteView, ReviewReplyView, ReviewRoundView,
} from '@motion-studio/shared';
import { t } from '../i18n.ts';
import { randomToken, seal, sha256, unseal } from './crypto.ts';
import type { PlatformDb } from './db.ts';
import { PlatformError } from './guards.ts';

export const REVIEW_MAX_NOTES = 300;
export const REVIEW_MAX_FILES = 20;
const MAX_TEXT = 5000;
/** The longest name a note, a decision or a reply carries (the client's, a team member's, the agent's label). */
export const REVIEW_MAX_NAME = 80;
const MAX_NAME = REVIEW_MAX_NAME;
const MAX_CHANGELOG = 20_000;

/** A review link as the platform stores it (the token only as hash and sealed copy). */
export interface LinkRow {
  id: string; workspace_id: string; project: string; scope: string; token_hash: string; token_sealed: string;
  generation: number; status: ReviewLinkStatus; locale: 'it' | 'en'; created_by: string; created_at: number;
}
interface RoundRow {
  id: string; link_id: string; number: number; creative: string; version: number; files_json: string; changelog: string;
  status: 'open' | 'sent' | 'imported'; decision: 'approved' | 'changes' | null; message: string | null;
  sent_by: string | null; sent_at: number | null; imported_at: number | null; published_by: string; published_at: number;
}
interface NoteRow {
  id: string; round_id: string; file: string; t: number | null; x: number | null; y: number | null; text: string;
  author: string; client_hash: string; status: 'open' | 'resolved' | 'answered'; created_at: number; updated_at: number;
}
interface ReplyRow {
  id: string; note_id: string; status: 'resolved' | 'answered'; text: string; author_label: string; created_at: number;
}

const bad = () => new PlatformError(400, 'invalid-request', t().platform.invalidRequest);
const inRange = (s: string, min: number, max: number) => s.length >= min && s.length <= max;
const unit = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;

export interface NoteInput { file: string; t: number | null; x: number | null; y: number | null; text: string; author: string; clientKey: string }

/** Client review links (spec §2.13, §8): links, rounds (one per publication), the client's notes and the team's replies. */
export class ReviewStore {
  constructor(private readonly store: PlatformDb, private readonly secretKey: Buffer, private readonly now: () => number = Date.now) {}

  private get db() { return this.store.db; }

  // ---- links ----

  create(ws: string, project: string, scope: string, locale: 'it' | 'en', by: PlatformActor): { link: ReviewLinkView; token: string } {
    if (this.linkOf(ws, project, scope)) throw new PlatformError(409, 'review-link-exists', t().platform.reviewLinkExists);
    const token = randomToken();
    const id = randomUUID();
    this.db.prepare(
      `INSERT INTO review_links (id, workspace_id, project, scope, token_hash, token_sealed, generation, status, locale, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'open', ?, ?, ?)`,
    ).run(id, ws, project, scope, sha256(token), seal(this.secretKey, token), locale, by.userId, this.now());
    return { link: this.view(this.linkById(id)!, `/r/${token}`), token };
  }

  /** The link of a creative group (no URL), or null. */
  linkOf(ws: string, project: string, scope: string): LinkRow | null {
    return (this.db.prepare('SELECT * FROM review_links WHERE workspace_id = ? AND project = ? AND scope = ?').get(ws, project, scope) as LinkRow | undefined) ?? null;
  }

  ofScope(ws: string, project: string, scope: string, origin: string): ReviewLinkView | null {
    const row = this.linkOf(ws, project, scope);
    return row ? this.view(row, `${origin}/r/${unseal(this.secretKey, row.token_sealed)}`) : null;
  }

  setStatus(linkId: string, status: ReviewLinkStatus): void {
    this.mustLink(linkId);
    this.db.prepare('UPDATE review_links SET status = ? WHERE id = ?').run(status, linkId);
  }

  /** A new token for the link; the old one stops working at once. */
  regenerate(linkId: string): string {
    this.mustLink(linkId);
    const token = randomToken();
    this.db.prepare('UPDATE review_links SET token_hash = ?, token_sealed = ?, generation = generation + 1 WHERE id = ?')
      .run(sha256(token), seal(this.secretKey, token), linkId);
    return token;
  }

  /** The link a token opens, or null for an unknown token or a disabled link. */
  resolve(token: string): { link: LinkRow; ws: string; project: string; scope: string } | null {
    const link = this.db.prepare('SELECT * FROM review_links WHERE token_hash = ?').get(sha256(token)) as LinkRow | undefined;
    if (!link || link.status === 'disabled') return null;
    return { link, ws: link.workspace_id, project: link.project, scope: link.scope };
  }

  // ---- rounds ----

  /**
   * A published round. `id`: the one the core named the copies' folder with (`outputs/review/<id>/`), a UUID; absent: a new
   * one. The files' keys are unique and well formed (`<format>`, or `<format>.<locale>` for a file with a locale), their
   * names plain and unique.
   */
  addRound(linkId: string, input: { id?: string; creative: string; version: number; files: ReviewFile[]; changelog: string; by: PlatformActor }): ReviewRoundView {
    const link = this.mustLink(linkId);
    if (input.files.length > REVIEW_MAX_FILES || input.changelog.length > MAX_CHANGELOG || !validFiles(input.files)) throw bad();
    if (input.id !== undefined && !UUID_RE.test(input.id)) throw bad();
    const next = ((this.db.prepare('SELECT MAX(number) AS n FROM review_rounds WHERE link_id = ?').get(linkId) as { n: number | null }).n ?? 0) + 1;
    const id = input.id ?? randomUUID();
    this.db.prepare(
      `INSERT INTO review_rounds (id, workspace_id, link_id, number, creative, version, files_json, changelog, status, published_by, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(id, link.workspace_id, linkId, next, input.creative, input.version, JSON.stringify(input.files), input.changelog, input.by.userId, this.now());
    return this.roundView(this.roundRow(id)!);
  }

  /** The newest round, or null. */
  currentRound(linkId: string): ReviewRoundView | null {
    const row = this.db.prepare('SELECT * FROM review_rounds WHERE link_id = ? ORDER BY number DESC LIMIT 1').get(linkId) as RoundRow | undefined;
    return row ? this.roundView(row) : null;
  }

  /** The round just before the newest, or null. */
  previousRound(linkId: string): ReviewRoundView | null {
    const row = this.db.prepare('SELECT * FROM review_rounds WHERE link_id = ? ORDER BY number DESC LIMIT 1 OFFSET 1').get(linkId) as RoundRow | undefined;
    return row ? this.roundView(row) : null;
  }

  // ---- the client's writes ----

  addNote(roundId: string, input: NoteInput): ReviewNoteView {
    const round = this.writableRound(roundId);
    const files = JSON.parse(round.files_json) as ReviewFile[];
    if (!files.some((f) => f.key === input.file)) throw bad();
    if (!this.validPoint(input) || !inRange(input.text, 1, MAX_TEXT) || !inRange(input.author, 1, MAX_NAME) || !input.clientKey) throw bad();
    const count = (this.db.prepare('SELECT COUNT(*) AS n FROM review_notes WHERE round_id = ?').get(roundId) as { n: number }).n;
    if (count >= REVIEW_MAX_NOTES) throw new PlatformError(409, 'review-too-many-notes', t().platform.reviewTooManyNotes);
    const id = randomUUID();
    const at = this.now();
    this.db.prepare(
      `INSERT INTO review_notes (id, workspace_id, round_id, file, t, x, y, text, author, client_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(id, this.workspaceOfRound(roundId), roundId, input.file, input.t, input.x, input.y, input.text, input.author, sha256(input.clientKey), at, at);
    return this.noteViews([this.noteRow(id)!])[0]!;
  }

  changeNote(noteId: string, clientKey: string, text: string): ReviewNoteView {
    const note = this.ownNote(noteId, clientKey);
    if (!inRange(text, 1, MAX_TEXT)) throw bad();
    this.db.prepare('UPDATE review_notes SET text = ?, updated_at = ? WHERE id = ?').run(text, this.now(), noteId);
    return this.noteViews([this.noteRow(note.id)!])[0]!;
  }

  removeNote(noteId: string, clientKey: string): void {
    this.ownNote(noteId, clientKey);
    this.db.prepare('DELETE FROM review_notes WHERE id = ?').run(noteId);
  }

  /** The client approves or asks for changes: the round closes to client writes. */
  send(roundId: string, input: { decision: 'approved' | 'changes'; message: string; author: string }): void {
    this.writableRound(roundId);
    if (!['approved', 'changes'].includes(input.decision) || input.message.length > MAX_TEXT || !inRange(input.author, 1, MAX_NAME)) throw bad();
    this.db.prepare(`UPDATE review_rounds SET status = 'sent', decision = ?, message = ?, sent_by = ?, sent_at = ? WHERE id = ?`)
      .run(input.decision, input.message, input.author, this.now(), roundId);
  }

  /** True the first time this client opens the round. */
  markViewed(roundId: string, clientKey: string): boolean {
    const r = this.db.prepare('INSERT OR IGNORE INTO review_views (workspace_id, round_id, client_hash, first_at) VALUES (?, ?, ?, ?)')
      .run(this.workspaceOfRound(roundId), roundId, sha256(clientKey), this.now());
    return Number(r.changes) > 0;
  }

  // ---- the team's and the agent's answers ----

  reply(noteId: string, input: { status: 'resolved' | 'answered'; text: string; authorType: 'user' | 'agent'; authorLabel: string }): ReviewNoteView {
    const note = this.noteRow(noteId);
    if (!note) throw notFound();
    if (!['resolved', 'answered'].includes(input.status) || !inRange(input.text, 1, MAX_TEXT) || !inRange(input.authorLabel, 1, MAX_NAME)) throw bad();
    const at = this.now();
    this.db.prepare('INSERT INTO review_replies (id, workspace_id, note_id, status, text, author_type, author_label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), this.workspaceOfRound(note.round_id), noteId, input.status, input.text, input.authorType, input.authorLabel, at);
    this.db.prepare('UPDATE review_notes SET status = ?, updated_at = ? WHERE id = ?').run(input.status, at, noteId);
    this.db.prepare(`UPDATE review_rounds SET status = 'imported', imported_at = ? WHERE id = ? AND status = 'sent'`).run(at, note.round_id);
    return this.noteViews([this.noteRow(noteId)!])[0]!;
  }

  /** Several replies at once: all of them or none (one invalid reply writes nothing). */
  replyAll(items: Array<{ noteId: string; input: Parameters<ReviewStore['reply']>[1] }>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of items) this.reply(r.noteId, r.input);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- lookups for the routes (Task 3: every id is checked against the link it is reached through) ----

  /** Task 4: a team member's display name (the agent's replies are signed with it), or null. */
  userName(userId: string): string | null {
    const row = this.db.prepare('SELECT name FROM users WHERE id = ?').get(userId) as { name: string } | undefined;
    return row?.name.trim() || null;
  }

  /** A round of the link, or null (no such round, or another link's). */
  roundOfLink(linkId: string, roundId: string): ReviewRoundView | null {
    const row = this.roundRow(roundId);
    return row && row.link_id === linkId ? this.roundView(row) : null;
  }

  /** Where a note is: its link, its round (id and number) and the name its author typed; null for an unknown note. */
  noteInfo(noteId: string): { linkId: string; roundId: string; round: number; author: string } | null {
    const r = this.db.prepare(
      'SELECT r.link_id AS linkId, n.round_id AS roundId, r.number AS round, n.author AS author FROM review_notes n JOIN review_rounds r ON r.id = n.round_id WHERE n.id = ?',
    ).get(noteId) as { linkId: string; roundId: string; round: number; author: string } | undefined;
    return r ? { linkId: r.linkId, roundId: r.roundId, round: r.round, author: r.author } : null;
  }

  /** The ids of the round's notes written with this client key. */
  notesOf(roundId: string, clientKey: string): Set<string> {
    const rows = this.db.prepare('SELECT id FROM review_notes WHERE round_id = ? AND client_hash = ?').all(roundId, sha256(clientKey)) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  // ---- internals ----

  private mustLink(id: string): LinkRow {
    const row = this.linkById(id);
    if (!row) throw notFound();
    return row;
  }
  /** The link with this id, whatever its status, or null. */
  linkById(id: string): LinkRow | null {
    return (this.db.prepare('SELECT * FROM review_links WHERE id = ?').get(id) as LinkRow | undefined) ?? null;
  }
  private roundRow(id: string): RoundRow | null {
    return (this.db.prepare('SELECT * FROM review_rounds WHERE id = ?').get(id) as RoundRow | undefined) ?? null;
  }
  private noteRow(id: string): NoteRow | null {
    return (this.db.prepare('SELECT * FROM review_notes WHERE id = ?').get(id) as NoteRow | undefined) ?? null;
  }
  private workspaceOfRound(roundId: string): string {
    const r = this.db.prepare('SELECT workspace_id AS w FROM review_rounds WHERE id = ?').get(roundId) as { w: string } | undefined;
    if (!r) throw notFound();
    return r.w;
  }

  private validPoint(n: { t: number | null; x: number | null; y: number | null }): boolean {
    if ((n.x === null) !== (n.y === null)) return false;
    if (n.x !== null && n.y !== null && !(unit(n.x) && unit(n.y))) return false;
    return n.t === null || (Number.isFinite(n.t) && n.t >= 0);
  }

  /** The round takes client writes: its link is open, it is the newest and it is still `open`. */
  private writableRound(roundId: string): RoundRow {
    const round = this.roundRow(roundId);
    if (!round) throw notFound();
    const link = this.mustLink(round.link_id);
    if (link.status === 'disabled') throw notFound();
    if (link.status === 'read-only') throw new PlatformError(409, 'review-read-only', t().platform.reviewReadOnly);
    const newest = (this.db.prepare('SELECT MAX(number) AS n FROM review_rounds WHERE link_id = ?').get(link.id) as { n: number }).n;
    if (round.number !== newest || round.status !== 'open') throw new PlatformError(409, 'review-round-closed', t().platform.reviewRoundClosed);
    return round;
  }

  private ownNote(noteId: string, clientKey: string): NoteRow {
    const note = this.noteRow(noteId);
    if (!note) throw notFound();
    this.writableRound(note.round_id);
    if (note.client_hash !== sha256(clientKey)) throw new PlatformError(403, 'review-not-yours', t().platform.reviewNotYours);
    return note;
  }

  private noteViews(rows: NoteRow[]): ReviewNoteView[] {
    return rows.map((n) => {
      const replies = (this.db.prepare('SELECT * FROM review_replies WHERE note_id = ? ORDER BY created_at, rowid').all(n.id) as unknown as ReplyRow[])
        .map((r): ReviewReplyView => ({ id: r.id, status: r.status, text: r.text, author: r.author_label, at: r.created_at }));
      return { id: n.id, file: n.file, t: n.t, x: n.x, y: n.y, text: n.text, author: n.author, status: n.status, at: n.created_at, replies };
    });
  }

  private roundView(r: RoundRow): ReviewRoundView {
    const notes = this.db.prepare('SELECT * FROM review_notes WHERE round_id = ? ORDER BY created_at, rowid').all(r.id) as unknown as NoteRow[];
    const viewed = this.db.prepare('SELECT MIN(first_at) AS v FROM review_views WHERE round_id = ?').get(r.id) as { v: number | null };
    return {
      id: r.id, number: r.number, creative: r.creative, version: r.version, files: JSON.parse(r.files_json) as ReviewFile[],
      changelog: r.changelog, status: r.status, decision: r.decision, message: r.message, sentBy: r.sent_by, sentAt: r.sent_at,
      publishedAt: r.published_at, viewedAt: viewed.v, notes: this.noteViews(notes),
    };
  }

  private view(link: LinkRow, url: string): ReviewLinkView {
    const rounds = (this.db.prepare('SELECT * FROM review_rounds WHERE link_id = ? ORDER BY number DESC').all(link.id) as unknown as RoundRow[]).map((r) => this.roundView(r));
    return { id: link.id, url, status: link.status, locale: link.locale, createdAt: link.created_at, rounds };
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FORMAT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/;
const plainFile = (f: string) => f.length > 0 && f.length <= 255 && f !== '.' && f !== '..' && !f.startsWith('.') && !/[/\\\0]/.test(f);

/** Review T1-M2: each key is `<format>` or `<format>.<locale>` (its own format and locale), keys and names unique. */
function validFiles(files: ReviewFile[]): boolean {
  const keys = new Set<string>();
  const names = new Set<string>();
  for (const f of files) {
    if (!FORMAT_RE.test(f.format) || (f.locale !== null && !LOCALE_RE.test(f.locale)) || !plainFile(f.name)) return false;
    if (f.key !== f.format && (f.locale === null || f.key !== `${f.format}.${f.locale}`)) return false;
    if (keys.has(f.key) || names.has(f.name)) return false;
    keys.add(f.key);
    names.add(f.name);
  }
  return true;
}

function notFound(): PlatformError {
  return new PlatformError(404, 'review-not-found', t().platform.reviewNotFound);
}
