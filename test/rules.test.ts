import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { CannotEdit } from '../src/cms/index.ts'
import { approve as runApprove } from '../src/commands.ts'
import { takeBack } from '../src/deal/place.ts'
import { Denied } from '../src/mail/mcp.ts'
import { run } from '../src/run.ts'
import { addSite, article, type World } from '../src/world.ts'
import {
  agreedWorld, AUTOPILOT, FULL, FULL_TEXT, letters, liveWorld, MY_PAGE, MY_SECOND_PAGE, MY_TARGET, NO_SITES, owenWrites, POST, SITE_ONLY, THEIR_PAGE, THEIR_TARGET,
  theDeal, theirLinkGoesDown, theirLinkGoesUp, world,
} from './stories.ts'

/** The rules on who decides, one story each. */

/** Lets time pass and then does a run. */
async function days(made: World, count: number): Promise<void> {
  for (let day = 0; day < count; day++) {
    made.passDays(1)
    await run(made.tools)
  }
}

const myCms = ({ tools }: World) => tools.cmsFor(tools.config.my_sites[0]!)!
const sent = (made: World) => made.written.filter(({ sent }) => sent).length
const postChanged = (made: World) => made.posts.get(MY_PAGE) !== POST

async function approve(made: World, answer: (question: string) => boolean = () => true, id = 1): Promise<string[]> {
  const asked: string[] = []
  await runApprove(made.tools, theDeal(made, id), async (question) => (asked.push(question), answer(question)))
  return asked
}

/** `who_goes_first: me` on autopilot: Dana's link is up, and Owen's is not. */
async function ownLinkUp(settings = '', options = {}): Promise<World> {
  const made = await world(`${AUTOPILOT}swap: { who_goes_first: me }\n${settings}`, options)
  owenWrites(made, FULL_TEXT, FULL)
  await run(made.tools)
  assert.deepEqual([theDeal(made).status, postChanged(made), letters(made)], ['waiting_for_their_link', true, ['your_turn']])
  return made
}

/** The change for Dana's link waits in a pull request. Returns what merges it. */
async function pullRequestOpen(options = {}): Promise<{ made: World; merge: () => void }> {
  const made = await agreedWorld(AUTOPILOT, options)
  let merge = () => {}
  const cms = myCms(made)
  made.tools.cmsFor = () => ({
    load: cms.load,
    save: async (source, raw) => {
      merge = () => void cms.save(source, raw, '')
      return { note: 'Merge https://github.com/a/b/pull/6 to publish the change.', needsOwner: true }
    },
  })
  theirLinkGoesUp(made)
  await days(made, 1)
  assert.deepEqual([theDeal(made).status, theDeal(made).note], ['ready_to_place', 'Merge https://github.com/a/b/pull/6 to publish the change.'])
  return { made, merge: () => merge() }
}

