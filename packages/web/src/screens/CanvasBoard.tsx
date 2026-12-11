// A board of the creative canvas (prototype CanvasView boards + PinComposer): the format in proportion with the
// selected version's output, the generation sheen (T10), the reveal of a new picture (T11), the comment markers and the
// comment bubble, "Open editor" and "Comment" on hover/focus. Safe zones live in the format view only (decision 973).
//
// Zoom: only the frame (media, safe zones) is zoomed. The label above it, "Open editor", the comment markers and the
// bubble are screen-sized at any zoom (as in Figma): they sit in the frame's box, sized in screen pixels, at the
// world point × zoom, so nothing scales them and the bubble's text field stays crisp.
import { summarizeProblems } from './svgRefusals.ts';
import { ProblemList } from '../components/ProblemList.tsx';
import { channelName, outputWarningText, type FormatPreset, type OutputWarning, type Pin } from '@motion-studio/shared';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode, type SyntheticEvent } from 'react';
import { CompositionPlayer } from '../components/CompositionPlayer.tsx';
import { posterOf, usePreviewSession, useStoryboard } from '../components/compositionPreview.ts';
import { formatNumber, useLocale, useT } from '../i18n.tsx';
import { useReadOnly } from '../platform/role.tsx';
import { instanceName } from '../instances.ts';
import { anim, D, E, isSubmitChord } from '../motion/index.ts';
import { Button, ChannelMark, Icon, Pill, Popover, Textarea, channelOf, cx } from '../ui/index.ts';
import { boardFrame, LABEL_MIN, labelMin, outputMedia, outputUrl, pointIn, ratioText, toScreen, type BoardModel } from './canvasModel.ts';
import { isVideoFile } from '../media.ts';
import type { BoardRender } from './renderModel.ts';

/** Decision 973: no tool bar any more; "comment" is entered from a board's own Comment button (or the Comments tab). */
export type Tool = 'select' | 'comment';

/** A comment being written: a new one (`index` null) or a pending one reopened for editing. */
export interface Draft { format: string; x: number; y: number; text: string; index: number | null }

export interface BoardProps {
  slug: string;
  creative: string;
  board: BoardModel;
  /** The version whose file is shown (null before the first one): the ★ of the format, or the one being viewed. */
  n: number | null;
  /** When `n` is null although the creative has versions: the latest one, which has no file for this format. */
  missing?: number | null;
  tool: Tool;
  /** The canvas zoom: the frame scales, the label, markers and bubble keep their size. */
  zoom: number;
  selected: boolean;
  /** A running job renders this format (its targets and their followers, or every board for an untargeted job). */
  rendering: boolean;
  /** Comments can be placed on this board (its file is the one comments are cropped from). */
  commentable?: boolean;
  /** The version badge (line 1), e.g. "★ v5 ▾", or a follower's "Linked to Reel" chip. */
  badge?: ReactNode;
  /** A note on line 2, e.g. "follows Reel ★ v5". */
  note?: ReactNode;
  /** Pending comments of the creative with their global numbers (chips use the same numbers). */
  pins: Array<{ pin: Pin; number: number }>;
  draft: Draft | null;
  /** Number of the next new comment. */
  nextNumber: number;
  onSelect(): void;
  onOpen(frame: HTMLElement): void;
  onPlace(x: number, y: number): void;
  onEditPin(number: number): void;
  onDraftText(text: string): void;
  onDraftCommit(): void;
  onDraftCancel(): void;
  onDraftDelete(): void;
  /** Phase 15: the variant's letter before the name (the per-format grouping puts several variants of a format side by side). */
  tag?: string;
  /** Report 52: a line above the name (the "Scelte" view: the variant's letter and short name); canvasModel counts it (`BoardLayout.head`). */
  from?: ReactNode;
  /** Phase 15: the board belongs to a variant group (its label line has room for the group ★). */
  grouped?: boolean;
  /** Phase 15: this board's `data-board` when its format id alone is not unique on the canvas (several variants). */
  boardKey?: string;
  /**
   * A v2 version on the board (Task 8): the composition shown (`format` is the source format, a follower's primary's, and
   * `hash` its composition hash), its render state and the Render action of "Render failed · Retry". Null: legacy media.
   */
  composition?: { n: number; format: string; hash: string; render: BoardRender; onRender(): void } | null;
  /**
   * Decision 973: the board is a thumbnail in a variant's card: one click opens it, its header wraps instead of clipping, only a
   * render state worth acting on shows (queued, rendering, failed, a problem), and hover plays the rendered file (muted) when
   * there is one, else the live preview (muted).
   */
  card?: boolean;
  /** The board's own "Comment" (decision 973): starts placing a comment on this board. Absent: no button. */
  onComment?(): void;
  /**
   * Report 41: the running turn's version of this format passed the agent's check: `composition` is that unrecorded version's
   * (its storyboard poster, the live preview on hover), labelled "In lavorazione" instead of "Rendering…".
   */
  inProgress?: boolean;
}

