import { createSyncLock } from "@wf-addons/kit";

/**
 * The add-on's one lock: every writer of activities (a sync, a Cash ISA CSV import, the Cash ISA
 * bank step) runs under it, in this tab, in other tabs and on other devices. Never call it from
 * inside a run that already holds it: it would refuse itself.
 */
export const lock = createSyncLock("t212_sync_claim");