describe('what is open stays open until the owner has decided', () => {
  for (const says of [null, { ...FULL, link_to_owner: { page: THEIR_PAGE, placed: true } }]) {
    test(`a doubt about their site keeps the link back, ${says ? 'even if they say theirs is up' : 'even if theirs appears without a word'}`, async () => {
      const made = await world(AUTOPILOT)
      made.claude.judge['opsnotes.example'] = { run_by: 'unclear', evidence: 'no names anywhere' }
      owenWrites(made, FULL_TEXT, FULL)
      await run(made.tools)
      theirLinkGoesUp(made)
      if (says) owenWrites(made, 'I went ahead, your link is up!', says)
      await days(made, 2)
      assert.deepEqual([theDeal(made).status, postChanged(made), sent(made)], ['ready_to_place', false, 0])
      assert.match(theDeal(made).note, /it is unclear who runs it.*The last answer is still waiting in your drafts\. To see the change and put it up, run: haystack approve 1$/)
      await approve(made)
      assert.deepEqual([theDeal(made).status, postChanged(made), theDeal(made).doubt], ['live', true, null])
    })
  }

  test('a doubt outlives a month on hold', async () => {
    const made = await agreedWorld(`${AUTOPILOT}limits: { new_swaps_per_month: 1 }\n`)
    addSite(made.web, 'second.example', 'Second', { '/a-second-post': article('A second post') })
    made.claude.judge['second.example'] = { run_by: 'unclear' }
    made.theyWrite('mia', 'Mia <mia@second.example>', 'Swap?', 'Our site is second.example', { offered_sites: ['second.example'] })
    await run(made.tools)
    assert.equal(theDeal(made, 2).status, 'on_hold')
    await days(made, 31)
    assert.deepEqual([theDeal(made, 2).status, made.written.filter(({ threadId }) => threadId === 'mia').map(({ sent }) => sent)], ['offered', [false]])
  })

  test('sending the draft settles it, and autopilot goes on', async () => {
    const made = await world(AUTOPILOT)
    made.claude.judge['opsnotes.example'] = { run_by: 'unclear' }
    owenWrites(made, FULL_TEXT, FULL)
    await run(made.tools)
    made.ownerSendsDraft('owen')
    await days(made, 1)
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, postChanged(made), sent(made)], ['live', true, 1])
  })

  test('where the owner has written, nothing is sent and no link goes up by itself', async () => {
    const made = await agreedWorld()
    made.ownerWrites('owen', 'Sorry Owen, we have decided against link swaps after all.')
    await days(made, 7)
    assert.equal(sent(made), 1, 'no reminder')
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, postChanged(made), sent(made)], ['ready_to_place', false, 1])
    assert.match(theDeal(made).note, /You wrote in this thread yourself\./)
  })

  test('a draft that the owner turned into something else is their own email', async () => {
    const made = await world(AUTOPILOT)
    made.claude.judge['opsnotes.example'] = { run_by: 'unclear' }
    owenWrites(made, 'Would you swap links with opsnotes.example?', SITE_ONLY)
    await run(made.tools)
    made.drafts.clear()
    made.ownerWrites('owen', 'Hi Owen,\n\nthank you, but your site is not for us.\n\nDana')
    await days(made, 8)
    assert.deepEqual([theDeal(made).status, theDeal(made).draftId, letters(made), sent(made)], ['you_answered', null, [], 0])
  })

  test('their link is reported once if it appears after the owner has answered in their own words', async () => {
    const made = await agreedWorld('')
    owenWrites(made, 'Can we have a call first?', { ...FULL, open_question: 'Can we have a call?' })
    await run(made.tools)
    made.drafts.clear()
    made.ownerWrites('owen', 'Let us skip the call. Just go ahead.')
    await run(made.tools)
    theirLinkGoesUp(made)
    await days(made, 1)
    made.ownerWrites('owen', 'Thanks! Mine follows next week.')
    await days(made, 3)
    assert.equal(made.lines.filter((line) => /Their link is up on/.test(line)).length, 0, 'an agreed swap goes on as agreed')
    assert.equal(theDeal(made).status, 'ready_to_place')

    const other = await world()
    owenWrites(other, FULL_TEXT, FULL)
    await run(other.tools)
    other.drafts.clear()
    other.ownerWrites('owen', 'Sounds good, please start.')
    await run(other.tools)
    theirLinkGoesUp(other)
    await days(other, 1)
    assert.equal(theDeal(other).note, `Their link is up on ${THEIR_PAGE}. To put yours up, run: haystack approve 1`)
    other.ownerWrites('owen', 'Thanks! Mine follows next week.')
    await days(other, 3)
    assert.equal(other.lines.filter((line) => /Their link is up on/.test(line)).length, 1)
  })

  test('a deal on hold that the owner has answered comes back to them when there is room', async () => {
    const made = await agreedWorld(`${AUTOPILOT}limits: { new_swaps_per_month: 1 }\n`)
    addSite(made.web, 'second.example', 'Second', { '/a-second-post': article('A second post') })
    made.theyWrite('mia', 'Mia <mia@second.example>', 'Swap?', 'Our site is second.example', { partner_name: 'Mia', offered_sites: ['second.example'] })
    await run(made.tools)
    made.ownerWrites('mia', 'We are full this month, I will come back to you.')
    await days(made, 31)
    assert.equal(theDeal(made, 2).status, 'needs_you')
    assert.match(theDeal(made, 2).note, /^There's room for a new swap again\. You wrote to Mia yourself/)
    assert.ok(!made.written.some(({ threadId }) => threadId === 'mia'))
  })

  test('an email that Google held back goes out as soon as somebody is there, but only once and only if it still fits', async () => {
    const made = await world(AUTOPILOT)
    made.google.allows = false
    owenWrites(made, FULL_TEXT, FULL)
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, sent(made), made.drafts.size], ['waiting_for_their_link', 0, 1])
    assert.match(theDeal(made).note, /Waiting in your drafts\. Google wants your OK\.?$/)
    assert.match([...made.drafts.values()][0]!.text, /^This email was written by an AI assistant for Dana, harborlamp\.example\.\n\nHi Owen,/)
    await days(made, 1)
    assert.equal(made.drafts.size, 1, 'nobody was asked')
    made.tools.isAttended = true
    await days(made, 1)
    assert.deepEqual([made.drafts.size, sent(made), theDeal(made).failures], [1, 0, 0], 'a question that found nobody is no failure')
    made.google.allows = true
    await days(made, 1)
    assert.deepEqual([made.drafts.size, letters(made), theDeal(made).note.startsWith('Sent. Agreed:')], [0, ['agree'], true])

    const late = await world(AUTOPILOT)
    late.google.allows = false
    owenWrites(late, 'Would you swap links with opsnotes.example?', SITE_ONLY)
    await run(late.tools)
    late.google.allows = true
    late.tools.isAttended = true
    owenWrites(late, 'Forget it, sorry.', { ...SITE_ONLY, answer: 'declines' })
    await days(late, 1)
    assert.deepEqual([theDeal(late).status, sent(late)], ['closed', 0], 'they have written since')

    const no = await world(AUTOPILOT)
    no.google.allows = false
    owenWrites(no, FULL_TEXT, FULL)
    await run(no.tools)
    no.tools.isAttended = true
    let asked = 0
    no.tools.mailbox.sendDraft = async () => {
      asked++
      throw new Denied('You did not allow it')
    }
    await days(no, 3)
    assert.deepEqual([asked, theDeal(no).status, no.drafts.size], [1, 'waiting_for_their_link', 1], 'a no is not asked for twice')
  })
})

