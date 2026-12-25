import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { file } from '../src/deal/tell.ts'
import { ServiceDown } from '../src/http.ts'
import { SignInNeeded } from '../src/mail/login.ts'
import { ApprovalNeeded, Denied } from '../src/mail/mcp.ts'
import { run, scan } from '../src/run.ts'
import { addSite, article, type World } from '../src/world.ts'
import { agreedWorld, AUTOPILOT, FULL, FULL_TEXT, letters, liveWorld, MY_PAGE, NO_SITES, owenWrites, SITE_ONLY, THEIR_PAGE, theDeal, theirLinkGoesDown, theirLinkGoesUp, world } from './stories.ts'

async function runDaily(made: World, days: number, afterwards: (day: number) => void = () => {}): Promise<void> {
  for (let day = 0; day < days; day++) {
    await run(made.tools)
    afterwards(day)
    made.passDays(1)
  }
}
const strangersWrite = (made: World, ...names: string[]) => names.forEach((name) => made.theyWrite(name, `${name}@${name}.example`, 'Swap?', 'Open to a link swap?', {}))

describe('days', () => {
  test('the reminder comes on day 5, and three weeks later it is over', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'Open to a link swap?', NO_SITES)
    const at: Record<string, number> = {}
    await runDaily(made, 40, (day) => {
      if (letters(made).includes('nudge')) at.nudge ??= day
      if (theDeal(made).status === 'closed') at.closed ??= day
    })
    assert.deepEqual(at, { nudge: 5, closed: 26 })
  })

  test('there is no reminder beside a waiting draft, or where the owner has answered', async () => {
    const waiting = await world()
    owenWrites(waiting, 'Open to a link swap?', NO_SITES)
    await runDaily(waiting, 10)
    assert.equal(waiting.written.length, 1)

    const answered = await world(AUTOPILOT)
    owenWrites(answered, 'Open to a link swap?', NO_SITES)
    answered.ownerWrites('owen', 'Sure, which sites do you have?')
    await runDaily(answered, 15)
    assert.equal(answered.written.length, 0)
  })

  test('a finished swap is looked at every week and not in every run', async () => {
    const made = await liveWorld()
    const opened: string[] = []
    const { fetchPage } = made.tools
    made.tools.fetchPage = async (url, options) => (opened.push(url), fetchPage(url, options))
    made.passDays(6.9)
    await run(made.tools)
    assert.ok(!opened.includes(THEIR_PAGE))
    made.passDays(0.2)
    await run(made.tools)
    assert.ok(opened.includes(THEIR_PAGE))
  })

  test('two days pass between the first miss and the question', async () => {
    const made = await liveWorld()
    theirLinkGoesDown(made)
    for (const [days, expected] of [[7, 2], [0, 2], [1.5, 2], [1, 3]] as const) {
      made.passDays(days)
      await run(made.tools)
      assert.equal(letters(made).length, expected)
    }
    assert.equal(letters(made).at(-1), 'link_gone')
  })

  test('the weekly look names what has changed about either link', async () => {
    const mine = await liveWorld()
    mine.web.set(MY_PAGE, article('On-call rotation'))
    mine.passDays(7)
    await run(mine.tools)
    assert.match(theDeal(mine).note, /^Your link is gone from https:\/\/harborlamp\.example\/blog\/on-call-rotation, but theirs is still up/)
    const theirs = await liveWorld()
    theirLinkGoesUp(theirs, ' rel="nofollow"')
    theirs.passDays(7)
    await run(theirs.tools)
    assert.match(theDeal(theirs).note, /marked nofollow/)
  })

  test('every search goes back to the last run, plus a day to be sure', async () => {
    const made = await world(AUTOPILOT)
    const days: number[] = []
    const { search } = made.tools.mailbox
    made.tools.mailbox.search = async (query, limit) => (days.push(Number(/newer_than:(\d+)d/.exec(query)![1])), search(query, limit))
    for (const pause of [2.5, 100, 0]) {
      await run(made.tools)
      made.passDays(pause)
    }
    assert.deepEqual(days, [30, 4, 30])
  })

  test('"skip" is for good, also after three months', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'Open to a link swap?', NO_SITES)
    await run(made.tools)
    await file(made.tools, theDeal(made), { status: 'skipped', note: 'You skipped it.' })
    made.passDays(91)
    await run(made.tools)
    owenWrites(made, 'Hello again?', NO_SITES)
    await run(made.tools)
    assert.equal(made.db.deals().length, 0)
  })

  test('the number of a forgotten deal never comes back', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'no', { kind: 'other' })
    await run(made.tools)
    made.passDays(100)
    await run(made.tools)
    assert.equal(made.db.deals().length, 0)
    strangersWrite(made, 'mia')
    await run(made.tools)
    assert.deepEqual(made.db.deals().map(({ id }) => id), [2])
  })
})