const NARROW_BOARD = 170;
/** A card's format header: as wide as its column (variantModel.CELL_MIN), the name above "v2 ★ Scegli". */
const CARD_LABEL_MIN = 96;
/** Hover intent: the live preview starts after the pointer rests this long on the frame. */
export const HOVER_INTENT_MS = 450;

/** The name of a board: the instance's label, else the preset's name with `#k` for a second instance (Phase 12). */
export function boardName(board: BoardModel, locale: ReturnType<typeof useLocale>): string {
  return instanceName(board.preset, board.id, locale, board.labels);
}

/** A narrow label's name: a store screenshot's number ("3" of "3 · caption"), else the name (it ellipsizes). */
export function shortBoardName(board: BoardModel, locale: ReturnType<typeof useLocale>): string {
  const m = /^(\d+) · /.exec(board.labels?.[board.id] ?? '');
  return m ? m[1]! : boardName(board, locale);
}

export function boardLabel(board: BoardModel, locale: ReturnType<typeof useLocale>): string {
  return board.preset ? `${channelName(board.preset.channel, locale)} · ${boardName(board, locale)}` : board.id;
}

export function CanvasBoard(p: BoardProps) {
  const t = useT();
  const c = t.web.canvas;
  const locale = useLocale();
  const { n } = p;
  // Report 41: an in-progress board shows the turn's composition only, never the file of the version it replaces.
  const board = p.inProgress ? { ...p.board, out: null } : p.board;
  const frame = useRef<HTMLDivElement>(null);
  const label = boardLabel(board, locale);
  const size = boardFrame(board);
  const zoom = p.zoom;
  // Narrower than "Open editor" on screen: the button shows its icon alone.
  const narrow = size.width * zoom < NARROW_BOARD;
  const drafting = p.draft !== null && p.draft.format === board.id;
  // A 0–1 point of the frame on screen, from the frame box's top-left corner.
  const at = (x: number, y: number) => {
    const pt = toScreen({ x: x * size.width, y: y * size.height }, zoom);
    return { left: `${pt.x}px`, top: `${pt.y}px` };
  };
  const comp = p.composition ?? null;
  // A v2 board's picture is its storyboard poster (a still made by the core; the live player loads only on demand).
  const { storyboard } = useStoryboard({ slug: p.slug, creative: p.creative, n: comp?.n ?? null, format: comp?.format ?? board.id, hash: comp?.hash ?? null, enabled: comp !== null });
  const poster = posterOf(storyboard);
  const media = poster ? { src: poster.url, video: false } : board.out && n !== null ? outputMedia(p.slug, p.creative, n, board.out) : null;
  const hasPicture = board.out !== null || comp !== null;
  // The live preview: on hover intent, or pinned by the play button; never before (carry 4) and never with another tool.
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const intent = useRef(0);
  useEffect(() => () => window.clearTimeout(intent.current), []);
  useEffect(() => { if (p.tool !== 'select') { setPinned(false); setHovered(false); } }, [p.tool]);
  // A still format (identity logo, favicon, app icon, any image preset) has nothing to play: it keeps its picture and has no play control.
  const still = board.preset?.kind === 'image';
  // A card plays its rendered file on hover when it has one (cheap: no preview session), muted and looping.
  const fileVideo = p.card && !still && board.out && n !== null && isVideoFile(board.out.file) ? outputUrl(p.slug, p.creative, n, board.out.file) : null;
  const fileOn = fileVideo !== null && p.tool === 'select' && hovered;
  const liveOn = comp !== null && fileVideo === null && !still && p.tool === 'select' && (hovered || pinned);
  const preview = usePreviewSession({ slug: p.slug, creative: p.creative, n: comp?.n ?? null, format: comp?.format ?? board.id, enabled: liveOn });
  const hoverIn = () => { if ((comp || fileVideo) && p.tool === 'select') { window.clearTimeout(intent.current); intent.current = window.setTimeout(() => setHovered(true), HOVER_INTENT_MS); } };
  const hoverOut = () => { window.clearTimeout(intent.current); setHovered(false); };
  const video = board.preset?.kind === 'video';
  const duration = board.out?.durationSec ?? null;
  const largeFile = board.out?.warnings?.filter((w) => w.key === 'outputs.largeFile') ?? [];

  // T11: every new picture arrives from blurred to sharp.
  const reveal = (e: SyntheticEvent<HTMLElement>) => {
    void anim(e.currentTarget, [{ opacity: 0, filter: 'blur(8px)' }, { opacity: 1, filter: 'blur(0)' }], D.l, E.out);
  };
  const place = (e: MouseEvent<HTMLButtonElement>) => {
    const pt = pointIn(e.currentTarget.getBoundingClientRect(), e);
    p.onPlace(pt.x, pt.y);
  };

  // A card's header is as wide as its thumbnail (it wraps); the canvas keeps its label floor.
  const headWidth = p.card ? Math.max(Math.round(size.width * zoom), CARD_LABEL_MIN)
    : Math.max(Math.round(size.width * zoom), labelMin(zoom, p.boardKey !== undefined || p.tag !== undefined || p.grouped));
  // Review B of report 40: a label narrower than usual (a canvas below 50%) says a screenshot's number alone; the full name is the tooltip.
  const narrowHead = !p.card && headWidth < LABEL_MIN;
  const cardState = comp && (comp.render.kind == 'queued' || comp.render.kind === 'rendering' || comp.render.kind === 'failed' || comp.render.kind === 'problem');
  const sub = !p.card || p.rendering || p.inProgress || p.note || cardState || (board.out && !board.out.verified) || largeFile.length > 0;
  return (
    <div className={cx('ms-cv-board', p.card && 'ms-cv-card-board', p.selected && 'ms-on', drafting && 'ms-drafting')} data-board={p.boardKey ?? board.id}>
      <div className={cx('ms-cv-board-head', narrowHead && 'ms-narrow-head')} style={p.card ? { width: headWidth } : { maxWidth: headWidth }}>
        {p.from ? <div className="ms-cv-board-line ms-cv-board-from">{p.from}</div> : null}
        <div className="ms-cv-board-line">
          {/* The format's name only, whole first; the channel is its mark (the full label is the tooltip and the accessible name). */}
          {board.preset ? <ChannelMark channel={channelOf(board.preset.channel)} /> : null}
          {p.tag ? <span className="ms-cv-board-tag" aria-hidden="true">{p.tag}</span> : null}
          <b className="ms-cv-board-name" title={label}>{board.preset ? (narrowHead ? shortBoardName(board, locale) : boardName(board, locale)) : label}</b>
          {/* The version badge, or a follower's link chip. */}
          <span className="ms-cv-board-slot">{p.badge}</span>
        </div>
        {sub ? (
          <div className="ms-cv-board-line ms-cv-board-sub">
            {board.preset && !p.card ? <span className="ms-cv-board-meta">{ratioText(board.preset)}{duration !== null ? ` · ${c.seconds({ n: formatNumber(locale, duration, { maximumFractionDigits: 1 }) })}` : ''}</span> : null}
            {p.inProgress ? <span className="ms-cv-board-state ms-cv-wip">{c.inProgress}</span>
              : p.rendering ? <span className="ms-cv-board-state">{c.renderingState}</span>
              : p.note ? <span className="ms-cv-board-state">{p.note}</span>
                : comp && (!p.card || cardState) ? <RenderState render={comp.render} label={label} onRender={comp.onRender} />
                  : !p.card && board.out && board.out.verified && !largeFile.length ? <span className="ms-cv-board-state">{c.boardReady}</span> : null}
            {!p.rendering && board.out && !board.out.verified ? <Pill tone="warn">{t.web.formatUi.unverified}</Pill> : null}
            {largeFile.map((w, i) => <LargeFileChip key={i} warning={w} />)}
          </div>
        ) : null}
      </div>
      <div className={cx('ms-cv-frame-wrap', narrow && 'ms-narrow')} style={{ width: size.width * zoom, height: size.height * zoom }}
        onPointerEnter={hoverIn} onPointerLeave={hoverOut}>
        <div
          ref={frame}
          className={cx('ms-cv-frame', !hasPicture && 'ms-empty-frame')}
          style={{ width: size.width, height: size.height, zoom }}
          data-frame={board.id}
          onClick={() => { if (p.card && hasPicture && frame.current) p.onOpen(frame.current); else p.onSelect(); }}
          onDoubleClick={() => { if (!p.card && hasPicture && frame.current) p.onOpen(frame.current); }}
        >
          {media && n !== null ? (
            media.video
              ? <video key={media.src} src={media.src} muted playsInline preload="metadata" aria-label={`${label} v${n}`} onLoadedData={reveal} />
              : <img key={media.src} src={media.src} alt={`${label} v${n}`} onLoad={reveal} draggable={false} />
          ) : comp ? null : (
            <span className="ms-cv-frame-note">
              {!board.preset ? t.web.formatUi.unknownPreset({ id: board.id }) : n !== null ? t.web.formatUi.missingIn({ n }) : p.missing ? t.web.formatUi.missingIn({ n: p.missing }) : c.notGenerated}
            </span>
          )}
          {liveOn && preview.state.kind === 'ready' ? (
            <CompositionPlayer session={preview.state.session} title={t.web.render.playerFrame({ label: `${label} v${comp!.n}` })} autoPlay className="ms-cv-live-player"
              onStall={preview.stalled} onShowing={preview.showing} {...(p.card ? { muted: true } : {})} />
          ) : null}
          {fileOn ? <video key={fileVideo} className="ms-cv-live-file" src={fileVideo!} muted autoPlay loop playsInline aria-hidden="true" /> : null}
          {p.rendering ? <span className="ms-shimmer" aria-hidden="true" /> : null}
          {p.tool === 'comment' && hasPicture && p.commentable !== false ? (
            <button type="button" className="ms-cv-hit" aria-label={c.commentOn({ label })} onClick={(e) => { e.stopPropagation(); place(e); }} />
          ) : null}
        </div>
        {/* Over the frame, outside its zoom: screen-sized, shown on hover of the board or on keyboard focus. */}
        {liveOn && (preview.state.kind === 'loading' || preview.state.kind === 'busy') ? (
          <span className="ms-cplayer-state" role="status">{preview.state.kind === 'busy' ? t.web.render.busy : t.web.render.loading}</span>
        ) : null}
        {comp && !still && p.tool === 'select' ? (
          <button type="button" className={cx('ms-cv-live', pinned && 'ms-on')} aria-pressed={pinned}
            aria-label={pinned ? t.web.render.stopPreview({ label }) : t.web.render.playPreview({ label })} title={pinned ? t.web.render.stopPreview({ label }) : t.web.render.playPreview({ label })}
            onClick={(e) => { e.stopPropagation(); setPinned((x) => !x); }} onDoubleClick={(e) => e.stopPropagation()}>
            <Icon name={pinned ? 'pause' : 'play'} size={12} fill={!pinned} />
          </button>
        ) : null}
        {p.onComment && p.tool === 'select' && hasPicture ? (
          <button type="button" className="ms-cv-comment-btn" aria-label={c.commentStart({ label })} title={c.commentStart({ label })}
            onClick={(e) => { e.stopPropagation(); p.onComment!(); }} onDoubleClick={(e) => e.stopPropagation()}>
            <Icon name="comment" size={13} strokeWidth={1.6} />
          </button>
        ) : null}
        {p.tool === 'select' && hasPicture ? (
          <button type="button" className="ms-cv-open" aria-label={c.openEditorOf({ label })}
            onClick={(e) => { e.stopPropagation(); if (frame.current) p.onOpen(frame.current); }}
            onDoubleClick={(e) => e.stopPropagation()}>
            <Icon name={board.preset?.kind === 'image' ? 'image' : 'video'} size={14} strokeWidth={1.6} /><span className="ms-cv-open-text">{c.openEditor}</span>
          </button>
        ) : null}
        {p.pins.map(({ pin, number }) => (
          <button key={number} type="button" className={cx('ms-cv-pin', p.draft?.index === number - 1 && 'ms-on')} style={at(pin.x, pin.y)}
            aria-label={c.pin.edit({ n: number })} title={pin.note} onClick={(e) => { e.stopPropagation(); p.onEditPin(number); }}>
            {number}
          </button>
        ))}
        {p.draft && p.draft.format === board.id ? (
          <PinBubble draft={p.draft} number={p.draft.index === null ? p.nextNumber : p.draft.index + 1} video={video} at={at(p.draft.x, p.draft.y)}
            onText={p.onDraftText} onCommit={p.onDraftCommit} onCancel={p.onDraftCancel} onDelete={p.onDraftDelete} />
        ) : null}
      </div>
    </div>
  );
}

