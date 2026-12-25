import type { Config } from './config.ts'
import { type Db, type Deal, type DealStatus, hasWaitingDraft } from './db.ts'
import { writeLetter } from './deal/letters.ts'
import type { Step } from './deal/next.ts'
import { draftHint, myLinkStands, sentences, takeDown } from './deal/notes.ts'
import { type Confirm, place, takeBack } from './deal/place.ts'
import { share } from './deal/share.ts'
import { isMyLinkFixed } from './deal/state.ts'
import { file } from './deal/tell.ts'
import type { Thread } from './mail/index.ts'
import { run, scan } from './run.ts'
import type { Tools } from './tools.ts'
import { checkLink } from './web/linkcheck.ts'

/** What the owner can look at and decide. Everything real is handed in by cli.ts, so the tests give the same commands an invented world. */

export function findDeal(db: Db, id: string | undefined): Deal {
  const deal = db.deal(Number(id))
  if (!deal) throw new Error(id ? `There is no deal ${id}. To see them all: haystack deals` : 'Give the number of the deal. To see them all: haystack deals')
  return deal
}

// Every day

export async function oneRun(tools: Tools): Promise<void> {
  const { deals, leftForLater } = await run(tools)
  if (!deals.length) tools.log('Nothing new.')
  if (leftForLater) tools.log(`Left for the next run: ${leftForLater} more.`)
  tools.log(listOfDeals(tools.db))
}

export async function showScan(tools: Tools): Promise<void> {
  const { config, log } = tools
  const { offers, leftForLater } = await scan(tools, (thread, deal, step) => log(`${describeOffer(thread, step)}\n${indent(describeStep(config, deal, step))}\n`))
  if (!offers) log(`No new link offers in the last ${config.search.newer_than_days} days.`)
  if (leftForLater) log(`Emails not read yet: ${leftForLater} (limits.new_emails_per_run).`)
  log('Nothing was written, sent or changed. To start for real: haystack run')
}

const describeOffer = ({ mails: [first] }: Thread, { facts }: Step) => `${facts.partnerName ?? ''} <${first!.from.email}>  "${first!.subject}"`.trim()

function describeStep(config: Config, deal: Deal, step: Step): string {
  switch (step.do) {
    case 'nothing': return step.note ?? 'Nothing to do right now.'
    case 'settle': return `${step.status.replaceAll('_', ' ')}: ${step.note}`
    case 'hand_over': return `for you to decide: ${step.note}`
    case 'write': {
      const { doubt } = step.facts
      const how = config.autopilot.send_replies && !doubt ? 'would send' : 'would put into your drafts'
      return `${how}${doubt ? ` (${doubt})` : ''}:\n\n${indent(writeLetter(step.letter, { ...deal, ...step.facts }, config))}`
    }
    case 'place': return `would put your link to ${step.facts.theirTarget ?? deal.theirTarget} on ${step.facts.myPage ?? deal.myPage}`
  }
}

const GROUPS: [string, DealStatus[]][] = [
  ['Needs you', ['needs_you', 'ready_to_place', 'broken']],
  ['Under way', ['asked_for_sites', 'offered', 'waiting_for_their_link', 'waiting_for_my_link', 'you_answered']],
  ['On hold', ['on_hold']],
  ['Both links up', ['live']],
]

export function listOfDeals(db: Db): string {
  const deals = db.deals()
  if (!deals.length) return 'No deals yet.'
  const isListed = GROUPS.flatMap(([, statuses]) => statuses)
  const titleOf = (deal: Deal) => {
    if (hasWaitingDraft(deal)) return 'Needs you'
    if (!isListed.includes(deal.status) && deal.status !== 'new' && isMyLinkFixed({ db }, deal)) return 'Over, but your link is still up'
    // A new deal without trouble is a thread that the owner has answered before the tool saw it.
    if (deal.status === 'new') return deal.failures ? 'Under way' : null
    return GROUPS.find(([, statuses]) => statuses.includes(deal.status))?.[0]
  }
  const groups = [...GROUPS.map(([name]) => name), 'Over, but your link is still up'].flatMap((title) => {
    const group = deals.filter((deal) => titleOf(deal) === title)
    return group.length ? [`\n${title}\n${group.map((deal) => indent(describe(db, deal))).join('\n')}`] : []
  })
  const count = (status: DealStatus) => deals.filter((deal) => deal.status === status).length
  return [...groups, `\nDrafts waiting in Gmail: ${deals.filter(hasWaitingDraft).length}. Filed: ${count('junk')} junk, ${count('not_an_exchange')} not about swaps, ${count('closed') + count('skipped')} closed.`].join('\n')
}