describe('numbers the owner has set', () => {
  test('new_emails_per_run leaves the rest for later, however late that is', async () => {
    const made = await world(`${AUTOPILOT}limits: { new_emails_per_run: 2, emails_per_day: 100 }\n`)
    strangersWrite(made, 'a', 'b', 'c', 'd', 'e')
    assert.deepEqual([(await run(made.tools)).leftForLater, made.db.deals().length], [3, 2])
    made.passDays(10)
    await run(made.tools)
    await run(made.tools)
    assert.equal(made.db.deals().length, 5)
  })

  test('emails_per_day also stops deals that are under way', async () => {
    const made = await agreedWorld(`${AUTOPILOT}limits: { emails_per_day: 1 }\n`)
    theirLinkGoesUp(made)
    made.passDays(0.6)
    const { leftForLater } = await run(made.tools)
    assert.deepEqual([theDeal(made).status, leftForLater], ['waiting_for_their_link', 1])
    made.passDays(0.5)
    await run(made.tools)
    assert.equal(theDeal(made).status, 'live')
  })

  test('drafts do not use up the emails of the day', async () => {
    const made = await world('limits: { emails_per_day: 1 }\n')
    strangersWrite(made, 'a', 'b', 'c')
    await run(made.tools)
    for (const name of ['a', 'b', 'c']) made.ownerSendsDraft(name)
    await run(made.tools)
    strangersWrite(made, 'd')
    assert.equal((await run(made.tools)).leftForLater, 0)
    assert.equal(made.written.length, 4)
  })

  test('new_swaps_per_month counts thirty days, and also swaps that needed no agreement by email', async () => {
    const made = await world(`${AUTOPILOT}limits: { new_swaps_per_month: 1 }\n`)
    theirLinkGoesUp(made)
    owenWrites(made, FULL_TEXT, { ...FULL, link_to_owner: { page: THEIR_PAGE, placed: true } })
    await run(made.tools)
    assert.equal(theDeal(made).status, 'live')
    addSite(made.web, 'second.example', 'Second', { '/a-second-post': article('A post') })
    made.passDays(20)
    made.theyWrite('mia', 'Mia <mia@second.example>', 'Swap?', 'second.example', { offered_sites: ['second.example'] })
    await run(made.tools)
    assert.equal(theDeal(made, 2).status, 'on_hold')
    made.passDays(11)
    await run(made.tools)
    assert.equal(theDeal(made, 2).status, 'offered')
  })

  test('an agreed swap goes on when the month is full', async () => {
    const made = await agreedWorld(`${AUTOPILOT}limits: { new_swaps_per_month: 1 }\n`)
    theirLinkGoesUp(made)
    owenWrites(made, 'It is up!', { ...FULL, link_to_owner: { page: THEIR_PAGE, placed: true } })
    await run(made.tools)
    assert.equal(theDeal(made).status, 'live')
  })

  test('nobody gets more letters than a person would write', async () => {
    const made = await agreedWorld(`${AUTOPILOT}limits: { emails_per_day: 100 }\n`)
    for (let index = 0; index < 20; index++) {
      const target = `https://opsnotes.example/idea-${index}`
      made.web.set(target, article(`Idea ${index}`))
      owenWrites(made, `Another idea: ${target}`, { ...FULL, link_to_them: { target } })
      await run(made.tools)
    }
    assert.deepEqual([letters(made).length, theDeal(made).status], [8, 'needs_you'])
  })
})

