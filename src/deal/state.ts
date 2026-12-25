import type { Config, MySite } from '../config.ts'
import type { Db, Deal, DealStatus } from '../db.ts'
import type { Mail, Thread } from '../mail/index.ts'
import type { Tools } from '../tools.ts'
import { topicOf } from '../vet/topics.ts'
import { checkLink, type LinkCheck } from '../web/linkcheck.ts'
import { siteOf } from '../web/url.ts'
import { hasNotice, type Letter } from './letters.ts'

/** Questions about a deal that several files ask. Most answers come out of its history. */

type WithDb = { db: Db }

/** Emails that went out in this thread and are not in its history. */
export function unknownMails({ db }: WithDb, deal: Deal, { mails }: Thread): Mail[] {
  const letters = new Set(db.events(deal.id).map(({ mailId }) => mailId))
  return mails.filter(({ id, mine }) => mine && !letters.has(id))
}

/** What the owner wrote themselves. An email that says an AI wrote it is a letter of this tool, of which Gmail's answer got lost. */
export function writtenByHand(tools: WithDb, deal: Deal, thread: Thread): Mail[] {
  return unknownMails(tools, deal, thread).filter(({ text }) => !hasNotice(text))
}

/** Whether a letter is still true where the deal stands now. */
export function isTimely(letter: Letter, { status, theirLinkSeen }: Deal): boolean {
  const when: Record<Letter, DealStatus[]> = {
    ask_for_sites: ['asked_for_sites'],
    offer: ['offered'],
    agree: ['waiting_for_their_link', 'ready_to_place'],
    nudge: ['asked_for_sites', 'offered', 'waiting_for_their_link'],
    your_turn: ['waiting_for_their_link'],
    not_there_yet: ['waiting_for_their_link', ...(theirLinkSeen ? [] : ['ready_to_place', 'waiting_for_my_link'] as const)],
    placed: ['live'],
    link_gone: ['broken'],
  }
  return when[letter].includes(status)
}

/** Emails that came in since the tool last dealt with the thread. */
export function unreadIn({ db }: WithDb, deal: Deal, { mails }: Thread): Mail[] {
  if (deal.lastMailId === null) return mails
  const seen = mails.findIndex(({ id }) => id === deal.lastMailId)
  if (seen >= 0) return mails.slice(seen + 1)
  // The owner deleted that email, so the time of the last look has to do.
  const lastLook = new Date(db.events(deal.id).findLast(({ kind }) => kind !== 'failed')?.at ?? deal.createdAt)
  return mails.filter(({ date }) => new Date(date) > lastLook)
}

/** Whether the owner's link was seen on the page and has not been taken back since. */
export const isMyLinkUp = ({ db }: WithDb, deal: Deal): boolean => db.lastOf(deal.id, 'placed', 'undone')?.kind === 'placed'

/** The same, or a change that still has to be published. From then on, the owner's half is fixed. */
export const isMyLinkFixed = ({ db }: WithDb, deal: Deal): boolean => db.hasMyLink(deal.id)

/** Looks for the partner's link. */
export async function theirLink({ config, fetchPage }: Pick<Tools, 'config' | 'fetchPage'>, { theirPage, myTarget, mySite }: Deal): Promise<LinkCheck> {
  const found = await checkLink(fetchPage, theirPage!, myTarget!)
  const topic = topicOf(`${theirPage} ${found.title}`, config.standards.never)
  return {
    ...found,
    problems: topic ? [`page is about ${topic.replaceAll('_', ' ')}`, ...found.problems] : found.problems,
    // The target can be a social post, and then any other link to that network has nothing to do with the owner.
    other: siteOf(myTarget!) === siteOf(mySite) ? found.other : null,
  }
}

export const myLink = ({ fetchPage }: Pick<Tools, 'fetchPage'>, { myPage, theirTarget }: Deal): Promise<LinkCheck> => checkLink(fetchPage, myPage!, theirTarget!)

/** Reasons why their link isn't what was agreed. Whoever marks their own links can't mind when the partner does the same. */
export function flawsOf({ config }: { config: Config }, { problems }: LinkCheck): string[] {
  return problems.filter((problem) => !(config.swap.link_rel && problem.startsWith('marked')))
}

export function mySiteOf({ config }: { config: Config }, deal: Deal): MySite {
  return config.my_sites.find(({ url }) => url === deal.mySite) ?? config.my_sites[0]!
}

export function inDays({ now }: { now: () => Date }, days: number): string {
  return new Date(now().getTime() + days * 86_400_000).toISOString()
}
