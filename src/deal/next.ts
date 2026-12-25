import { type Deal, type DealChanges, type DealStatus, hasWaitingDraft } from '../db.ts'
import { type Reading, readThread } from '../llm/tasks.ts'
import type { Mail, Thread } from '../mail/index.ts'
import type { Tools } from '../tools.ts'
import { openTarget, vetTargetSite } from '../vet/index.ts'
import type { LinkCheck } from '../web/linkcheck.ts'
import { samePage, siteOf } from '../web/url.ts'
import { openQuestions } from './consent.ts'
import type { Letter } from './letters.ts'
import { allDoubts, ifThatsFine, myLinkStands, sentences, takeDown, withQuote } from './notes.ts'
import { addressesIn, chooseMyPage, chooseTheirPage, siteTheyMean } from './pages.ts'
import { nobodyReads, samePerson } from './people.ts'
import { flawsOf, inDays, isMyLinkFixed, isMyLinkUp, myLink, mySiteOf, theirLink, unreadIn, writtenByHand } from './state.ts'

/**
 * Decides what a deal needs next. Claude reports what the emails and pages say, and the rules here decide.
 * Nothing in this file writes to anybody or changes anything, so `haystack scan` can use it safely.
 */

type Facts = Pick<DealChanges,
  | 'mySite' | 'language' | 'partnerName' | 'partnerEmail' | 'theirSite' | 'theirPage' | 'myTarget' | 'myAnchor' | 'myPage' | 'theirTarget' | 'theirAnchor'
  | 'theirLinkSeen' | 'doubt' | 'lastMailId' | 'followUps' | 'misses' | 'outages' | 'checkAfter'>

export type Step = { facts: Facts } & (
  | { do: 'nothing'; note?: string }
  /** Files the deal without writing to anybody. */
  | { do: 'settle'; status: 'junk' | 'not_an_exchange' | 'closed' | 'on_hold' | 'live' | 'broken'; note: string }
  | HandOver
  | { do: 'write'; letter: Letter; status: DealStatus; note: string }
  /** Put the owner's link up, then tell them. */
  | { do: 'place' }
)

type HandOver = {
  do: 'hand_over'
  note: string
  /** Which commands help. */
  advice?: string
  /** It comes on top of something that the owner has to decide already. */
  isMore?: true
  /** It's over as soon as the links are up the way it was agreed. */
  aboutLinks?: true
}

const DAY = 86_400_000
/** Two bots could write to each other for ever. */
const MOST_LETTERS = 8

export async function nextStep(tools: Tools, deal: Deal, thread: Thread): Promise<Step> {
  if (deal.status === 'skipped' || deal.status === 'not_an_exchange') return { do: 'nothing', facts: {} }
  const { mails } = thread
  const last = mails.at(-1)
  if (!last) {
    if (!isMyLinkUp(tools, deal) && deal.status !== 'closed') return { do: 'settle', status: 'closed', note: 'The emails are gone from Gmail, so this is closed.', facts: {} }
    // The links of a swap are still checked, but there is nothing left to answer to.
    const step = await onSchedule(tools, deal, thread)
    return step.do === 'write' ? { do: 'hand_over', note: step.note, facts: step.facts } : step
  }
  const isWaiting = deal.status === 'on_hold' && slotFree(tools, deal)
  const byHand = writtenByHand(tools, deal, thread)
  // What the owner has answered needs no second answer.
  const answered = mails.findLastIndex((mail) => byHand.includes(mail))
  const open = (isWaiting ? mails : unreadIn(tools, deal, thread)).filter((mail) => mails.indexOf(mail) > answered)
  const step = open.some(({ mine }) => !mine) ? await answer(tools, deal, thread, open) : await onSchedule(tools, deal, thread)
  return last.id === deal.lastMailId ? step : withFacts({ lastMailId: last.id }, step)
}

// When there is no new email from the partner

