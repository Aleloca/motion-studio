import { t } from './i18n.ts';
import { CodedError } from './workspace-store.ts';

/**
 * Decision 915: moves a deleted creative's folder somewhere it can be recovered from. The platform passes its server trash
 * (`<dataDir>/trash/<workspaceId>/…`, platform/server-trash.ts); a core built without one (every test) refuses to delete,
 * so nothing is ever removed by mistake.
 */
export type TrashFn = (absPath: string) => Promise<void>;

/** Refuses: no trash was given to this core. */
export const noTrash: TrashFn = async () => { throw new CodedError(409, t().errors.trashUnavailable({ detail: t().errors.trashUnsupported }), 'trash-unavailable'); };
