import type { Deal, DealChanges, DealStatus } from '../db.ts'
import type { Mail, Thread } from '../mail/index.ts'
import { ApprovalNeeded, Denied } from '../mail/mcp.ts'
import type { Tools } from '../tools.ts'
import { findUrls } from '../web/url.ts'
import { openQuestions } from './consent.ts'
import type { Letter } from './letters.ts'
import type { Step } from './next.ts'
import { allDoubts, sentences } from './notes.ts'
import { place } from './place.ts'
import { isMyLinkFixed, isMyLinkUp, isTimely, unknownMails, unreadIn, writtenByHand } from './state.ts'
import { DRAFTED, file, heldBackLetter, NO_DRAFT, tell } from './tell.ts'

/** Carries out what next.ts decided while nobody is there to ask. */
export async function perform(tools: Tools, deal: Deal, thread: Thread, step: Step): Promise<Deal> {
  const { db } = tools
  const { facts } = step
  switch (step.do) {
    case 'nothing':
      return file(tools, deal, { ...facts, ...(step.note && { note: step.note }) })
    case 'settle':
      return file(tools, deal, { ...facts, status: step.status, note: step.note })
    case 'hand_over': {
      const doubt = facts.doubt ?? deal.doubt
      return file(tools, deal, {
        ...facts,
        status: 'needs_you',
        note: sentences(step.note, step.isMore && deal.note, step.advice && !(step.isMore && deal.note.includes(step.advice)) && step.advice),
        doubt: step.aboutLinks ? doubt : allDoubts(doubt, `This was left to you: ${step.note}`),
      })
    }
    case 'write': {
      const { draft, where, sent, keptOut } = await tell(tools, { ...deal, ...facts }, thread, step.letter)
      const note = sentences(step.note, where)
      return file(tools, deal, { ...facts, ...draft, note, ...(keptOut ? { status: 'needs_you', doubt: allDoubts(facts.doubt ?? deal.doubt, where) } : { status: step.status }) }, sent)
    }
    case 'place': {
      // Saved first, so that a crash can't lead to a second link on another page.
      const isKnown = deal.status === 'ready_to_place' || deal.status === 'waiting_for_my_link'
      const next: DealChanges = { ...facts, ...(!isKnown && { status: 'ready_to_place', note: `Your link on ${facts.myPage ?? deal.myPage} is next.` }) }
      return place(tools, Object.keys(next).length ? db.updateDeal(deal.id, next) : deal, thread, null)
    }
  }
}

/** Without these letters a swap can't go on, so deleting the draft of one is a no. With each, where the deal stands while it waits. */
const NEEDED: Partial<Record<Letter, DealStatus>> = { ask_for_sites: 'asked_for_sites', offer: 'offered', agree: 'waiting_for_their_link' }

/** Notices what the owner did in Gmail since the last look: sent or deleted the waiting draft, or wrote something themselves. */
export async function catchUp(tools: Tools, deal: Deal, thread: Thread): Promise<Deal> {
  const { config, db, isAttended, mailbox } = tools
  const unread = unreadIn(tools, deal, thread)
  // A draft that Google held back says that an AI wrote it, and the owner can still send it.
  const byHand = (deal.draftId === null ? writtenByHand : unknownMails)(tools, deal, thread).filter((mail) => unread.includes(mail))
  const letter = db.lastOf(deal.id, 'drafted')?.detail as Letter
  const before = deal.note.split(DRAFTED)[0]!.trim()
  const wasSent = (mailId: string, note: string) => {
    const isOver = deal.status === 'closed' || deal.status === 'junk'
    const goesOn = isMyLinkFixed(tools, deal) ? afterOwnWords(tools, deal) : (isOver && NEEDED[letter]) || 'you_answered'
    const status = isOver || deal.status === 'needs_you' || deal.status === 'on_hold' ? goesOn : deal.status
    // The owner has seen the letter with everything that was open, and wanted it out.
    return file(tools, deal, { ...NO_DRAFT, doubt: null, status, note: sentences(note, !isOver && before) }, { letter, mailId })
  }

  if (deal.draftId !== null) {
    const draft = { id: deal.draftId, text: deal.draftText ?? '' }
    const sent = byHand.find((mail) => isStill(draft.text, mail))
    if (sent) return wasSent(sent.id, 'You sent the draft.')
    const isGone = !await mailbox.hasDraft(draft.id)
    if (isGone && !byHand.length) {
      // An email that was sent this very minute may not show up in the thread yet, so it takes a second look to be sure.
      if (!db.happened(deal.id, 'draft_missing', draft.id)) {
        db.addEvent(deal.id, 'draft_missing', draft.id)
        return deal
      }
      return file(tools, deal, NEEDED[letter] === deal.status && !isMyLinkFixed(tools, deal)
        ? { ...NO_DRAFT, status: 'closed', note: 'The draft is gone and nothing was sent, so this is closed. If they write again, it goes on.' }
        : { ...NO_DRAFT, note: before })
    }
    if (isGone) deal = db.updateDeal(deal.id, NO_DRAFT)
    // Now somebody is there to give Google the OK, if the letter still fits.
    if (!isGone && heldBackLetter(db, deal) && isTimely(letter, deal) && isAttended && config.autopilot.send_replies && !unread.length && !openQuestions(tools, { ...deal, draftId: null }, thread).length) {
      try {
        const mailId = await mailbox.sendDraft(draft)
        if (mailId) return await wasSent(mailId, 'Sent.')
      } catch (error) {
        // A no is remembered, so that Google doesn't ask again. A question that found nobody comes back another time.
        if (error instanceof Denied) db.addEvent(deal.id, 'drafted', letter)
        else if (!(error instanceof ApprovalNeeded)) throw error
      }
    }
  }

  if (!byHand.length) return deal
  // Up to an agreement, the owner's own words replace whatever the tool had in mind. A deal on hold only waits for next month.
  const isReplaced = ['asked_for_sites', 'offered', 'needs_you', 'closed', 'junk'].includes(deal.status)
    || (deal.status === 'waiting_for_their_link' && !db.happened(deal.id, 'agreed'))
  if (!isReplaced) return deal
  if (isMyLinkFixed(tools, deal)) return file(tools, deal, { status: afterOwnWords(tools, deal), note: 'You answered yourself.' })
  return file(tools, deal, { status: 'you_answered', note: 'You answered yourself. Waiting for them.' })
}

/** The owner's half is fixed, so their words change nothing about the swap, and it goes on where it stood. */
function afterOwnWords(tools: Tools, deal: Deal): DealStatus {
  if (!isMyLinkUp(tools, deal)) return 'ready_to_place'
  return deal.theirLinkSeen ? 'live' : 'waiting_for_their_link'
}

/** Small corrections don't matter, but an email with other addresses or mostly other words is the owner's own. */
function isStill(draft: string, { text }: Mail): boolean {
  const squeezed = (part: string) => part.replace(/\s+/g, '')
  const sent = squeezed(text)
  const parts = draft.split('\n').map(squeezed).filter(Boolean)
  const length = (some: string[]) => some.join('').length
  const addresses = new Set(findUrls(text))
  return findUrls(draft).every((url) => addresses.has(url) || sent.includes(squeezed(url).replace(/\/$/, ''))) && length(parts.filter((part) => sent.includes(part))) > length(parts) / 2
}