async function onSchedule(tools: Tools, deal: Deal, thread: Thread): Promise<Step> {
  const { db, now, config: { swap } } = tools
  if (now() < new Date(deal.checkAfter)) return { do: 'nothing', facts: {} }
  const lookAgain = (days: number): Facts => ({ checkAfter: inDays(tools, days) })
  const silentDays = daysOfSilence(tools, deal, thread)
  const isUp = isMyLinkUp(tools, deal)
  // A change that waited in a pull request can go public at any time.
  if (!isUp && isMyLinkFixed(tools, deal) && (await myLink(tools, deal)).state === 'live') return { do: 'place', facts: {} }

  const keepWaiting = (next: Facts, remind: boolean): Step => {
    if (silentDays >= swap.give_up_after_days) {
      const myHalf = myLinkStands(tools, deal)
      if (myHalf) return { do: 'hand_over', note: `Nothing new for ${silentDays} days, and their link isn't there. ${myHalf}`, advice: takeDown(tools, deal), aboutLinks: true, facts: {} }
      if (deal.theirLinkSeen) return { do: 'hand_over', note: `Nothing new for ${silentDays} days. Their link was up, and yours never went up.`, facts: {} }
      return { do: 'settle', status: 'closed', note: hasWaitingDraft(deal) ? `The draft has been waiting for ${silentDays} days.` : `No answer for ${silentDays} days.`, facts: {} }
    }
    // Whoever has something to decide, or has written themselves, doesn't need the tool to go on asking.
    const isDue = remind && silentDays >= swap.follow_up_after_days && deal.followUps < swap.max_follow_ups
      && db.happened(deal.id, 'sent') < MOST_LETTERS && !openQuestions(tools, deal, thread).length && !goesOnElsewhere(tools, deal)
    if (!isDue) return { do: 'nothing', facts: next }
    return { do: 'write', letter: isUp ? 'your_turn' : 'nudge', status: deal.status, note: `Nothing new for ${silentDays} days, so this is a reminder.`, facts: { ...next, followUps: deal.followUps + 1 } }
  }

  switch (deal.status) {
    case 'new':
      // The owner has answered this one, and Claude has never read it. It may be about anything.
      return silentDays >= swap.give_up_after_days ? { do: 'settle', status: 'not_an_exchange', note: 'You answered this one yourself.', facts: {} } : { do: 'nothing', facts: lookAgain(1) }
    case 'asked_for_sites':
      return keepWaiting(lookAgain(1), true)
    case 'offered': {
      // Some add the link and don't say so.
      const theirs = silentDays >= swap.follow_up_after_days ? await theirLink(tools, deal) : null
      if (theirs?.state === 'live') return { do: 'hand_over', note: `Their link is up on ${deal.theirPage}, but they never said which page they want linked.`, facts: { theirLinkSeen: now().toISOString() } }
      return keepWaiting(lookAgain(1), true)
    }
    case 'waiting_for_their_link': {
      const theirs = await theirLink(tools, deal)
      if (theirs.state === 'live') return theirLinkIsUp(tools, deal, theirs)
      if (theirs.other && silentDays >= swap.follow_up_after_days) return { ...linksElsewhere(deal, theirs.other), facts: {} }
      return keepWaiting(lookAgain(0.5), theirs.state === 'missing')
    }
    case 'ready_to_place':
    case 'waiting_for_my_link':
      return { do: 'place', facts: {} }
    case 'live':
    case 'broken':
      return checkBothLinks(tools, deal)
    case 'needs_you': {
      if (!isUp && deal.doubt === null && deal.theirTarget) {
        // Nothing but their link stood in the way, so once it's there, the swap goes on.
        const theirs = await theirLink(tools, deal)
        if (theirs.state === 'live') return theirLinkIsUp(tools, deal, theirs)
      }
      if (!isUp) return { do: 'nothing', facts: lookAgain(0.5) }
      // Whatever was wrong with the links may be over. If the owner has to decide something else, bad news comes on top of it.
      const step = await checkBothLinks(tools, deal)
      if (deal.doubt === null && step.do === 'settle' && step.status === 'live') return step
      const facts = { ...lookAgain(7), ...step.facts }
      const isBad = step.do === 'hand_over' || step.do === 'write' || (step.do === 'settle' && step.status === 'broken')
      if (!isBad || deal.note.includes(step.note)) return { do: 'nothing', facts }
      return { do: 'hand_over', note: step.note, ...(step.do === 'hand_over' && step.advice && { advice: step.advice }), isMore: true, facts }
    }
    case 'on_hold':
      // Offers go on by themselves when there is room again, but not where the owner has answered.
      if (slotFree(tools, deal)) return { do: 'hand_over', note: `There's room for a new swap again. You wrote to ${deal.partnerName ?? 'them'} yourself, so the next step is yours.`, facts: {} }
      return { do: 'nothing', facts: lookAgain(0.5) }
    case 'closed': {
      // The tool's letters promise a link once theirs is there. An owner who deleted the last draft has said no.
      const isPromised = !isUp && deal.theirPage && deal.theirTarget && !goesOnElsewhere(tools, deal) && db.lastOf(deal.id, 'sent', 'draft_missing')?.kind === 'sent'
      if (!isPromised || (await theirLink(tools, deal)).state !== 'live') return { do: 'nothing', facts: lookAgain(2) }
      return { do: 'hand_over', note: `This was closed, but now their link is up on ${deal.theirPage}.`, advice: `To put yours up, run: haystack approve ${deal.id}`, facts: { theirLinkSeen: now().toISOString() } }
    }
    case 'you_answered': {
      // They may have taken the owner's own words for a yes. A link that appears tells.
      const theirs = deal.theirPage && deal.myTarget && !deal.theirLinkSeen ? await theirLink(tools, deal) : null
      if (theirs?.state !== 'live' || flawsOf(tools, theirs).length) return keepWaiting(lookAgain(1), false)
      return { do: 'hand_over', note: `Their link is up on ${deal.theirPage}.`, ...(deal.theirTarget && { advice: `To put yours up, run: haystack approve ${deal.id}` }), facts: { theirLinkSeen: now().toISOString() } }
    }
    default:
      return { do: 'nothing', facts: {} }
  }
}