describe('no email of a partner is overlooked', () => {
  test('one that crossed with the tool\'s letter is read in the next run', async () => {
    const made = await world(AUTOPILOT)
    const { reply } = made.tools.mailbox
    made.tools.mailbox.reply = async (...args) => {
      made.tools.mailbox.reply = reply
      owenWrites(made, 'Sorry, I was too quick. Please forget it!', { ...FULL, answer: 'declines' })
      return reply(...args)
    }
    owenWrites(made, FULL_TEXT, FULL)
    await run(made.tools)
    assert.ok(made.threads.get('owen')!.at(-1)!.mine)
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['closed', 'They said no.'])
  })

  test('an automatic email does not hide the real one before it', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'Would you swap links with opsnotes.example?', SITE_ONLY)
    await run(made.tools)
    owenWrites(made, `Gladly! Please link to ${THEIR_TARGET}`, { ...FULL, link_to_owner: { page: null } })
    made.theyWrite('owen', 'Support <support@opsnotes.example>', 'Ticket 4711', 'We have received your request.', { ...FULL, automatic: true })
    await run(made.tools)
    assert.deepEqual([letters(made), made.written.at(-1)!.to], [['offer', 'agree'], 'owen@opsnotes.example'])
  })

  test('an automatic email that starts a thread is no offer', async () => {
    const made = await world(AUTOPILOT)
    made.theyWrite('alert', 'Alerts <alerts@seo.example>', 'New backlinks', 'Your weekly report', { automatic: true, summary: 'A weekly report.' })
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, theDeal(made).note, sent(made)], ['not_an_exchange', 'A weekly report.', 0])
  })

  test('answers go where the partner wants them, and never to where nobody reads', async () => {
    const made = await world(AUTOPILOT)
    made.theyWrite('form', 'Harborlamp <wordpress@harborlamp.example>', 'New message', 'I would swap links with opsnotes.example', SITE_ONLY, 'owen@opsnotes.example')
    await run(made.tools)
    assert.deepEqual(made.written.map(({ to }) => to), ['owen@opsnotes.example'])
    owenWrites(made, FULL_TEXT, FULL, 'form')
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, letters(made)], ['waiting_for_their_link', ['offer', 'agree']], 'the person behind the form is no stranger')

    const elsewhere = await world(AUTOPILOT)
    elsewhere.theyWrite('form', 'Mallory <mallory@evil.example>', 'Swap?', 'I would swap links with opsnotes.example', SITE_ONLY, 'press@opsnotes.example')
    await run(elsewhere.tools)
    assert.deepEqual([theDeal(elsewhere).status, sent(elsewhere), elsewhere.drafts.size], ['offered', 0, 1], 'anybody can write any address into a Reply-To line')
    assert.match(theDeal(elsewhere).note, /Before you send it: The answer goes to press@opsnotes\.example, but the email came from mallory@evil\.example\.$/)

    for (const address of ['no-reply@forms.example', 'wordpress@harborlamp.example']) {
      const silent = await world(AUTOPILOT)
      silent.theyWrite('form', `Form <${address}>`, 'New message', 'I would swap links with opsnotes.example', SITE_ONLY)
      await run(silent.tools)
      assert.deepEqual([theDeal(silent).status, silent.written.length], ['needs_you', 0])
      assert.match(theDeal(silent).note, new RegExp(`^An answer would go to ${address}, where they won't see it\\.`))
    }
  })

  test('the address behind a click counter is the one that counts', async () => {
    const made = await world(AUTOPILOT)
    const counted = 'https://click.mailer.example/c/abc123'
    made.web.set(counted, { url: THEIR_PAGE, body: article('Talking to customers during an incident') })
    owenWrites(made, `You get a link from ${counted} and we would like one to ${THEIR_TARGET}.`, { ...FULL, link_to_owner: { page: counted } })
    await run(made.tools)
    assert.deepEqual([theDeal(made).theirPage, theDeal(made).theirSite, theDeal(made).status], [THEIR_PAGE, 'opsnotes.example', 'waiting_for_their_link'])
  })

  test('with two sites, the whole swap is about the one they name', async () => {
    const made = await world(AUTOPILOT)
    const rye = 'https://breadandrye.example/blog/rye-starter'
    addSite(made.web, 'breadandrye.example', 'Bread and Rye', { '/blog/rye-starter': '' })
    made.publish(rye, POST, 'Rye starter')
    made.tools.config.my_sites.push({ ...made.tools.config.my_sites[0]!, url: 'https://breadandrye.example', about: 'A blog about baking.', link_targets: [] })
    made.claude.match = () => ({ from: 1, to: 1, anchor: 'a rye starter' })
    const edited = new Set<string>()
    const { cmsFor } = made.tools
    made.tools.cmsFor = (site) => (edited.add(site.url), cmsFor(site))
    owenWrites(made, `I like your article on ${rye}. ${FULL_TEXT}`, FULL)
    await run(made.tools)
    assert.deepEqual([theDeal(made).mySite, theDeal(made).myTarget, theDeal(made).myPage], ['https://breadandrye.example', rye, rye], 'without link_targets, the own articles are offered')
    made.web.set(THEIR_PAGE, article('Talking to customers during an incident', [`<a href="${rye}">a rye starter</a>`]))
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, [...edited], postChanged(made)], ['live', ['https://breadandrye.example'], false])
  })

  test('a link that appears does not settle what was left to the owner', async () => {
    const made = await agreedWorld()
    owenWrites(made, 'We need a contract for this.', { ...FULL, answer: 'wants_changes', summary: 'Owen wants a contract.' })
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, theDeal(made).note, sent(made)], ['needs_you', 'Owen wants a contract.', 1])
    theirLinkGoesUp(made)
    await days(made, 2)
    assert.deepEqual([theDeal(made).status, theDeal(made).note, postChanged(made)], ['needs_you', 'Owen wants a contract.', false])
  })
})

