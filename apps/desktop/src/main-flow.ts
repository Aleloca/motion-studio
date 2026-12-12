// The shell's boot decisions (server phase 6), pure: no Electron here, so they are unit-tested (test/shell-boot.test.ts).
import type { Messages } from './i18n.ts';
import { parseServerAddress } from './server-address.ts';
import type { ServerInfoResult } from './server-info.ts';

type Desktop = Messages['desktop'];

/**
 * What the window shows: the address page (with the saved address filled in, a message and «Riprova» when the saved
 * server did not answer as one), or the server itself.
 */
export type BootStep =
  | { kind: 'address-page'; address?: string; message?: string; retry?: true }
  | { kind: 'load'; origin: string; previewOrigin: string };

/** At start: `saved` is the address in shell.json (null: none yet), `info` what that server answered. */
export function bootStep(s: { saved: string | null; info: ServerInfoResult | null }, m: Desktop): BootStep {
  if (s.saved === null || s.info === null) return { kind: 'address-page' };
  if (!('error' in s.info)) return { kind: 'load', origin: s.saved, previewOrigin: s.info.previewOrigin };
  const message = s.info.error === 'unreachable' ? m.address.unreachableAtStart({ address: s.saved }) : m.address.notMotionStudio;
  return { kind: 'address-page', address: s.saved, message, retry: true };
}

/** What the address page shows (ms-shell:init): the address filled in, a message, «Riprova», or a connection under way. */
export interface AddressState { address?: string; message?: string; retry?: true; connecting?: true }

/** At start with a saved server: a window at once (the address page, «Collegamento…»), while the server is asked. */
export function connectingState(saved: string): AddressState {
  return { address: saved, connecting: true };
}

/**
 * The server's page redirected the window to another origin (an SSO proxy, a captive portal): the window shows only the
 * server, so it says so on the address page, the address filled in, with «Riprova».
 */
export function redirectedState(origin: string, m: Desktop): AddressState {
  return { address: origin, retry: true, message: m.address.redirected({ address: origin }) };
}

export type ConnectResult = { ok: true; origin: string; previewOrigin: string } | { ok: false; message: string };

/** «Collega» on the address page: the typed address checked, then the server asked; the message says what went wrong. */
export async function connectStep(input: string, fetchInfo: (origin: string) => Promise<ServerInfoResult>, m: Desktop): Promise<ConnectResult> {
  const a = m.address;
  const parsed = parseServerAddress(typeof input === 'string' ? input : '');
  if (!parsed.ok) return { ok: false, message: parsed.reason === 'insecure' ? a.insecure : parsed.reason === 'has-path' ? a.hasPath : a.invalid };
  const info = await fetchInfo(parsed.origin);
  if ('error' in info) return { ok: false, message: info.error === 'unreachable' ? a.unreachable({ address: parsed.origin }) : a.notMotionStudio };
  return { ok: true, origin: parsed.origin, previewOrigin: info.previewOrigin };
}