/** Some people answer in a new thread, and then the old one has nothing left to ask. */
function goesOnElsewhere({ db }: Tools, deal: Deal): boolean {
  return db.standing().some(({ id, partnerEmail, theirSite }) => id !== deal.id && (samePerson(partnerEmail, deal.partnerEmail) || (theirSite !== null && theirSite === deal.theirSite)))
}

/** A draft gives the owner as much time as an answer gives the partner, even if the offer is old. */
function daysOfSilence({ db, now }: Tools, deal: Deal, { mails }: Thread): number {
  const dates = [mails.at(-1)?.date ?? deal.createdAt, db.lastOf(deal.id, 'drafted')?.at ?? deal.createdAt]
  const last = Math.max(...dates.map((date) => new Date(date).getTime()))
  return Math.floor((now().getTime() - last) / DAY)
}

/** Their half is done. A link that search engines won't count is a question for the owner. */
async function theirLinkIsUp(tools: Tools, deal: Deal, theirs: LinkCheck): Promise<Step> {
  if (isMyLinkUp(tools, deal)) return checkBothLinks(tools, deal)
  const facts = { theirLinkSeen: deal.theirLinkSeen ?? tools.now().toISOString() }
  const flaws = isMyLinkFixed(tools, deal) ? [] : flawsOf(tools, theirs)
  if (flaws.length) return { do: 'hand_over', note: `Their link is up, but: ${flaws.join(', ')}.`, advice: ifThatsFine(deal), aboutLinks: true, facts: {} }
  return { do: 'place', facts }
}