/**
 * A v2 board's render state (spec §5.3): nothing without a render (report 43), "Queued · 2 renders ahead", "Rendering 42%", "Rendered", "Render
 * failed · Retry", and a render with problems (I2): never "Rendered", a warning chip with the reasons and "Render again".
 */
export function RenderState({ render, label, onRender }: { render: BoardRender; label: string; onRender(): void }) {
  const r = useT().web.render;
  // Server phase 4, Task 9: read-only (a viewer, or someone else's lock) says the state without Retry.
  const readOnly = useReadOnly();
  switch (render.kind) {
    case 'queued': return <span className="ms-cv-board-state">{render.ahead ? r.queuedAhead({ count: render.ahead }) : r.queued}</span>;
    case 'rendering': return <span className="ms-cv-board-state">{r.rendering({ pct: render.pct })}</span>;
    case 'rendered': return <span className="ms-cv-board-state">{r.rendered}</span>;
    case 'problem': return <RenderProblemChip problems={render.problems} label={label} onRender={onRender} />;
    case 'failed':
      return (
        <span className="ms-cv-board-state ms-cv-render-failed" title={render.error ?? undefined}>
          {r.failedState}{readOnly ? null : <> · <button type="button" className="ms-cv-retry" aria-label={r.retryRenderOf({ label })} onClick={(e) => { e.stopPropagation(); onRender(); }}>{r.retryRender}</button></>}
        </span>
      );
    // Report 43: a ready board without a render says nothing (renders start from Export or "Render vN").
    default: return null;
  }
}

