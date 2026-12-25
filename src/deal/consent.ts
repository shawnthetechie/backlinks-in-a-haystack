import type { Db, Deal } from '../db.ts'
import type { Thread } from '../mail/index.ts'
import { writtenByHand } from './state.ts'

/**
 * Autopilot is a yes to the usual case, not to everything. Once something is open or the owner has stepped in,
 * the tool only prepares: its answers wait as drafts, and links go up with `haystack approve`.
 */

/** What speaks against going on without the owner. Empty when nothing does. */
export function openQuestions(tools: { db: Db }, deal: Deal, thread: Thread): string[] {
  return [
    deal.doubt ?? '',
    writtenByHand(tools, deal, thread).length ? 'You wrote in this thread yourself.' : '',
    tools.db.lastOf(deal.id, 'sent', 'approved', 'draft_missing')?.kind === 'draft_missing' ? 'You did not send the last draft.' : '',
    deal.draftId === null ? '' : 'The last answer is still waiting in your drafts.',
  ].filter(Boolean)
}