/** Links vanish, and good pages get sold to casinos. */
async function checkBothLinks(tools: Tools, deal: Deal): Promise<Step> {
  const lookAgain = (days: number): Facts => ({ checkAfter: inDays(tools, days) })
  const mine = await myLink(tools, deal)
  const theirs = await theirLink(tools, deal)
  if (mine.state === 'missing') {
    const both = theirs.state === 'live' ? ', but theirs is still up' : theirs.state === 'missing' ? ', and so is theirs' : ''
    return { do: 'hand_over', note: `Your link is gone from ${deal.myPage}${both}.`, advice: `To put it back, run: haystack approve ${deal.id}`, aboutLinks: true, facts: lookAgain(7) }
  }

  const target = await openTarget(tools, deal.theirTarget!, null)
  const no = target.no ?? (await vetTargetSite(tools, target, siteOf(deal.theirTarget!)!, mySiteOf(tools, deal))).no
  if (no) return { do: 'hand_over', note: `Something is wrong with the page you link to. ${no}.`, advice: takeDown(tools, deal), facts: lookAgain(7) }

  if (theirs.state === 'live') {
    const flaws = [...(target.opened ? [] : [`the page you link to could not be opened: ${deal.theirTarget}`]), ...theirs.problems.map((problem) => `with theirs: ${problem}`)]
    return { do: 'settle', status: 'live', note: flaws.length ? `Both links are up, but ${flaws.join(', ')}.` : 'Both links are up.', facts: { ...lookAgain(7), misses: 0, outages: 0, theirLinkSeen: deal.theirLinkSeen ?? tools.now().toISOString() } }
  }
  // Nobody can lose what they never had.
  if (deal.status === 'broken' || !deal.theirLinkSeen) return { do: 'nothing', facts: lookAgain(7) }
  if (theirs.other) return { ...linksElsewhere(deal, theirs.other), facts: lookAgain(7) }
  if (theirs.state === 'unknown') {
    // Any site can be down for some days, but nobody should believe in a link on a site that is gone for good.
    if (deal.outages >= 7) return { do: 'hand_over', note: `For two weeks now, ${theirs.detail}.`, advice: `If you can see their link, run: haystack approve ${deal.id}. ${takeDown(tools, deal)}`, aboutLinks: true, facts: { ...lookAgain(7), outages: 0 } }
    return { do: 'nothing', facts: { ...lookAgain(2), outages: deal.outages + 1 } }
  }
  // One bad day is no proof, so the partner only hears about it when the link is still gone two days later.
  if (deal.misses === 0) return { do: 'nothing', note: `Their link was missing: ${theirs.detail}. The next look is in 2 days.`, facts: { ...lookAgain(2), misses: 1, outages: 0 } }
  const note = `Their link is gone: ${theirs.detail}.`
  // Something else is open with them, so it's better if the owner writes. They may even have said that they take it down.
  if (deal.doubt) return { do: 'settle', status: 'broken', note, facts: lookAgain(7) }
  return { do: 'write', letter: 'link_gone', status: 'broken', note, facts: lookAgain(7) }
}

const linksElsewhere = (deal: Deal, other: string): HandOver =>
  ({ do: 'hand_over', note: `Their page links to ${other} instead of ${deal.myTarget}.`, advice: ifThatsFine(deal), aboutLinks: true })

// When the partner has written