/**
 * A render whose output checks found problems (final review I2): "⚠ Render problem" in the warn tone, opening a popover with
 * each reason (the core's text, rendered as text) and "Render again".
 */
export function RenderProblemChip({ problems, label, onRender }: { problems: string[]; label: string; onRender(): void }) {
  const t = useT();
  const r = t.web.render;
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const readOnly = useReadOnly();
  return (
    <>
      <button ref={anchor} type="button" className="ms-pill ms-warn ms-cv-large ms-cv-render-problem" aria-haspopup="dialog" aria-expanded={open}
        aria-label={r.problemOpen({ label })} title={summarizeProblems(problems, t).join('\n')} onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>
        <Icon name="warn" size={11} />{r.problemState({ count: problems.length })}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-start" width={320} label={r.problemTitle}>
        <div className="ms-cv-large-pop">
          <b>{r.problemTitle}</b>
          <ProblemList className="ms-cv-problem-list" problems={problems} />
          <p>{r.problemHint}</p>
          {readOnly ? null : <Button variant="outline" aria-label={r.renderAgainOf({ label })} onClick={(e) => { e.stopPropagation(); setOpen(false); onRender(); }}>{r.renderAgain}</Button>}
        </div>
      </Popover>
    </>
  );
}

/**
 * A large-file warning (spec §6): "78 MB · large" in the warn tone with an icon, opening a popover with the whole
 * recommendation. The text comes from `outputWarningText` and is rendered as text, never as markup.
 */
