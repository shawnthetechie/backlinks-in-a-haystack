import { type Db, type Deal, type DealChanges, hasWaitingDraft } from '../db.ts'
import { OwnerIsWriting, type Thread } from '../mail/index.ts'
import type { Tools } from '../tools.ts'
import { openQuestions } from './consent.ts'
import { aiNotice, inTheirLanguage, type Letter } from './letters.ts'
import { draftHint, sentences } from './notes.ts'
import { unknownMails } from './state.ts'

/** Keeps everybody informed: the partner by email, and the owner with notes, a history and labels in Gmail. */

export const NO_DRAFT = { draftId: null, draftText: null }
export const DRAFTED = 'Waiting in your drafts'

type SentLetter = { letter: Letter; mailId: string }
type Told = { draft: Partial<Pick<Deal, 'draftId' | 'draftText'>>; where: string; sent?: SentLetter; keptOut?: true }

/** Sends a letter, or leaves it in the owner's drafts. `where` tells the owner which. What went out has to be handed to `file`. */
export async function tell(tools: Tools, deal: Deal, thread: Thread, letter: Letter): Promise<Told> {
  const { ask, config, db, mailbox } = tools
  if (!thread.mails.length) return { draft: {}, where: 'The emails were deleted, so nobody was told.' }
  // The new letter takes the place of a draft that still waits, so that one is nothing to mention.
  const open = openQuestions(tools, { ...deal, draftId: null }, thread)
  const maySend = config.autopilot.send_replies && !open.length && deal.draftId === null
  // The last try went out after all, but Gmail's answer to it got lost.
  const last = thread.mails.at(-1)!
  if (maySend && unknownMails(tools, deal, thread).includes(last)) return { draft: NO_DRAFT, where: 'Sent.', sent: { letter, mailId: last.id } }
  // A letter that waits for Google's OK goes on waiting for it with its new text.
  const heldBefore = deal.draftId !== null && !open.length && config.autopilot.send_replies ? heldBackLetter(db, deal) : null
  const text = (heldBefore ? `${aiNotice(deal, config)}\n\n` : '') + await inTheirLanguage(ask, letter, deal, config)
  const oldDraft = deal.draftId === null ? null : { id: deal.draftId, text: deal.draftText ?? '' }
  try {
    const delivery = await mailbox.reply(thread, deal.partnerEmail, text, { notice: maySend ? aiNotice(deal, config) : null, oldDraft })
    if (delivery.sent) return { draft: NO_DRAFT, where: 'Sent.', sent: { letter, mailId: delivery.mailId } }
    const heldBack = delivery.heldBack ?? heldBefore?.detail
    db.addEvent(deal.id, 'drafted', letter)
    if (heldBack) db.addEvent(deal.id, 'held_back', heldBack)
    const why = config.autopilot.send_replies ? sentences(...open) : deal.doubt
    return { draft: { draftId: delivery.draftId, draftText: delivery.text }, where: sentences(`${DRAFTED}.`, heldBack, why && `Before you send it: ${why}`) }
  } catch (error) {
    if (!(error instanceof OwnerIsWriting)) throw error
    return { draft: NO_DRAFT, where: 'You are writing in this thread yourself, so the tool wrote nothing.', keptOut: true }
  }
}

/** Set when the waiting draft should have gone out by itself, but Google wanted the owner's OK and nobody was there. */
export function heldBackLetter(db: Db, deal: Deal): { detail: string } | null {
  const last = db.lastOf(deal.id, 'drafted', 'held_back')
  return last?.kind === 'held_back' ? last : null
}

/**
 * Writes down where a deal stands, keeps its history and moves the label in Gmail. A letter that just went out is noted
 * in the same step. If that fails, it looks like an email from the owner, and nothing is sent twice.
 */
export async function file(tools: Tools, deal: Deal, changes: DealChanges, sent?: SentLetter): Promise<Deal> {
  const { db, log, mailbox } = tools
  let after = db.atOnce(() => {
    if (sent) db.addLetter(deal.id, sent.letter, sent.mailId)
    const after = db.updateDeal(deal.id, { ...changes, failures: 0 })
    if (after.status !== deal.status || after.note !== deal.note) db.addEvent(deal.id, after.status, after.note)
    return after
  })
  if (after.note && (after.status !== deal.status || after.note !== deal.note)) {
    log(`${deal.id}  ${after.partnerName || after.partnerEmail}: ${sentences(after.note, draftHint(tools, after))}`)
  }
  const label = labelFor(after)
  if (label && label !== after.label) {
    await mailbox.label(deal.threadId, label)
    after = db.updateDeal(deal.id, { label })
  }
  return after
}

function labelFor(deal: Deal): string | null {
  if (hasWaitingDraft(deal)) return 'Needs you'
  switch (deal.status) {
    case 'new':
    case 'not_an_exchange':
      return null
    case 'junk':
      return 'Junk'
    case 'needs_you':
    case 'ready_to_place':
    case 'broken':
      return 'Needs you'
    case 'live':
    case 'closed':
    case 'skipped':
      return 'Done'
    default:
      return 'In progress'
  }
}