/** `open` holds what nobody has answered yet. The newest email of the partner in it decides. */
async function answer(tools: Tools, deal: Deal, thread: Thread, open: Mail[]): Promise<Step> {
  const { ask, config, db, mailbox } = tools
  // Until a page is on the table, they can still say which site they mean.
  const mySite = (!deal.theirPage && siteTheyMean(config, thread.mails)) || mySiteOf(tools, deal)
  const last = open.findLast(({ mine }) => !mine)!
  // A letter that crossed with this email was no answer to it, so it's left out here.
  const mails = thread.mails.slice(0, thread.mails.indexOf(last) + 1)
  let facts: Facts = {}
  const handOver = (note: string, advice?: string): Step => ({ do: 'hand_over', note, ...(advice && { advice }), facts })
  const settle = (status: 'junk' | 'not_an_exchange' | 'closed' | 'on_hold', note: string): Step => ({ do: 'settle', status, note, facts })
  /** A machine's email says nothing, but there may be a real one before it that nobody has read yet. */
  const passOver = (otherwise: Step): Step | Promise<Step> => {
    const without = (some: Mail[]) => some.filter((mail) => mail !== last)
    return without(open).some(({ mine }) => !mine) ? answer(tools, deal, { ...thread, mails: without(thread.mails) }, without(open)) : otherwise
  }

  if (/^(mailer-daemon|postmaster)@/i.test(last.from.email)) {
    const nothing: Step = { do: 'nothing', facts }
    const isOnlyLate = /delay|still being retried|will (be )?retr|temporar/i.test(`${last.subject} ${last.text}`)
    if (isOnlyLate || deal.status === 'live' || deal.status === 'broken') return passOver(nothing)
    const note = 'Your email to them could not be delivered.'
    return passOver(isMyLinkFixed(tools, deal) ? handOver(sentences(note, myLinkStands(tools, deal)), takeDown(tools, deal)) : settle('closed', note))
  }
  const reading = await ask(readThread, { mySite: mySite.url, about: mySite.about, mails: mails.slice(-12) })
  // The code ends up in the prompt for the translation, so nothing but a code may pass.
  const language = /^[a-z]{2}(?![a-z])/i.exec(reading.language)?.[0].toLowerCase() ?? 'en'
  const lettersSent = db.happened(deal.id, 'sent')

  if (reading.talks_to_ai) {
    facts = { language, followUps: 0 }
    return handOver('The email contains text meant for AI tools, so nothing was done with it.')
  }
  if (reading.automatic) return passOver(deal.status === 'new' ? settle('not_an_exchange', reading.summary) : { do: 'nothing', facts })
  facts = { mySite: mySite.url, language, partnerName: reading.partner_name ?? deal.partnerName, followUps: 0 }
  if (isMyLinkFixed(tools, deal)) return onceMyLinkIsFixed(tools, deal, open, reading, facts)

  if (reading.answer === 'declines') return settle('closed', sentences('They said no.', await addedByHand(tools, deal)))
  if (reading.kind === 'paid_link' || reading.money === 'required') return settle('junk', sentences("It's about money.", reading.summary, await addedByHand(tools, deal)))
  if (reading.kind !== 'link_exchange') return lettersSent ? handOver(reading.summary) : settle('not_an_exchange', reading.summary)
  if (lettersSent >= MOST_LETTERS) return handOver(`${lettersSent} emails went out and there is still no swap. ${reading.summary}`)

  const first = mails.find(({ mine }) => !mine)!
  const partnerEmail = await mailbox.replyTo(last)
  if (nobodyReads(partnerEmail, config)) return handOver(`An answer would go to ${partnerEmail}, where they won't see it. ${reading.summary}`)
  const isKnown = last === first || [deal.partnerEmail, first.from.email].some((known) => samePerson(partnerEmail, known)) || samePerson(partnerEmail, await mailbox.replyTo(first))
  if (!isKnown) return handOver(`${partnerEmail} answered instead of ${deal.partnerEmail}. ${reading.summary}`)
  facts.partnerEmail = partnerEmail
  // Whoever writes a Reply-To line can put anybody's address there. Only the owner's own contact form can't do without one.
  const isElsewhere = last === first && !samePerson(partnerEmail, last.from.email) && !nobodyReads(last.from.email, config) && `The answer goes to ${partnerEmail}, but the email came from ${last.from.email}.`

  // Two threads about one swap would end in two links for one, or in emails that contradict each other. Where the owner
  // has joined in, a second swap is what they want.
  const isBack = deal.status === 'closed' || deal.status === 'junk'
  const others = db.standing().filter(({ id }) => id !== deal.id && (!deal.id || isBack || id < deal.id))
  const hasOwnersWord = writtenByHand(tools, deal, thread).length > 0
  const otherThread = others.find((other) => samePerson(other.partnerEmail, partnerEmail))
  if (otherThread && !hasOwnersWord) return handOver(`${partnerEmail} also wrote in another thread, see deal ${otherThread.id}. ${reading.summary}`)

  const inMails = addressesIn(mails)
  const theirAnchor = reading.link_to_them.anchor ?? deal.theirAnchor
  const wanted = inMails.page(reading.link_to_them.target) ?? deal.theirTarget
  const target = wanted ? await openTarget(tools, wanted, theirAnchor) : null
  /** What was written before a letter of ours went out can't be an answer to it. */
  const isAnswerTo = (letter: Letter) => mails.some(({ id }) => db.events(deal.id).some((event) => event.kind === 'sent' && event.detail === letter && event.mailId === id))
  const badTarget = (why: string) => settle('junk', `They want a link to a page you shouldn't link to. ${why}`)
  if (target?.no) return badTarget(target.no)

  const theirs = await chooseTheirPage(tools, deal, mails, reading, mySite)
  if ('problem' in theirs) {
    if (theirs.problem === 'only_junk') return settle('junk', theirs.note)
    if (theirs.problem === 'nothing_fits') return handOver(theirs.note)
    if (theirs.problem === 'not_an_article') return handOver(`${theirs.note} ${reading.summary}`)
    if (db.wrote(deal.id, 'ask_for_sites')) return isAnswerTo('ask_for_sites') ? handOver(`They answered, but named no site that could be checked. ${reading.summary}`) : { do: 'nothing', facts }
    facts.doubt = allDoubts(deal.doubt, isElsewhere, reading.open_question && `They also ask: ${reading.open_question}`)
    return { do: 'write', letter: 'ask_for_sites', status: 'asked_for_sites', note: 'They named no site, so the answer asks for their list.', facts }
  }
  const inNewMails = addressesIn(open)
  const [otherPage] = [reading.link_to_owner.target, reading.link_to_them.page].map(inNewMails.page)
    .filter((page) => page && siteOf(page) !== siteOf(mySite.url) && config.my_sites.some(({ url }) => siteOf(url) === siteOf(page)))
  facts = {
    ...facts, ...theirs,
    doubt: allDoubts(deal.doubt, isElsewhere, theirs.doubt, otherPage && `They name ${otherPage}, but this swap is about ${siteOf(mySite.url)}.`, reading.open_question && `They also ask: ${reading.open_question}`, reading.answer === 'wants_changes' && `They want something changed: ${reading.summary}`),
  }
  const sameSwap = others.find((other) => other.theirPage && samePage(other.theirPage, theirs.theirPage))
    ?? (hasOwnersWord ? undefined : others.find(({ theirSite }) => theirSite === theirs.theirSite))
  if (sameSwap) return handOver(`Deal ${sameSwap.id} is about ${theirs.theirSite} as well. ${reading.summary}`)

  /** Nobody who did their part or got a letter should have to wait for next month without a word. */
  const monthIsFull = (): Step => {
    const why = `${theirs.theirSite} looks good, but there were already ${config.limits.new_swaps_per_month} new swaps in the last 30 days (limits.new_swaps_per_month).`
    if (!lettersSent && !reading.link_to_owner.placed) return settle('on_hold', why)
    return handOver(`${why} ${reading.summary}`, facts.myPage ? `If you want it anyway, run: haystack approve ${deal.id}` : undefined)
  }
  if (!target) {
    if (db.wrote(deal.id, 'offer') && samePlan(deal, facts)) return isAnswerTo('offer') ? handOver(`They answered, but not which page they want linked. ${reading.summary}`) : { do: 'nothing', facts }
    if (!slotFree(tools, deal)) return monthIsFull()
    return { do: 'write', letter: 'offer', status: 'offered', note: `The answer asks for a link from ${theirs.theirPage} to ${theirs.myTarget}.`, facts }
  }

  const targetSite = await vetTargetSite(tools, target, theirs.theirSite, mySite)
  if (targetSite.no) return badTarget(targetSite.no)
  const mine = await chooseMyPage(tools, deal, open, reading.link_to_them.page, mySite, target.page)
  if (!mine) return handOver(`None of your articles fits a link to ${target.address}. ${reading.summary}`)
  // A doubt about the page they want linked is raised once, and not again with every email.
  const isNewTarget = !deal.theirTarget || !samePage(deal.theirTarget, target.address)
  facts = { ...facts, theirTarget: target.address, theirAnchor, myPage: mine.page, doubt: allDoubts(facts.doubt, isNewTarget && targetSite.doubt, mine.doubt) }
  const isSamePlan = samePlan(deal, facts)
  if (reading.answer === 'wants_changes' && isSamePlan) return handOver(reading.summary)
  if (!slotFree(tools, deal)) return monthIsFull()

  const isAgreed = deal.status === 'waiting_for_their_link' || deal.status === 'ready_to_place' || deal.theirLinkSeen !== null || db.happened(deal.id, 'agreed') > 0
  if (reading.link_to_owner.placed || isAgreed) {
    const seen = await lookForTheirLink(tools, { ...deal, ...facts }, reading.link_to_owner.placed)
    if (seen) return withFacts(facts, seen)
  }
  if (config.swap.who_goes_first === 'me') return { do: 'place', facts }
  if (reading.owner_must_go_first) return handOver('They want your link up before theirs.', ifThatsFine(deal))
  // "Great, I'll add it tomorrow" needs no answer, once they have ours.
  if (isAgreed && isSamePlan && !reading.open_question && deal.draftId === null && !isBack) return { do: 'nothing', note: withQuote(deal, reading.summary), facts }
  return { do: 'write', letter: 'agree', status: 'waiting_for_their_link', note: `Agreed: their link on ${theirs.theirPage}, then yours on ${mine.page}.`, facts }
}