export function dealWithHistory(db: Db, deal: Deal): string {
  return [
    describe(db, deal),
    '',
    ...(deal.theirPage ? [`Their link: ${deal.theirPage}\n        to: ${deal.myTarget}`] : []),
    ...(deal.theirTarget ? [`Your link:  ${deal.myPage ?? 'page not chosen yet'}\n        to: ${deal.theirTarget}`] : []),
    '',
    ...db.events(deal.id).map(({ at, kind, detail }) => `${localTime(at)}  ${kind.replaceAll('_', ' ')}${detail ? `: ${detail}` : ''}`),
  ].join('\n')
}

/** Such as "2026-12-24 18:33", in the time zone of the computer. */
const localTime = (at: string) => new Date(at).toLocaleString('sv-SE').slice(0, 16)

function describe(db: Db, deal: Deal): string {
  const { id, partnerName, partnerEmail, theirSite, status, note, threadUrl, failures } = deal
  const hint = draftHint({ db }, deal)
  return [
    `${id}  ${partnerName ?? partnerEmail}${theirSite ? `, ${theirSite}` : ''} (${status.replaceAll('_', ' ')})`,
    ...note.split('\n').map((line) => `   ${line}`),
    ...(status === 'broken' ? [`   ${takeDown({ db }, deal)}`] : []),
    ...(hint ? [`   ${hint}`] : []),
    ...(failures ? [`   Failed attempts in a row: ${failures}. The reason: haystack deals ${id}`] : []),
    ...(threadUrl ? [`   ${threadUrl}`] : []),
  ].join('\n')
}

const indent = (text: string) => text.split('\n').map((line) => (line ? `  ${line}` : '')).join('\n')

// Decide

export async function approve(tools: Tools, deal: Deal, confirm: Confirm): Promise<void> {
  if (!deal.theirPage || !deal.myTarget || !deal.myPage || !deal.theirTarget) {
    throw new Error(`It isn't settled yet which pages link to each other in deal ${deal.id}. Answer ${deal.partnerName ?? 'them'} in Gmail, and the tool takes it from there:\n${deal.threadUrl}`)
  }
  const thread = await tools.mailbox.thread(deal.threadId)
  let answer = true
  const { note } = await place(tools, deal, thread, async (question) => (answer = await confirm(question)))
  // News were printed already. What is left is a no, or a change that still waits to be published.
  if (note === deal.note) tools.log(answer ? note : 'Nothing was changed.')
}

export async function skip(tools: Tools, deal: Deal): Promise<void> {
  const myHalf = myLinkStands(tools, deal)
  await file(tools, deal, { status: 'skipped', note: sentences('You skipped it.', myHalf, myHalf && takeDown(tools, deal)) })
}

export async function undo(tools: Tools, deal: Deal, confirm: Confirm): Promise<void> {
  if (!isMyLinkFixed(tools, deal)) {
    // A removal can still wait in a pull request.
    const isShown = deal.myPage && deal.theirTarget && (await checkLink(tools.fetchPage, deal.myPage, deal.theirTarget)).state === 'live'
    return tools.log(isShown ? `${deal.myPage} still links to ${deal.theirTarget}. ${deal.note}` : `No link of yours is up for deal ${deal.id}.`)
  }
  const [edit] = tools.db.edits(deal.id)
  if (edit && !(await confirm(`Take the link to ${edit.href} off ${edit.pageUrl}?`))) return
  const left = await takeBack(tools, deal)
  const tellThem = tools.db.happened(deal.id, 'sent') > 0 && `The tool doesn't tell ${deal.partnerName ?? 'them'}, and leaves this thread alone from now on.`
  await file(tools, deal, { status: 'skipped', note: sentences('You took your link back.', ...left, tellThem) })
}

export async function recommend(tools: Tools, deal: Deal, confirm: Confirm): Promise<void> {
  if (!tools.channels.length) throw new Error('There are no channels under "social" in haystack.yaml yet.')
  if (deal.status !== 'live') throw new Error("Wait until both links are up. There's nothing to share yet.")
  await share(tools, deal, confirm)
}
