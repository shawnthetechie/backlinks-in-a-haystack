import { type Db, type Deal, hasWaitingDraft } from '../db.ts'
import type { Letter } from './letters.ts'
import { isMyLinkFixed, isMyLinkUp, isTimely } from './state.ts'

/** The wording of what the owner reads about a deal. What partners read is in letters.ts. */

type Part = string | null | undefined | false

/** Puts a note together. A command such as "haystack undo 3" must not run into the words after it. */
export function sentences(...parts: Part[]): string {
  const said = parts.filter((part): part is string => !!part)
  return said.map((part, index) => (index === said.length - 1 || /[.!?。！？]$/.test(part) ? part : `${part}.`)).join(' ')
}

/** Adds something to what is open already, without saying anything twice. Null when nothing is open. */
export function allDoubts(...doubts: Part[]): string | null {
  const known: string[] = []
  for (const doubt of doubts) if (doubt && !known.some((text) => text.includes(doubt))) known.push(doubt)
  return sentences(...known) || null
}

export const ifThatsFine = ({ id }: Pick<Deal, 'id'>) => `If that's fine, run: haystack approve ${id}`

/** Reminds the owner of their half when a deal ends without the other one. Null when there is none. */
export function myLinkStands(tools: { db: Db }, deal: Deal): string | null {
  if (!isMyLinkFixed(tools, deal)) return null
  return isMyLinkUp(tools, deal) ? 'Your link to them is still up.' : 'The change for your link is still open.'
}

/** How the owner gets rid of their own link. The tool can only take out what it has put in. */
export function takeDown({ db }: { db: Db }, deal: Deal): string {
  return `To take yours down, ${db.edits(deal.id).length ? '' : `remove it from ${deal.myPage} and then `}run: haystack undo ${deal.id}`
}

/** Google lets AI tools put a draft in the trash only with the owner's OK for each one, so the owner has to know when one is out of date. */
export function draftHint({ db }: { db: Db }, deal: Deal): string | null {
  if (deal.draftId === null) return null
  const letter = db.lastOf(deal.id, 'drafted')?.detail as Letter | undefined
  const isOld = !hasWaitingDraft(deal) || (deal.status !== 'needs_you' && letter && !isTimely(letter, deal))
  return isOld ? 'The draft in that thread is out of date, so you can delete it.' : null
}

/** The note that stays while the owner has something to do, with the partner's newest email quoted below it. */
export function withQuote({ status, note }: Deal, summary: string): string {
  const isBusy = ['needs_you', 'ready_to_place', 'waiting_for_my_link'].includes(status)
  return `${isBusy ? `${note.split('\nThey wrote: ')[0]}\n` : ''}They wrote: ${summary}`
}