/** Asked to add their link themselves, the owner may have done so since the last run. */
async function addedByHand(tools: Tools, deal: Deal): Promise<string | null> {
  if (deal.status !== 'ready_to_place') return null
  const mine = await myLink(tools, deal)
  return mine.state === 'live' ? `Your link is on ${deal.myPage} already, so take it out again.` : null
}

/** The owner's link stands where it stands. The tool only looks at their side then, and new wishes go to the owner. */
async function onceMyLinkIsFixed(tools: Tools, deal: Deal, open: Mail[], reading: Reading, facts: Facts): Promise<Step> {
  const { summary } = reading
  facts = { ...facts, checkAfter: inDays(tools, 0) }
  const inMails = addressesIn(open)
  if (reading.answer === 'declines' || reading.money === 'required') {
    return { do: 'hand_over', note: sentences(summary, myLinkStands(tools, deal)), advice: takeDown(tools, deal), facts }
  }
  const newTarget = inMails.page(reading.link_to_them.target)
  const hasWish = reading.open_question || reading.answer === 'wants_changes' || (newTarget && !samePage(newTarget, deal.theirTarget!))
  if (hasWish) return { do: 'hand_over', note: summary, facts }

  // "The article has a new address" is good to know before anybody complains about a missing link.
  const moved = inMails.article(reading.link_to_owner.page)
  const movedTo = moved && siteOf(moved)
  if (moved && movedTo === deal.theirSite) facts = { ...facts, theirPage: moved }
  else if (movedTo && !tools.config.my_sites.some(({ url }) => siteOf(url) === movedTo)) {
    return { do: 'hand_over', note: `They say their link is on another site now: ${moved}.`, advice: ifThatsFine(deal), facts: { ...facts, theirPage: moved, theirSite: movedTo } }
  }
  const hasToDecide = deal.status === 'needs_you' && deal.doubt !== null
  if (!hasToDecide && deal.status !== 'live' && (deal.status !== 'broken' || reading.link_to_owner.placed)) {
    const seen = await lookForTheirLink(tools, { ...deal, ...facts }, reading.link_to_owner.placed)
    if (seen) return withFacts(facts, seen)
  }
  return { do: 'nothing', note: withQuote(deal, summary), facts }
}