export function LargeFileChip({ warning }: { warning: OutputWarning }) {
  const t = useT();
  const c = t.web.canvas;
  const locale = useLocale();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const mb = Number(warning.params.sizeMB);
  const size = Number.isFinite(mb) ? formatNumber(locale, mb, { maximumFractionDigits: 0 }) : null;
  const text = outputWarningText(warning, locale);
  // The popover's title already says "Large file": its text gives only the figures (the full sentence stays the tooltip).
  const num = (k: string, digits: number) => { const v = Number(warning.params[k]); return Number.isFinite(v) ? formatNumber(locale, v, { maximumFractionDigits: digits }) : null; };
  const [dSize, dMbps, dTarget] = [num('sizeMB', 1), num('mbps', 1), num('targetMbps', 1)];
  const channel = typeof warning.params.channel === 'string' ? warning.params.channel : null;
  const detail = dSize !== null && dMbps !== null && dTarget !== null && channel !== null ? c.largeDetail({ size: dSize, mbps: dMbps, target: dTarget, channel }) : text;
  return (
    <>
      <button ref={anchor} type="button" className="ms-pill ms-warn ms-cv-large" aria-haspopup="dialog" aria-expanded={open}
        aria-label={size !== null ? c.largeOpen({ size }) : c.largeTitle} title={text}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}>
        <Icon name="warn" size={11} />{size !== null ? c.largeChip({ size }) : c.largeTitle}
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-start" width={300} label={c.largeTitle}>
        <div className="ms-cv-large-pop">
          <b>{c.largeTitle}</b>
          <p>{detail}</p>
        </div>
      </Popover>
    </>
  );
}

