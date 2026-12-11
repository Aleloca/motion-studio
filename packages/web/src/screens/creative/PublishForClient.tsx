// Server phase 5 (spec §2.13): "Pubblica per il cliente". The version (the ★ one, else the newest), the formats that version
// has, the brief's languages, and what changed (required from the second round: the client reads it on their page). It
// starts the `review-publish` job; its progress shows on the tab's button like a render. 409 `review-no-link`: the link
// is gone meanwhile, and the tab goes back to "Crea il link per il cliente".
import type { CreativeDetail } from '@motion-studio/shared';
import { useMemo, useState } from 'react';
import { api, ApiError } from '../../api.ts';
import { useLocale, useT } from '../../i18n.tsx';
import { Button, Check, Modal, Select, Textarea, toast } from '../../ui/index.ts';
import { message } from '../common.tsx';
import { defaultVersion, REVIEW_MAX_FILES, versionFormats } from './clientReview.ts';
import { creativeLocales, localeName } from './languagesModel.ts';
import '../canvas.css';

export interface PublishForClientProps {
  open: boolean;
  onClose(): void;
  project: string;
  /** The creative on screen (a variant's slug in a group): the round shows its versions. */
  creative: string;
  detail: CreativeDetail;
  starred: number | null;
  /** Rounds already on the link: from 1 on, the changelog is required. */
  rounds: number;
  formatLabel(id: string): string;
  /** 409 `review-no-link`: the group has no link any more. */
  onNoLink(): void;
}

export function PublishForClient({ open, onClose, project, creative, detail, starred, rounds, formatLabel, onNoLink }: PublishForClientProps) {
  const m = useT().web.clientReview;
  const ui = useLocale();
  const versions = detail.versions;
  const brief = detail.creative.brief;
  const [n, setN] = useState<number | null>(() => defaultVersion(versions, starred));
  const version = versions.find((v) => v.n === n);
  const formats = useMemo(() => versionFormats(version, brief.formats), [version, brief.formats]);
  /** Formats left out (all of a version's are in by default). */
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const langs = creativeLocales(brief);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(langs ? [langs.primary] : []));
  const [changelog, setChangelog] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosen = formats.filter((f) => !off.has(f));
  const locales = langs ? langs.all.filter((l) => picked.has(l)) : [];
  const files = chosen.length * Math.max(1, locales.length);
  const needsChangelog = rounds > 0 && !changelog.trim();
  const tooMany = files > REVIEW_MAX_FILES;
  const can = n !== null && chosen.length > 0 && (!langs || locales.length > 0) && !needsChangelog && !tooMany && !busy;
  const toggle = <T,>(set: ReadonlySet<T>, v: T, on: boolean): Set<T> => { const next = new Set(set); if (on) next.add(v); else next.delete(v); return next; };

  const start = () => {
    if (!can || n === null) return;
    setBusy(true);
    setError(null);
    api.publishForReview(project, creative, {
      version: n, formats: chosen, ...(langs ? { locales } : {}), ...(changelog.trim() ? { changelog: changelog.trim() } : {}),
    }).then(() => onClose(), (e: unknown) => {
      if (e instanceof ApiError && e.code === 'review-no-link') { toast.show(m.noLinkFirst); onNoLink(); return; }
      setError(message(e));
    }).finally(() => setBusy(false));
  };

  return (
    <Modal open={open} onClose={onClose} label={m.publish} width={480} dismissible={!busy}>
      <div className="ms-cr-dialog">
        <h2>{m.publish}</h2>
        <div className="ms-cr-row">
          <span className="ms-cr-k">{m.version}</span>
          <Select label={m.version} value={String(n ?? '')} onChange={(v) => { setN(Number(v)); setOff(new Set()); }}
            options={[...versions].reverse().map((v) => ({ value: String(v.n), label: v.n === starred ? m.versionStarred({ n: v.n }) : m.versionOption({ n: v.n }) }))} />
        </div>
        <fieldset className="ms-cr-group">
          <legend>{m.formats}</legend>
          {formats.length ? formats.map((f) => (
            <label key={f} className="ms-cr-opt">
              <Check label={formatLabel(f)} on={!off.has(f)} onChange={(on) => setOff((s) => toggle(s, f, !on))} />
              <span aria-hidden="true">{formatLabel(f)}</span>
            </label>
          )) : <p className="ms-cr-none">{m.noFormats}</p>}
        </fieldset>
        {langs ? (
          <fieldset className="ms-cr-group">
            <legend>{m.languages}</legend>
            {langs.all.map((l) => (
              <label key={l} className="ms-cr-opt">
                <Check label={localeName(l, ui)} on={picked.has(l)} onChange={(on) => setPicked((s) => toggle(s, l, on))} />
                <span aria-hidden="true">{localeName(l, ui)}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        <label className="ms-cr-k" htmlFor="ms-cr-changelog">{m.changelog}</label>
        <Textarea id="ms-cr-changelog" aria-label={m.changelog} value={changelog} rows={4} maxLength={20_000} onChange={(e) => setChangelog(e.target.value)} />
        <p className="ms-cr-hint">{needsChangelog ? m.changelogRequired : m.changelogHint}</p>
        {tooMany ? <p className="ms-cr-hint ms-warn" role="alert">{m.tooMany({ max: REVIEW_MAX_FILES })}</p> : null}
        {error ? <p className="ms-cr-hint ms-warn" role="alert">{error}</p> : null}
        <div className="ms-cr-confirm-foot">
          <Button variant="outline" onClick={onClose} disabled={busy}>{m.cancel}</Button>
          <Button variant="ink" loading={busy} disabled={!can} onClick={start}>{m.start}</Button>
        </div>
      </div>
    </Modal>
  );
}