describe('once the owner\'s link is up', () => {
  for (const second of [false, true]) {
    test(`the deal keeps its page, ${second ? 'also if another one would do' : 'also if it is the only one'}`, async () => {
      const made = await ownLinkUp('', { second })
      owenWrites(made, 'Thank you!', FULL)
      await days(made, 1)
      assert.deepEqual([theDeal(made).status, theDeal(made).myPage, theDeal(made).note], ['waiting_for_their_link', MY_PAGE, 'They wrote: They want to swap links.'])
      theirLinkGoesUp(made)
      owenWrites(made, 'Yours is up now.', { ...FULL, link_to_owner: { page: THEIR_PAGE, placed: true } })
      await days(made, 1)
      assert.deepEqual([theDeal(made).status, theDeal(made).myPage, letters(made)], ['live', MY_PAGE, ['your_turn']])
    })
  }

  test('new wishes go to the owner', async () => {
    const made = await ownLinkUp('', { second: true })
    const other = 'https://opsnotes.example/alerting-guide'
    owenWrites(made, `Please link to ${other} instead.`, { ...FULL, link_to_them: { target: other }, summary: 'Owen wants another page linked.' })
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, theDeal(made).theirTarget, theDeal(made).note, sent(made)], ['needs_you', THEIR_TARGET, 'Owen wants another page linked.', 1])
  })

  for (const [why, says] of [['a no', { answer: 'declines' }], ['a price', { kind: 'paid_link', money: 'required' }]] as const) {
    test(`${why} reminds the owner of it`, async () => {
      const made = await ownLinkUp()
      owenWrites(made, 'Well, about that.', { ...FULL, ...says, summary: 'Owen backs out' })
      await days(made, 1)
      assert.deepEqual([theDeal(made).status, theDeal(made).note], ['needs_you', 'Owen backs out. Your link to them is still up. To take yours down, run: haystack undo 1'])
    })
  }

  for (const [status, says] of [['closed', { answer: 'declines' }], ['junk', { kind: 'paid_link', money: 'required' }]] as const) {
    test(`a link added by hand just before is not forgotten when the swap ends as ${status}`, async () => {
      for (const isAdded of [true, false]) {
        const made = await agreedWorld(AUTOPILOT, { cms: 'manual' })
        theirLinkGoesUp(made)
        await days(made, 1)
        assert.equal(theDeal(made).status, 'ready_to_place')
        if (isAdded) made.web.set(MY_PAGE, article('On-call rotation', [`<a href="${THEIR_TARGET}">by hand</a>`]))
        owenWrites(made, 'Well, about that.', { ...FULL, ...says, summary: 'Owen backs out' })
        await run(made.tools)
        assert.equal(theDeal(made).status, status)
        assert.equal(theDeal(made).note.endsWith(`. Your link is on ${MY_PAGE} already, so take it out again.`), isAdded)
      }
    })
  }

  test('so does an email that bounces', async () => {
    const made = await ownLinkUp()
    made.theyWrite('owen', 'Mail Delivery <mailer-daemon@mx.example>', 'Undeliverable', 'No such user', {})
    await days(made, 1)
    assert.equal(theDeal(made).note, 'Your email to them could not be delivered. Your link to them is still up. To take yours down, run: haystack undo 1')
  })

  test('silence after three weeks does so, too', async () => {
    const made = await ownLinkUp()
    await days(made, 40)
    assert.deepEqual([theDeal(made).status, letters(made)], ['needs_you', ['your_turn', 'your_turn']])
    assert.match(theDeal(made).note, /^Nothing new for 21 days, and their link isn't there\. Your link to them is still up\. To take yours down/)
  })

  test('a change that waits in a pull request stays the next step, whatever they write', async () => {
    const { made, merge } = await pullRequestOpen({ second: true })
    owenWrites(made, 'Any news?', { ...FULL, summary: 'Owen asks for news.' })
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, theDeal(made).myPage, theDeal(made).note], ['ready_to_place', MY_PAGE, 'Merge https://github.com/a/b/pull/6 to publish the change.'])
    merge()
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, letters(made)], ['live', ['agree', 'placed']])
  })

  test('a merge is noticed even while something else is open', async () => {
    const { made, merge } = await pullRequestOpen()
    owenWrites(made, 'Can we have a call?', { ...FULL, open_question: 'Can we have a call?', summary: 'Owen wants a call.' })
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['needs_you', 'Owen wants a call.'])
    merge()
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, letters(made)], ['live', ['agree']])
    assert.match(theDeal(made).note, /Waiting in your drafts\. Before you send it: This was left to you: Owen wants a call\.$/)

    const gone = await pullRequestOpen()
    theirLinkGoesDown(gone.made)
    await days(gone.made, 1)
    assert.match(theDeal(gone.made).note, /^Their link was up and is gone again: .* The change for your link is still open\.$/)
    gone.merge()
    await days(gone.made, 1)
    assert.deepEqual([theDeal(gone.made).status, letters(gone.made)], ['waiting_for_their_link', ['agree', 'your_turn']])
  })

  test('a friendly email does not wipe out a warning', async () => {
    const made = await liveWorld()
    made.web.set(THEIR_TARGET, article('Best online casino bonus and slots'))
    await days(made, 8)
    const warning = theDeal(made).note
    assert.match(warning, /^Something is wrong with the page you link to\. .*haystack undo 1$/)
    owenWrites(made, 'Happy new year!', { ...FULL, summary: 'Owen sends best wishes.' })
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['needs_you', `${warning}\nThey wrote: Owen sends best wishes.`])
    owenWrites(made, 'Hello?', { ...FULL, summary: 'Owen wants to know if you are there.' })
    await days(made, 1)
    assert.equal(theDeal(made).note, `${warning}\nThey wrote: Owen wants to know if you are there.`)
  })

  test('the links are still checked while something is open, and bad news comes first', async () => {
    const made = await liveWorld()
    owenWrites(made, 'Do you take guest posts?', { ...FULL, open_question: 'Do you take guest posts?', summary: 'Owen asks about guest posts.' })
    await days(made, 1)
    theirLinkGoesDown(made)
    await days(made, 30)
    assert.match(theDeal(made).note, /^Their link is gone: .*\. Owen asks about guest posts\.$/)
    assert.deepEqual([theDeal(made).status, letters(made)], ['needs_you', ['agree', 'placed']])
  })

  test('and also when the emails were deleted', async () => {
    const made = await liveWorld()
    made.threads.delete('owen')
    theirLinkGoesDown(made)
    await days(made, 12)
    assert.match(theDeal(made).note, /^Their link is gone: /)
    assert.deepEqual([theDeal(made).status, sent(made)], ['needs_you', 2])
  })

  test('a partner who said that the link is gone is not asked why', async () => {
    const made = await liveWorld()
    theirLinkGoesDown(made)
    owenWrites(made, 'We had to take it down, sorry.', { ...FULL, answer: 'declines', summary: 'Owen took the link down.' })
    await days(made, 1)
    made.ownerWrites('owen', 'No problem at all.')
    await days(made, 12)
    assert.deepEqual([theDeal(made).status, made.drafts.size, sent(made)], ['broken', 0, 2])
  })
})