/** Safe zones (point 37): tinted bands with what covers them, over a frame of `preset`. Nothing without a zone. */
export function SafeZoneBands({ preset }: { preset: FormatPreset }) {
  const c = useT().web.canvas;
  const zone = preset.safeZone;
  if (!zone) return null;
  const band = (s: CSSProperties) => ({ ...s, position: 'absolute' as const });
  const top = `${(zone.top / preset.height) * 100}%`;
  const bottom = `${(zone.bottom / preset.height) * 100}%`;
  return (
    <span className="ms-cv-safe" aria-hidden="true">
      {zone.top > 0 ? <i className="ms-cv-safe-top" style={band({ height: top })}><em>{c.safeTop}</em></i> : null}
      {zone.bottom > 0 ? <i className="ms-cv-safe-bottom" style={band({ height: bottom })}><em>{c.safeBottom}</em></i> : null}
      {zone.left > 0 ? <i className="ms-cv-safe-left" style={band({ width: `${(zone.left / preset.width) * 100}%`, top, bottom })} /> : null}
      {zone.right > 0 ? <i className="ms-cv-safe-right" style={band({ width: `${(zone.right / preset.width) * 100}%`, top, bottom })} /> : null}
    </span>
  );
}

/**
 * The comment bubble (point 40): the text is written next to the spot; Comment adds it to the pending chips. It sits in
 * a positioned box the size of the frame and opens to the left when its scroll area (`.ms-cv-viewport` on the canvas,
 * `.ms-fv-stage` in the format view) has no room on the right. `time` replaces the canvas' "At 0:00" (the format view
 * comments on an exact frame). `at` places it (and the new marker) in screen pixels; by default it goes at the draft's
 * point in percent of that box.
 */
