// The shell's language (server phase 6): the system's, resolved once at start through the shared catalogs. Nothing is
// read from a local config folder; the server's own pages speak the language of the signed-in user.
import { messages, type Locale, type Messages } from '@motion-studio/shared';

let current: Locale = 'en';

export function setLocale(l: Locale): void { current = l; }
export function currentLocale(): Locale { return current; }
export function t(): Messages { return messages(current); }
export type { Locale, Messages };