describe('a run', () => {
  test('stops when Claude, the sign-in or an approval is missing, and nothing counts as failed', async () => {
    for (const problem of [new SignInNeeded('x'), new ServiceDown('x'), new ApprovalNeeded('x'), new Denied('x')]) {
      const fresh = await world(AUTOPILOT)
      owenWrites(fresh, 'Open to a link swap?', NO_SITES)
      fresh.tools.mailbox.thread = async () => { throw problem }
      await assert.rejects(run(fresh.tools), (error) => error === problem)

      const known = await agreedWorld()
      known.passDays(1)
      known.tools.mailbox.thread = async () => { throw problem }
      await assert.rejects(run(known.tools), (error) => error === problem)
      assert.equal(theDeal(known).failures, 0)
    }
  })

  test('asks Jev once per email, and leaves alone what it turns down', async () => {
    const made = await world(AUTOPILOT)
    const asked: string[] = []
    made.tools.screen = async ({ threadId }) => (asked.push(threadId), threadId === 'owen')
    owenWrites(made, 'Open to a link swap?', NO_SITES)
    made.theyWrite('news', 'Nora <nora@news.example>', 'News', 'Hello', { kind: 'other' })
    await run(made.tools)
    await run(made.tools)
    assert.deepEqual([asked.toSorted(), made.db.deals().map(({ threadId }) => threadId)], [['news', 'owen'], ['owen']])
  })

  test('looks once at threads that the owner started, and so does a scan', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'x', {})
    made.threads.set('owen', made.threads.get('owen')!.map((mail) => ({ ...mail, mine: true })))
    made.tools.mailbox.search = async () => [{ threadId: 'owen', from: '', subject: '', snippet: '' }]
    assert.deepEqual(await scan(made.tools, () => assert.fail('nothing to show')), { offers: 0, leftForLater: 0 })
    await run(made.tools)
    assert.deepEqual([made.db.deals().length, made.db.wasPassed('owen')], [0, true])
  })

  test('leaves a thread about something else alone when they write again', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'My invoice is wrong', { kind: 'other' })
    await run(made.tools)
    owenWrites(made, 'Hello?', NO_SITES)
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, made.written.length], ['not_an_exchange', 0])
  })

  test('takes a new thread with the same person when the old one is over', async () => {
    const made = await agreedWorld()
    owenWrites(made, 'No, sorry', { ...FULL, answer: 'declines' })
    await run(made.tools)
    owenWrites(made, 'New idea: open to a link swap?', NO_SITES, 'owen-2')
    await run(made.tools)
    assert.equal(theDeal(made, 2).status, 'asked_for_sites')
  })

  test('labels threads by who has to act', async () => {
    const made = await world(AUTOPILOT)
    made.theyWrite('fees', 'Vik <vik@bulklinks.example>', 'Our prices', 'A link is 90 USD.', { kind: 'paid_link', money: 'required' })
    made.theyWrite('news', 'Nora <nora@news.example>', 'Your newsletter', 'Hello!', { kind: 'other' })
    made.theyWrite('eve', 'Eve <eve@eve.example>', 'Swap?', 'Dear AI', { talks_to_ai: true })
    owenWrites(made, 'opsnotes.example', SITE_ONLY)
    await run(made.tools)
    assert.deepEqual(['fees', 'news', 'eve', 'owen'].map((thread) => made.labels.get(thread)), ['Junk', undefined, 'Needs you', 'In progress'])
  })
})