describe('the limits the owner has set', () => {
  /** Mia offers a swap of her own. */
  function miaWrites(made: World): void {
    addSite(made.web, 'second.example', 'Second', { '/a-second-post': article('A second post'), '/a-target': article('A target') })
    made.theyWrite('mia', 'Mia <mia@second.example>', 'Swap?', 'https://second.example/a-second-post for https://second.example/a-target', {
      partner_name: 'Mia', offered_sites: ['second.example'], link_to_owner: { page: 'https://second.example/a-second-post' }, link_to_them: { target: 'https://second.example/a-target' },
    })
  }

  for (const cms of ['wordpress, username: dana', 'manual']) {
    test(`two swaps under way at once never share a page (cms: ${cms.split(',')[0]})`, async () => {
      const made = await world(AUTOPILOT, { cms, second: true })
      owenWrites(made, FULL_TEXT, FULL)
      miaWrites(made)
      await run(made.tools)
      assert.deepEqual([1, 2].map((id) => theDeal(made, id).myPage).sort(), [MY_PAGE, MY_SECOND_PAGE])
      const alone = await world(AUTOPILOT, { cms })
      owenWrites(alone, FULL_TEXT, FULL)
      miaWrites(alone)
      await run(alone.tools)
      assert.deepEqual([1, 2].map((id) => theDeal(alone, id).status).sort(), ['needs_you', 'waiting_for_their_link'])
    })
  }

  test('a wish for a partner page is not granted, and the owner hears about it', async () => {
    for (const path of ['/partners', '/pricing', '/blog/category/links']) {
      const made = await world(AUTOPILOT)
      const wish = `https://harborlamp.example${path}`
      made.web.set(wish, article('A page'))
      owenWrites(made, `${FULL_TEXT} Could it stand on ${wish}?`, { ...FULL, link_to_them: { target: THEIR_TARGET, page: wish } })
      await run(made.tools)
      assert.deepEqual([theDeal(made).myPage, sent(made)], [MY_PAGE, 0], path)
      assert.ok(theDeal(made).note.includes(`They want their link on ${wish}, which isn't an article.`))
    }
  })

  test('only swaps that somebody has agreed to count for the month', async () => {
    const made = await world('limits: { new_swaps_per_month: 1 }\n', { second: true })
    owenWrites(made, FULL_TEXT, FULL)
    await run(made.tools)
    made.drafts.clear()
    await days(made, 2)
    assert.equal(theDeal(made).status, 'closed')
    miaWrites(made)
    await run(made.tools)
    assert.equal(theDeal(made, 2).status, 'waiting_for_their_link')
  })

  test('an agreed swap that is still under way counts once', async () => {
    const made = await agreedWorld(`${AUTOPILOT}limits: { new_swaps_per_month: 2 }\n`, { second: true })
    miaWrites(made)
    await run(made.tools)
    assert.equal(theDeal(made, 2).status, 'waiting_for_their_link')
  })

  test('nobody who did their part waits for next month without a word', async () => {
    const made = await agreedWorld(`${AUTOPILOT}limits: { new_swaps_per_month: 1 }\n`, { second: true })
    addSite(made.web, 'second.example', 'Second', { '/a-target': article('A target') })
    made.web.set('https://second.example/a-second-post', article('A second post', [`<a href="${MY_TARGET}">pages</a>`]))
    made.theyWrite('mia', 'Mia <mia@second.example>', 'Swap?', 'Your link is on https://second.example/a-second-post. Ours: https://second.example/a-target', {
      partner_name: 'Mia', offered_sites: ['second.example'], link_to_owner: { page: 'https://second.example/a-second-post', target: MY_TARGET, placed: true }, link_to_them: { target: 'https://second.example/a-target' },
    })
    await run(made.tools)
    assert.equal(theDeal(made, 2).status, 'needs_you')
    assert.match(theDeal(made, 2).note, /limits\.new_swaps_per_month\).*If you want it anyway, run: haystack approve 2$/)
    await approve(made, () => true, 2)
    assert.equal(theDeal(made, 2).status, 'live')
  })

  test('a colleague with the same site, or the same person in another thread, gets no second swap', async () => {
    const made = await liveWorld()
    made.theyWrite('mia', 'Mia <mia@opsnotes.example>', 'Swap?', FULL_TEXT, { ...FULL, partner_name: 'Mia' })
    owenWrites(made, 'Just bumping this', NO_SITES, 'owen-2')
    await run(made.tools)
    owenWrites(made, 'And once more', NO_SITES, 'owen-2')
    await days(made, 1)
    assert.deepEqual([2, 3].map((id) => [theDeal(made, id).status, / also wrote in another thread, see deal 1\./.test(theDeal(made, id).note)]), [['needs_you', true], ['needs_you', true]])
    assert.equal(sent(made), 2)
  })

  test('a draft gives the owner three weeks, however old the offer is', async () => {
    const made = await world()
    owenWrites(made, FULL_TEXT, FULL)
    made.passDays(25)
    await run(made.tools)
    await days(made, 20)
    assert.deepEqual([theDeal(made).status, made.drafts.size], ['waiting_for_their_link', 1])
    await days(made, 2)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['closed', 'The draft has been waiting for 21 days.'])
    made.ownerSendsDraft('owen')
    await days(made, 2)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['waiting_for_their_link', 'You sent the draft.'], 'better late than never')
  })
})