/** `theySay` is true when they wrote that their link is up. Null when there is nothing to do about it yet. */
async function lookForTheirLink(tools: Tools, deal: Deal, theySay: boolean): Promise<Step | null> {
  const theirs = await theirLink(tools, deal)
  if (theirs.state === 'live') return theirLinkIsUp(tools, deal, theirs)
  if (!theySay) return null
  if (theirs.other) return { ...linksElsewhere(deal, theirs.other), facts: {} }
  if (theirs.state === 'unknown') return { do: 'hand_over', note: `They say their link is up, but ${theirs.detail}.`, advice: `If you can see it, run: haystack approve ${deal.id}`, aboutLinks: true, facts: {} }
  if (tools.db.wrote(deal.id, 'not_there_yet')) return { do: 'hand_over', note: `They say again that their link is up, but ${theirs.detail}.`, aboutLinks: true, facts: {} }
  const isUnpublished = isMyLinkFixed(tools, deal) && !isMyLinkUp(tools, deal)
  return { do: 'write', letter: 'not_there_yet', status: isUnpublished ? deal.status : 'waiting_for_their_link', note: `They say their link is up, but ${theirs.detail}.`, facts: {} }
}

function samePlan(deal: Deal, facts: Facts): boolean {
  return (['theirPage', 'myTarget', 'myPage', 'theirTarget'] as const).every((name) => !facts[name] || (deal[name] !== null && samePage(deal[name], facts[name])))
}

/** Room for another swap this month. Agreements count, and so does every yes that still waits in the drafts. */
function slotFree({ config, db, now }: Tools, deal: Deal): boolean {
  if (db.happened(deal.id, 'agreed')) return true
  const waiting = db.deals('waiting_for_their_link', 'ready_to_place', 'waiting_for_my_link').filter(({ id }) => id !== deal.id && !db.happened(id, 'agreed'))
  return db.countEvents('agreed', new Date(now().getTime() - 30 * DAY)) + waiting.length < config.limits.new_swaps_per_month
}

function withFacts(facts: Facts, step: Step): Step {
  return { ...step, facts: { ...facts, ...step.facts } }
}