export function PinBubble({ draft, number, video, time, at, onText, onCommit, onCancel, onDelete }: {
  draft: Draft; number: number; video: boolean; time?: string; at?: { left: string; top: string }; onText(t: string): void; onCommit(): void; onCancel(): void; onDelete(): void;
}) {
  const t = useT();
  const c = t.web.canvas.pin;
  const ref = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const [opened] = useState(() => `${draft.format}:${draft.index}`);
  useLayoutEffect(() => {
    void anim(ref.current, [{ opacity: 0, transform: 'scale(.92) translateY(4px)' }, { opacity: 1, transform: 'none' }], D.s, E.spring);
    const el = field.current;
    if (el) { el.focus({ preventScroll: true }); el.setSelectionRange(el.value.length, el.value.length); }
  }, [opened]);
  // The card opens to the right of the marker, or to its left when the canvas has no room there.
  // Measured again when the zoom moves the marker (`at`) or the frame's box changes size while the bubble is open.
  const [left, setLeft] = useState(draft.x > 0.55);
  useLayoutEffect(() => {
    const el = ref.current;
    const measure = () => {
      const box = el?.closest('.ms-cv-viewport, .ms-fv-stage')?.getBoundingClientRect();
      const marker = el?.parentElement?.getBoundingClientRect();
      if (!el || !box || !marker || !box.width) return;
      const spot = marker.left + draft.x * marker.width;
      const room = box.right - spot;
      setLeft(room < el.offsetWidth + 40 && spot - box.left > room);
    };
    measure();
    const parent = el?.parentElement;
    if (!parent || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [draft.x, draft.format, at?.left, at?.top]);
  const empty = !draft.text.trim();
  const pos = at ?? { left: `${draft.x * 100}%`, top: `${draft.y * 100}%` };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); return; }
    if (isSubmitChord(e.nativeEvent) && !e.repeat) { e.preventDefault(); if (!empty) onCommit(); }
  };
  return (
    <>
      {draft.index === null ? <span className="ms-cv-pin ms-draft" style={pos} aria-hidden="true">{number}</span> : null}
      <div ref={ref} className={cx('ms-cv-bubble', left && 'ms-left')} style={pos}
        role="group" aria-label={c.marker({ n: number })} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <Textarea ref={field} rows={3} maxLength={2000} aria-label={c.field} placeholder={c.placeholder} value={draft.text}
          onChange={(e) => onText(e.target.value)} onKeyDown={onKeyDown} />
        <div className="ms-cv-bubble-foot">
          {time !== undefined ? <span className="ms-cv-bubble-time">{time}</span>
            : video ? <span className="ms-cv-bubble-time" title={c.atStartHint}>{c.atStart}</span> : null}
          <span className="ms-grow" />
          {draft.index !== null ? (
            <Button size="sm" variant="ghost" icon aria-label={c.remove} title={c.remove} onClick={onDelete}><Icon name="trash" size={13} /></Button>
          ) : null}
          <Button size="sm" variant="ghost" onClick={onCancel}>{t.common.cancel}</Button>
          <Button size="sm" variant="ink" disabled={empty} onClick={onCommit}>{draft.index === null ? c.add : c.save}</Button>
        </div>
      </div>
    </>
  );
}
