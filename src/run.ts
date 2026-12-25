import { type Deal, newDeal, type NewDeal } from './db.ts'
import { nextStep, type Step } from './deal/next.ts'
import { siteTheyMean } from './deal/pages.ts'
import { catchUp, perform } from './deal/perform.ts'
import { share } from './deal/share.ts'
import { searchFor } from './finder.ts'
import { ServiceDown } from './http.ts'
import type { Preview, Thread } from './mail/index.ts'
import { SignInNeeded } from './mail/login.ts'
import { ApprovalNeeded, Denied } from './mail/mcp.ts'
import { inParallel } from './parallel.ts'
import type { Tools } from './tools.ts'

const DAY = 86_400_000
const MOST_THREADS = 1000
const DEALS_KEPT_DAYS = 90
const REPORTS_KEPT_DAYS = 30

export type Outcome = { deals: Deal[]; leftForLater: number }

/** One round: looks for new offers and moves every open deal as far as it can go. */
export async function run(tools: Tools): Promise<Outcome> {
  const { config, db, log, mailbox, now } = tools
  const startedAt = now()
  db.forget({ dealsBefore: daysAgo(tools, DEALS_KEPT_DAYS), reportsBefore: daysAgo(tools, REPORTS_KEPT_DAYS) })
  const { known, fresh } = await findThreads(tools, (threadId) => db.pass(threadId))

  const touched = new Map<number, Deal>()
  let leftForLater = 0
  // Deals that are under way come first, because somebody is waiting for an answer there.
  for (const deal of known) {
    if (outOfMails(tools)) leftForLater++
    else touched.set(deal.id, await advance(tools, deal))
  }
  for (const [index, preview] of fresh.entries()) {
    if (index >= config.limits.new_emails_per_run || outOfMails(tools)) {
      leftForLater += fresh.length - index
      break
    }
    let thread: Thread
    try {
      thread = await mailbox.thread(preview.threadId)
    } catch (error) {
      if (stopsEverything(error)) throw error
      log(`"${preview.subject}" couldn't be opened. The next run tries again. ${(error as Error).message}`)
      leftForLater++
      continue
    }
    const start = dealFrom(tools, thread)
    if (!start) {
      db.pass(preview.threadId)
      continue
    }
    const deal = db.addDeal(start)
    touched.set(deal.id, await advance(tools, deal, thread))
  }
  // The next search starts here, unless something from this one is still open.
  if (!leftForLater) db.remember('last_run', startedAt.toISOString())
  if (outOfMails(tools)) log(`Today's ${config.limits.emails_per_day} emails are used up (limits.emails_per_day). The rest follows tomorrow.`)

  if (config.autopilot.share_posts) {
    for (const deal of db.deals('live')) {
      try {
        await share(tools, deal, null)
      } catch (error) {
        if (stopsEverything(error)) throw error
        db.addEvent(deal.id, 'share_failed', deal.theirPage!)
        log(`${deal.id}  Not shared: ${(error as Error).message}. The next try is tomorrow.`)
      }
    }
  }
  return { deals: [...touched.values()], leftForLater }
}

/** Reads and judges new emails like a real run, but writes to nobody and leaves nothing behind. */
export async function scan(tools: Tools, show: (thread: Thread, deal: Deal, step: Step) => void): Promise<{ offers: number; leftForLater: number }> {
  const { config, log, mailbox } = tools
  const { fresh } = await findThreads(tools, () => {})
  let offers = 0
  for (const { threadId, subject } of fresh.slice(0, config.limits.new_emails_per_run)) {
    try {
      const thread = await mailbox.thread(threadId)
      const start = dealFrom(tools, thread)
      if (!start) continue
      const deal = { id: 0, ...start }
      const step = await nextStep(tools, deal, thread)
      if (step.do !== 'settle' || step.status !== 'not_an_exchange') offers++
      show(thread, deal, step)
    } catch (error) {
      if (stopsEverything(error)) throw error
      log(`"${subject}" could not be read. ${(error as Error).message}\n`)
    }
  }
  return { offers, leftForLater: Math.max(0, fresh.length - config.limits.new_emails_per_run) }
}

/** `pass` is called for every thread that is not worth opening. */
async function findThreads(tools: Tools, pass: (threadId: string) => void): Promise<{ known: Deal[]; fresh: Preview[] }> {
  const { config, db, log, mailbox, now, screen } = tools
  const lastRun = db.recall('last_run')
  const sinceLastRun = lastRun ? Math.ceil((now().getTime() - new Date(lastRun).getTime()) / DAY) + 1 : Infinity
  const found = await mailbox.search(searchFor(config, Math.min(sinceLastRun, config.search.newer_than_days)), MOST_THREADS)
  if (found.length === MOST_THREADS) log(`Only the newest ${MOST_THREADS} emails were looked at. Lower search.newer_than_days to get through them all.`)

  const known = new Map(db.dueDeals().map((deal) => [deal.id, deal]))
  const unknown: Preview[] = []
  for (const preview of found) {
    const deal = db.dealForThread(preview.threadId)
    if (deal) known.set(deal.id, deal)
    else if (!db.wasPassed(preview.threadId)) unknown.push(preview)
  }
  const passed = new Set<Preview>()
  if (screen) {
    await inParallel(unknown, 8, async (preview) => {
      if (await screen(preview)) return
      passed.add(preview)
      pass(preview.threadId)
    })
  }
  const resting = (deal: Deal) => deal.failures > 0 && new Date(deal.checkAfter) > now()
  return { known: [...known.values()].filter((deal) => !resting(deal)), fresh: unknown.filter((preview) => !passed.has(preview)) }
}

/** Null for a thread that the owner started. The tool only answers people who wrote first. */
function dealFrom({ config, now }: Tools, thread: Thread): NewDeal | null {
  const [theirs] = thread.mails
  if (!theirs || theirs.mine) return null
  const mySite = siteTheyMean(config, thread.mails) ?? config.my_sites[0]!
  return newDeal({
    threadId: thread.id,
    threadUrl: thread.url,
    partnerEmail: theirs.from.email,
    subject: theirs.subject,
    mySite: mySite.url,
  }, now())
}

/** Moves one deal on. A failure costs nothing: the deal stays where it was and gets another try later. */
async function advance(tools: Tools, deal: Deal, opened?: Thread): Promise<Deal> {
  const { db, log, mailbox, now } = tools
  try {
    const thread = opened ?? await mailbox.thread(deal.threadId)
    const current = await catchUp(tools, deal, thread)
    return await perform(tools, current, thread, await nextStep(tools, current, thread))
  } catch (error) {
    if (stopsEverything(error)) throw error
    const failures = deal.failures + 1
    const hours = Math.min(2 ** failures, 24)
    db.addEvent(deal.id, 'failed', (error as Error).message)
    log(`${deal.id}  ${deal.partnerName || deal.partnerEmail}: that didn't work. Next try in ${hours} hours. ${(error as Error).message}`)
    return db.updateDeal(deal.id, { failures, checkAfter: new Date(now().getTime() + hours * 3_600_000).toISOString() })
  }
}

/** Whether the next deal would fail for the same reason. */
const stopsEverything = (error: unknown) => [SignInNeeded, ApprovalNeeded, Denied, ServiceDown].some((kind) => error instanceof kind)

function outOfMails(tools: Tools): boolean {
  const { config, db } = tools
  return config.autopilot.send_replies && db.countToday('sent') >= config.limits.emails_per_day
}

const daysAgo = ({ now }: Tools, days: number) => new Date(now().getTime() - days * DAY)