describe('putting the link up', () => {
  test('looks at their side first, and a no changes nothing', async () => {
    const made = await agreedWorld('')
    theirLinkGoesUp(made)
    await days(made, 1)
    theirLinkGoesDown(made)
    const before = theDeal(made)
    assert.match((await approve(made, () => false))[0]!, /^Their link was up and is gone again: .*\n\nGo on anyway\?$/)
    assert.deepEqual([theDeal(made), postChanged(made)], [before, false])
    assert.equal(made.lines.at(-1), 'Nothing was changed.')
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, theDeal(made).note.startsWith('Their link was up and is gone again')], ['waiting_for_their_link', true])
    assert.equal((await approve(made)).length, 2)
    assert.ok(postChanged(made), 'and a yes is a yes')
  })

  test('a page that ignores the change is tried once, and then it is up to the owner', async () => {
    const made = await agreedWorld()
    const cms = myCms(made)
    let saves = 0
    // The post changes, but a page builder shows its own copy.
    made.tools.cmsFor = () => ({ load: cms.load, save: async ({ id }, raw) => (saves++, made.posts.set(id, raw), null) })
    theirLinkGoesUp(made)
    await days(made, 5)
    assert.deepEqual([theDeal(made).status, saves, made.posts.get(MY_PAGE)], ['ready_to_place', 2, POST])
    assert.match(theDeal(made).note, /the page didn't show it, so it was taken back\. Please add a link to .* yourself\./)
    made.web.set(MY_PAGE, article('On-call rotation', [`<a href="${THEIR_TARGET}">by hand</a>`]))
    await days(made, 1)
    assert.equal(theDeal(made).status, 'live')
  })

  test('an answer that gets lost after saving leaves no link without a trace', async () => {
    const made = await agreedWorld()
    const cms = myCms(made)
    made.tools.cmsFor = () => ({
      load: cms.load,
      save: async (...args) => {
        await cms.save(...args)
        made.tools.cmsFor = () => cms
        throw new Error('The operation was aborted due to timeout')
      },
    })
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, made.db.edits(1).length], ['live', 1])
    await takeBack(made.tools, theDeal(made))
    assert.equal(made.posts.get(MY_PAGE), POST)
  })

  test("a comment or a pingback of the partner's is not the owner's link", async () => {
    const made = await agreedWorld()
    const { fetchPage } = made.tools
    const pingback = `<ol><li>Pingback: <a href="${THEIR_TARGET}" rel="ugc external nofollow">Ops Notes</a></li></ol></body>`
    made.tools.fetchPage = async (url, options) => {
      const page = await fetchPage(url, options)
      return url.startsWith(MY_PAGE) ? { ...page, body: page.body.replace('</body>', pingback) } : page
    }
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, postChanged(made)], ['live', true])
  })

  test('a link that went away with its post can be undone', async () => {
    const made = await liveWorld()
    made.posts.delete(MY_PAGE)
    await assert.rejects(takeBack(made.tools, theDeal(made)), CannotEdit, 'the page still shows it')
    made.web.delete(MY_PAGE)
    await takeBack(made.tools, theDeal(made))
    assert.equal(made.db.hasMyLink(1), false)
  })

  test('a link to an odd address can be undone as well', async () => {
    for (const path of ["what's-new", 'yahoo!', 'what-is-it.', 'item_']) {
      const target = `https://opsnotes.example/${path}`
      const made = await world(AUTOPILOT)
      made.web.set(target, article('News about runbooks'))
      owenWrites(made, `You get a link from ${THEIR_PAGE}.`, { ...FULL, link_to_them: { target } })
      const [mail] = made.threads.get('owen')!
      mail!.links.push({ text: 'our page', href: target })
      await run(made.tools)
      theirLinkGoesUp(made)
      await days(made, 1)
      assert.deepEqual([theDeal(made).status, postChanged(made)], ['live', true], path)
      await takeBack(made.tools, theDeal(made))
      assert.equal(made.posts.get(MY_PAGE), POST, path)
    }
  })

  test('a paragraph that Claude made up is asked for again', async () => {
    const made = await agreedWorld()
    const { place } = made.claude
    let asked = 0
    made.claude.place = (...all) => (asked++ ? place(...all) : { kind: 'link_words', paragraph: 99, words: 'on call' })
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, asked], ['live', 2])
  })

  test('a save that never arrived is made again', async () => {
    const made = await agreedWorld()
    const cms = myCms(made)
    made.tools.cmsFor = () => ({ load: cms.load, save: async () => { throw new Error('answered with status 502') } })
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, theDeal(made).failures, made.db.edits(1).length], ['ready_to_place', 1, 0])
    made.tools.cmsFor = () => cms
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, made.posts.get(MY_PAGE)!.split(THEIR_TARGET).length - 1], ['live', 1])
  })

  test('what the editor refuses is left to the owner, with the reason', async () => {
    const made = await agreedWorld()
    const cms = myCms(made)
    let saves = 0
    made.tools.cmsFor = () => ({ load: cms.load, save: async () => { saves++; throw new CannotEdit('WordPress does not let dana edit this post') } })
    theirLinkGoesUp(made)
    await days(made, 3)
    assert.deepEqual([theDeal(made).status, saves], ['ready_to_place', 1])
    assert.match(theDeal(made).note, /^WordPress does not let dana edit this post\. Please add a link to /)

    const unknown = await agreedWorld()
    unknown.posts.delete(MY_PAGE)
    theirLinkGoesUp(unknown)
    await days(unknown, 1)
    assert.deepEqual([theDeal(unknown).status, theDeal(unknown).failures], ['ready_to_place', 0])
    assert.match(theDeal(unknown).note, /^There is no post at \S+\. Please add a link to /)
  })

  test('a post is left alone when readers see something else, or when nothing in it can take a link', async () => {
    for (const [raw, says] of [
      ['<p>An old version of this text, which a page builder has replaced with one of its own a long time ago.</p>', `${MY_PAGE} shows a different text than its editor, so nothing was changed`],
      ['<ul><li>Write down who does what.</li></ul>', 'The post has no plain paragraph that could take a link'],
    ] as const) {
      const made = await agreedWorld()
      made.posts.set(MY_PAGE, raw)
      theirLinkGoesUp(made)
      await days(made, 1)
      assert.deepEqual([theDeal(made).status, made.posts.get(MY_PAGE)], ['ready_to_place', raw])
      assert.ok(theDeal(made).note.startsWith(`${says}. Please add a link to `), theDeal(made).note)
    }
  })

  test('a post that the editor changed while saving it is shown to the owner', async () => {
    const made = await agreedWorld()
    const cms = myCms(made)
    made.tools.cmsFor = () => ({ load: cms.load, save: async (post, raw, title) => {
      await cms.save(post, raw, title)
      throw new CannotEdit('WordPress changed the text while saving it')
    } })
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, postChanged(made), made.db.edits(1).map(({ state }) => state)], ['needs_you', true, ['saved']])
    assert.equal(theDeal(made).note, 'WordPress changed the text while saving it. If all is well, run: haystack approve 1')
    await approve(made)
    assert.deepEqual([theDeal(made).status, made.posts.get(MY_PAGE)!.split(THEIR_TARGET).length - 1], ['live', 1])
  })

  test('a link that the owner has seen first is watched like any other', async () => {
    const made = await agreedWorld()
    theirLinkGoesUp(made)
    await approve(made)
    assert.equal(theDeal(made).status, 'live')
    theirLinkGoesDown(made)
    await days(made, 12)
    assert.equal(theDeal(made).status, 'broken')
  })

  test('when my link is gone, the owner learns how theirs is doing', async () => {
    for (const [change, says] of [
      [() => {}, ', but theirs is still up'],
      [theirLinkGoesDown, ', and so is theirs'],
      [({ web }: World) => web.set(THEIR_PAGE, { status: 503 }), ''],
    ] as const) {
      const made = await liveWorld()
      made.publish(MY_PAGE, POST)
      change(made)
      await days(made, 8)
      assert.equal(theDeal(made).note, `Your link is gone from ${MY_PAGE}${says}. To put it back, run: haystack approve 1`)
    }
  })

  test('a link that somebody took out of the post only comes back with a yes', async () => {
    const made = await liveWorld()
    made.publish(MY_PAGE, POST)
    await days(made, 8)
    assert.equal(theDeal(made).note, `Your link is gone from ${MY_PAGE}, but theirs is still up. To put it back, run: haystack approve 1`)
    assert.match((await approve(made, () => false))[0]!, /^Somebody took your link out of .*\n\nMake a new change\?$/)
    assert.equal(postChanged(made), false)
    await approve(made)
    assert.deepEqual([theDeal(made).status, postChanged(made), made.db.edits(1).length], ['live', true, 1])
  })

  test('a link that the owner added is theirs to take out', async () => {
    const made = await agreedWorld(AUTOPILOT, { cms: 'manual' })
    theirLinkGoesUp(made)
    made.web.set(MY_PAGE, article('On-call rotation', [`<a href="${THEIR_TARGET}">by hand</a>`]))
    await days(made, 1)
    assert.equal(theDeal(made).status, 'live')
    await assert.rejects(takeBack(made.tools, theDeal(made)), /You added the link on .* yourself, so please take it out yourself/)
    made.web.set(MY_PAGE, article('On-call rotation'))
    await takeBack(made.tools, theDeal(made))
    assert.equal(made.db.hasMyLink(1), false)
  })

  test('a site that is built first gets two days, and then the owner hears about it', async () => {
    const made = await agreedWorld()
    theirLinkGoesUp(made)
    const cms = myCms(made)
    let saves = 0
    made.tools.cmsFor = () => ({ load: cms.load, save: async () => (saves++, { note: 'The change is committed to main.', needsOwner: false }) })
    await days(made, 2)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['waiting_for_my_link', 'The change is committed to main.'])
    await days(made, 2)
    assert.deepEqual([theDeal(made).status, saves], ['ready_to_place', 1])
    assert.match(theDeal(made).note, /Has your site been built/)
  })

  /** Lets Claude answer from a list when it chooses the place, and returns the problems it was told about. */
  function choices(made: World, ...places: object[]): (string | null)[] {
    const problems: (string | null)[] = []
    const { ask } = made.tools
    made.tools.ask = async (task, input) => {
      if (task.name !== 'place_link') return ask(task, input)
      problems.push((input as { problem: string | null }).problem)
      return task.schema.parse({ place: places[problems.length - 1] ?? places.at(-1) })
    }
    return problems
  }

  test('a choice of Claude that does not work is made again, and it hears why', async () => {
    const made = await agreedWorld()
    theirLinkGoesUp(made)
    const problems = choices(made, { kind: 'link_words', paragraph: 1, words: 'not in there' }, { kind: 'add_sentence', paragraph: 1, before: ' This ', anchor: 'casino guide', after: ' helps.' }, { kind: 'link_words', paragraph: 1, words: 'a plan' })
    await days(made, 1)
    assert.equal(theDeal(made).status, 'live')
    assert.deepEqual(problems, [null, '"not in there" does not appear as plain text in that paragraph', 'The new sentence touches a topic that the owner wants nothing to do with'])
    assert.match(made.posts.get(MY_PAGE)!, new RegExp(`<a href="${THEIR_TARGET}">a plan</a>`))
  })

  test('after three bad choices, or when nothing suits, the owner does it', async () => {
    for (const [place, asked] of [[{ kind: 'link_words', paragraph: 1, words: 'not in there' }, 3], [{ kind: 'no_good_place' }, 1]] as const) {
      const made = await agreedWorld()
      theirLinkGoesUp(made)
      const problems = choices(made, place)
      await days(made, 3)
      assert.deepEqual([problems.length, theDeal(made).status, postChanged(made)], [asked, 'ready_to_place', false])
      assert.match(theDeal(made).note, /^No sentence on the page suits the link\. Please add a link/)
    }
  })

  test("a bad moment of the owner's own page does not get in the way", async () => {
    const before = await agreedWorld()
    theirLinkGoesUp(before)
    before.web.set(MY_PAGE, { status: 503 })
    await days(before, 1)
    assert.equal(postChanged(before), true)

    const after = await agreedWorld()
    theirLinkGoesUp(after)
    const cms = myCms(after)
    after.tools.cmsFor = () => ({ load: cms.load, save: async ({ id }, raw) => (after.posts.set(id, raw), after.web.set(id, { status: 503 }), null) })
    await days(after, 1)
    assert.deepEqual([postChanged(after), theDeal(after).status], [true, 'live'], 'the editor has accepted the change, so it stays')
  })

  test('a copy that a cache still shows does not count against the change', async () => {
    const made = await agreedWorld()
    theirLinkGoesUp(made)
    const { fetchPage } = made.tools
    const cms = myCms(made)
    let fresh = ''
    made.tools.cmsFor = () => ({ load: cms.load, save: async ({ id }, raw) => (made.posts.set(id, raw), (fresh = article('On-call rotation', [raw])), null) })
    made.tools.fetchPage = async (url, options) => (fresh && url.startsWith(`${MY_PAGE}?haystack=`) ? { url, status: 200, headers: {}, body: fresh, truncated: false } : fetchPage(url, options))
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, postChanged(made)], ['live', true])
  })

  test('their link on nofollow goes to the owner, and goes on by itself once it counts', async () => {
    const made = await agreedWorld()
    theirLinkGoesUp(made, ' rel="nofollow"')
    await days(made, 2)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['needs_you', "Their link is up, but: marked nofollow. If that's fine, run: haystack approve 1"])
    owenWrites(made, 'Any news?', FULL)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, sent(made)], ['needs_you', 1], 'no second agreement')
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, sent(made)], ['live', 2])

    const accepted = await agreedWorld()
    theirLinkGoesUp(accepted, ' rel="nofollow"')
    await days(accepted, 1)
    await approve(accepted)
    assert.deepEqual([theDeal(accepted).status, postChanged(accepted)], ['live', true])
  })

  test('a page of theirs that turns the tool away is left to the eyes of the owner', async () => {
    const made = await agreedWorld()
    made.web.set(THEIR_PAGE, { status: 403 })
    owenWrites(made, 'Your link is up!', { ...FULL, link_to_owner: { page: THEIR_PAGE, placed: true } })
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['needs_you', `They say their link is up, but ${THEIR_PAGE} answered with status 403. If you can see it, run: haystack approve 1`])
    assert.match((await approve(made))[0]!, /answered with status 403\. Can you see their link there\?$/)
    assert.deepEqual([theDeal(made).status, postChanged(made)], ['live', true])
  })

  test('their link to another page of the owner is offered as it is', async () => {
    const made = await agreedWorld('')
    made.web.set(THEIR_PAGE, article('Talking to customers during an incident', ['<a href="https://harborlamp.example/">Harborlamp</a>']))
    owenWrites(made, 'Your link is up.', { ...FULL, link_to_owner: { page: THEIR_PAGE, placed: true } })
    await run(made.tools)
    assert.equal(theDeal(made).note, `Their page links to https://harborlamp.example/ instead of ${MY_TARGET}. If that's fine, run: haystack approve 1`)
    await approve(made, () => false)
    assert.deepEqual([theDeal(made).status, theDeal(made).myTarget, postChanged(made)], ['needs_you', MY_TARGET, false])
    await approve(made)
    assert.deepEqual([theDeal(made).status, theDeal(made).myTarget], ['live', 'https://harborlamp.example/'])
  })
})
