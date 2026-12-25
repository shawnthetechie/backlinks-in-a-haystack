import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { approve as runApprove, skip } from '../src/commands.ts'
import { draftHint } from '../src/deal/notes.ts'
import { run } from '../src/run.ts'
import { addSite, article, type World } from '../src/world.ts'
import {
  agreedWorld, AUTOPILOT, FULL, FULL_TEXT, letters, liveWorld, MY_PAGE, MY_TARGET, NO_SITES, OWEN, owenWrites, POST, SITE_ONLY, THEIR_PAGE, THEIR_TARGET,
  theDeal, theirLinkGoesDown, theirLinkGoesUp, world,
} from './stories.ts'

/** What happens days or weeks later, when emails, drafts and links have moved on in the meantime. */

const PLACED = { ...FULL, link_to_owner: { page: THEIR_PAGE, placed: true } }

async function days(made: World, count: number): Promise<void> {
  for (let day = 0; day < count; day++) {
    made.passDays(1)
    await run(made.tools)
  }
}

/** The owner is at the terminal and tells Google that the tool may send. */
async function ownerAllowsSending(made: World): Promise<void> {
  made.google.allows = true
  made.tools.isAttended = true
  made.passDays(0.05)
  await run(made.tools)
}

const sent = (made: World) => made.written.filter(({ sent }) => sent).length
const isUp = (made: World) => made.posts.get(MY_PAGE) !== POST

async function approve(made: World, answer: (question: string) => boolean = () => true): Promise<string[]> {
  const asked: string[] = []
  await runApprove(made.tools, theDeal(made), async (question) => (asked.push(question), answer(question)))
  return asked
}

describe('a letter that Google held back only goes out if it still fits', () => {
  const held = async (text: string, says: object) => {
    const made = await world(AUTOPILOT)
    made.google.allows = false
    owenWrites(made, text, says)
    await run(made.tools)
    assert.deepEqual([made.drafts.size, sent(made)], [1, 0])
    return made
  }

  test('and not after a no, a price or a skip', async () => {
    for (const says of [{ answer: 'declines' }, { money: 'required' }] as const) {
      const made = await held(FULL_TEXT, FULL)
      owenWrites(made, 'Something has changed.', { ...FULL, ...says })
      await days(made, 1)
      await ownerAllowsSending(made)
      await days(made, 7)
      assert.deepEqual([sent(made), theDeal(made).status], [0, 'answer' in says ? 'closed' : 'junk'])
    }
    const made = await held('Would you swap links with opsnotes.example?', SITE_ONLY)
    await skip(made.tools, theDeal(made))
    await ownerAllowsSending(made)
    assert.deepEqual([sent(made), theDeal(made).status], [0, 'skipped'])
  })

  test('and not when the link it complains about is there', async () => {
    const made = await liveWorld()
    made.google.allows = false
    theirLinkGoesDown(made)
    await days(made, 10)
    assert.deepEqual([theDeal(made).status, letters(made, 'drafted')], ['broken', ['link_gone']])
    theirLinkGoesUp(made)
    await days(made, 8)
    assert.equal(theDeal(made).status, 'live')
    assert.match(draftHint(made.tools, theDeal(made))!, /out of date/, 'the owner had better delete it')
    await ownerAllowsSending(made)
    assert.deepEqual(letters(made), ['agree', 'placed'])
  })

  test('and it goes on waiting for the OK when they write in between', async () => {
    const made = await held('Would you swap links with opsnotes.example?', SITE_ONLY)
    owenWrites(made, 'Did you see my mail?', SITE_ONLY)
    await days(made, 1)
    assert.deepEqual([made.drafts.size, sent(made)], [1, 0])
    await ownerAllowsSending(made)
    assert.deepEqual([made.drafts.size, letters(made), theDeal(made).status], [0, ['offer'], 'offered'])
    assert.match(made.written.at(-1)!.text, /^This email was written by an AI assistant for Dana/)
  })

  test('the owner can also send it by hand, with the line about the AI on top', async () => {
    const made = await held(FULL_TEXT, FULL)
    assert.match([...made.drafts.values()][0]!.text, /^This email was written by an AI assistant for Dana/)
    made.ownerSendsDraft('owen')
    await days(made, 1)
    assert.deepEqual([letters(made), theDeal(made).status], [['agree'], 'waiting_for_their_link'])
    theirLinkGoesUp(made)
    made.google.allows = true
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, letters(made)], ['live', ['agree', 'placed']])
  })
})

describe('drafts that the owner sends', () => {
  test('are recognised whatever the names of the two sites look like', async () => {
    const made = await world()
    addSite(made.web, 'www.opsnotes.example', 'Ops Notes', { '/blog/incident-communication': article('Talking to customers during an incident') })
    made.web.delete('https://opsnotes.example/')
    made.claude.match = (articles) => ({ from: articles.findIndex(({ url }) => url.includes('opsnotes')) + 1, to: 1, anchor: 'status page examples' })
    owenWrites(made, 'Would you swap links? My site is https://www.opsnotes.example/', { ...SITE_ONLY, offered_sites: ['https://www.opsnotes.example/'] })
    await run(made.tools)
    assert.match([...made.drafts.values()][0]!.text, /https:\/\/www\.opsnotes\.example\/blog\/incident-communication/)
    made.ownerSendsDraft('owen')
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, letters(made)], ['offered', ['offer']])
    assert.match(theDeal(made).note, /You sent the draft\./)
  })

  test('are answered by what comes after them, and not by what crossed with them', async () => {
    for (const [first, says, letter] of [['Would you swap links?', NO_SITES, 'ask_for_sites'], ['Would you swap links with opsnotes.example?', SITE_ONLY, 'offer']] as const) {
      const crossed = async (text: string, news: object) => {
        const made = await world()
        owenWrites(made, first, says)
        await run(made.tools)
        owenWrites(made, text, news)
        made.ownerSendsDraft('owen')
        await days(made, 7)
        return made
      }
      const asked = await crossed('Did you see my mail?', says)
      assert.deepEqual([letters(asked), letters(asked, 'drafted')], [[letter], [letter, 'nudge']], 'nobody has answered yet, so a reminder is due')
      const no = await crossed('Forget it, sorry.', { ...says, answer: 'declines' })
      assert.deepEqual([theDeal(no).status, letters(no, 'drafted')], ['closed', [letter]], 'a no is a no at any time')
      const yes = await crossed(FULL_TEXT, FULL)
      assert.deepEqual(letters(yes, 'drafted'), [letter, 'agree'], 'and so is a page')
      owenWrites(asked, 'Hello again?', says)
      await days(asked, 1)
      assert.match(theDeal(asked).note, /^They answered, but /)
    }
  })

  test('let a finished swap go on where it stood', async () => {
    const made = await agreedWorld('autopilot: { edit_my_site: true }\n')
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, letters(made, 'drafted')], ['live', ['agree', 'placed']])
    owenWrites(made, 'Do you take guest posts?', { ...FULL, open_question: 'Do you take guest posts?' })
    await days(made, 1)
    assert.equal(theDeal(made).status, 'needs_you')
    made.ownerSendsDraft('owen')
    await days(made, 1)
    assert.equal(theDeal(made).status, 'live')
    theirLinkGoesDown(made)
    await days(made, 12)
    assert.equal(theDeal(made).status, 'broken', 'their page is still looked at')
  })
})

describe('a letter whose answer from Gmail got lost', () => {
  test('counts as sent and not as the words of the owner', async () => {
    const made = await world(AUTOPILOT)
    const { mailbox } = made.tools
    const { reply } = mailbox
    mailbox.reply = async (...args) => {
      await reply(...args)
      throw new Error('The connection was lost')
    }
    owenWrites(made, FULL_TEXT, FULL)
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, letters(made), sent(made)], ['new', [], 1])
    mailbox.reply = reply
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, letters(made), sent(made)], ['waiting_for_their_link', ['agree'], 1], 'nothing is sent twice')
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, letters(made)], ['live', ['agree', 'placed']])
  })
})

describe('a deal that was over', () => {
  test('goes on when they write again', async () => {
    for (const says of [null, { answer: 'declines' }, { money: 'required' }] as const) {
      const made = await agreedWorld()
      if (says) owenWrites(made, 'Something has changed.', { ...FULL, ...says })
      await days(made, 28)
      assert.match(theDeal(made).status, /^(closed|junk)$/)
      const before = sent(made)
      owenWrites(made, 'Sorry, I was away. I will add your link tomorrow!', { ...FULL, answer: 'agrees' })
      await days(made, 1)
      assert.deepEqual([theDeal(made).status, sent(made)], ['waiting_for_their_link', before + 1])
      theirLinkGoesUp(made)
      await days(made, 1)
      assert.deepEqual([theDeal(made).status, isUp(made)], ['live', true])
    }
  })

  test('comes back to the owner when the promised link shows up after all', async () => {
    const made = await agreedWorld()
    await days(made, 28)
    assert.equal(theDeal(made).status, 'closed')
    theirLinkGoesUp(made)
    await days(made, 3)
    assert.deepEqual([theDeal(made).status, isUp(made)], ['needs_you', false])
    assert.match(theDeal(made).note, /^This was closed, but now their link is up on .* run: haystack approve 1$/)
    await approve(made)
    assert.equal(theDeal(made).status, 'live')
  })

  test('stays over when the owner deleted the last draft', async () => {
    const made = await agreedWorld('')
    const other = `${THEIR_TARGET}-2`
    made.web.set(other, article('Another template'))
    owenWrites(made, `Please link to ${other} instead.`, { ...FULL, link_to_them: { target: other } })
    await days(made, 1)
    assert.equal(made.drafts.size, 1)
    made.drafts.clear()
    await days(made, 3)
    assert.equal(theDeal(made).status, 'closed')
    theirLinkGoesUp(made)
    await days(made, 4)
    assert.equal(theDeal(made).status, 'closed')
  })

  test('does not lead to a second link for a swap that is up in another thread', async () => {
    const made = await agreedWorld(AUTOPILOT, { second: true })
    await days(made, 28)
    assert.equal(theDeal(made).status, 'closed')
    made.theyWrite('new', OWEN, 'Swap links again?', FULL_TEXT, FULL)
    await run(made.tools)
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.equal(theDeal(made, 2).status, 'live')
    owenWrites(made, 'Sorry, this one slipped through.', PLACED)
    await days(made, 2)
    assert.equal(theDeal(made).status, 'needs_you')
    assert.match(theDeal(made).note, /also wrote in another thread, see deal 2/)
  })
})

describe('emails that say nothing, and emails that are gone', () => {
  const bounces = (made: World, subject: string, text: string) => made.theyWrite('owen', 'Mail Delivery <mailer-daemon@mx.example>', subject, text, {})

  test('a warning about a delay changes nothing, and neither does a bounce once both links are up', async () => {
    const late = await agreedWorld()
    bounces(late, 'Delivery delayed', 'The mail is still being retried.')
    await days(late, 1)
    assert.equal(theDeal(late).status, 'waiting_for_their_link')

    const done = await liveWorld()
    bounces(done, 'Undeliverable', 'No such user')
    await days(done, 1)
    assert.deepEqual([theDeal(done).status, theDeal(done).note.includes('could not be delivered')], ['live', false])

    const lost = await agreedWorld()
    bounces(lost, 'Undeliverable', 'No such user')
    await days(lost, 1)
    assert.deepEqual([theDeal(lost).status, theDeal(lost).note], ['closed', 'Your email to them could not be delivered.'])
  })

  test('a deal whose emails were deleted ends, unless its links are up', async () => {
    const early = await agreedWorld()
    early.threads.delete('owen')
    await days(early, 1)
    assert.deepEqual([theDeal(early).status, theDeal(early).note], ['closed', 'The emails are gone from Gmail, so this is closed.'])

    const live = await liveWorld()
    live.threads.delete('owen')
    theirLinkGoesDown(live)
    await days(live, 10)
    assert.deepEqual([theDeal(live).status, letters(live)], ['needs_you', ['agree', 'placed']])
    assert.match(theDeal(live).note, /^Their link is gone: /)

    const approved = await agreedWorld()
    theirLinkGoesUp(approved)
    approved.threads.delete('owen')
    await approve(approved)
    assert.match(theDeal(approved).note, /Theirs is up as well\. The emails were deleted, so nobody was told\.$/)
  })

  test('when the last email that was read is deleted, only newer ones are news', async () => {
    const made = await agreedWorld()
    const mails = made.threads.get('owen')!
    made.passDays(1)
    owenWrites(made, 'Thanks!', { ...FULL, summary: 'Owen says thanks.' })
    await run(made.tools)
    assert.match(theDeal(made).note, /^They wrote: Owen says thanks\.$/)
    made.threads.set('owen', mails)
    await days(made, 2)
    assert.deepEqual([theDeal(made).status, letters(made)], ['waiting_for_their_link', ['agree']], 'the first mail is not answered again')
  })
})

test('a friendly email does not make up for a link of ours that is gone', async () => {
  const made = await liveWorld()
  made.web.set(MY_PAGE, article('On-call rotation'))
  await days(made, 8)
  assert.match(theDeal(made).note, /^Your link is gone from/)
  owenWrites(made, 'Thanks again!', FULL)
  await days(made, 1)
  assert.equal(theDeal(made).status, 'needs_you')
  assert.match(theDeal(made).note, /^Your link is gone from/)
})

describe('what they did without a word', () => {
  test('a link that was up is not forgotten when nobody writes for weeks', async () => {
    const made = await agreedWorld('')
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.equal(theDeal(made).status, 'ready_to_place')
    await days(made, 21)
    theirLinkGoesDown(made)
    await days(made, 3)
    assert.equal(theDeal(made).status, 'needs_you')
    assert.match(theDeal(made).note, /Their link was up, and yours never went up\.$/)
  })

  test('nobody is asked for a link that is there', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'Would you swap links with opsnotes.example?', SITE_ONLY)
    await run(made.tools)
    theirLinkGoesUp(made)
    await days(made, 6)
    assert.deepEqual([theDeal(made).status, letters(made)], ['needs_you', ['offer']])
    assert.match(theDeal(made).note, /^Their link is up on .*, but they never said which page they want linked\.$/)
  })

  test('nobody who answered in a new thread is asked whether the email arrived', async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'Would you swap links with opsnotes.example?', SITE_ONLY)
    await run(made.tools)
    made.theyWrite('new', OWEN, 'Yes, gladly!', FULL_TEXT, FULL)
    await days(made, 8)
    assert.deepEqual([theDeal(made, 2).status, letters(made)], ['needs_you', ['offer']])
  })
})

describe('trouble with a link that is over', () => {
  test('leaves no warning behind', async () => {
    const theirsLate = async () => {
      const made = await world(`${AUTOPILOT}swap: { who_goes_first: me }\n`)
      owenWrites(made, FULL_TEXT, FULL)
      await days(made, 28)
      theirLinkGoesUp(made)
      return made
    }
    const theirsDown = async () => {
      const made = await liveWorld()
      const page = made.web.get(THEIR_PAGE)!
      made.web.set(THEIR_PAGE, { status: 503 })
      await days(made, 24)
      made.web.set(THEIR_PAGE, page)
      return made
    }
    const mineDown = async () => {
      const made = await liveWorld()
      const page = made.web.get(MY_PAGE)!
      made.web.set(MY_PAGE, article('On-call rotation'))
      await days(made, 8)
      made.web.set(MY_PAGE, page)
      return made
    }
    for (const story of [theirsLate, theirsDown, mineDown]) {
      const made = await story()
      assert.equal(theDeal(made).status, 'needs_you', story.name)
      await days(made, 8)
      assert.deepEqual([theDeal(made).status, theDeal(made).note], ['live', 'Both links are up.'], story.name)
    }
  })

  test('an outage is not half of a missing link', async () => {
    const made = await liveWorld()
    const seen: string[] = []
    made.web.set(THEIR_PAGE, { status: 503 })
    await days(made, 8)
    theirLinkGoesDown(made)
    for (let day = 0; day < 6; day++) {
      await days(made, 1)
      seen.push(theDeal(made).note)
    }
    assert.ok(seen.some((note) => note.includes('The next look is in 2 days')), String(seen))
    assert.deepEqual([theDeal(made).status, letters(made)], ['broken', ['agree', 'placed', 'link_gone']])
  })

  test('what they say about it is looked at', async () => {
    const made = await liveWorld()
    theirLinkGoesDown(made)
    await days(made, 10)
    assert.equal(theDeal(made).status, 'broken')
    owenWrites(made, 'Fixed! Your link is back.', PLACED)
    await days(made, 1)
    assert.deepEqual(letters(made), ['agree', 'placed', 'link_gone', 'not_there_yet'])
    theirLinkGoesUp(made)
    await days(made, 1)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['live', 'Both links are up.'])
  })

  test('a link that moved to another site is a question for the owner', async () => {
    const made = await liveWorld()
    const page = 'https://ops-notes.example/blog/incident-communication'
    made.web.set(page, made.web.get(THEIR_PAGE)!)
    theirLinkGoesDown(made)
    owenWrites(made, `We have a new domain: ${page}`, { ...FULL, link_to_owner: { page, placed: true } })
    await days(made, 12)
    assert.deepEqual([theDeal(made).status, theDeal(made).theirPage, letters(made)], ['needs_you', page, ['agree', 'placed']])
    assert.match(theDeal(made).note, /^They say their link is on another site now: https:\/\/ops-notes\.example/)
    await approve(made)
    assert.equal(theDeal(made).status, 'live')
  })
})

describe('what the owner reads', () => {
  test('a friendly email does not hide what they have to decide', async () => {
    const made = await agreedWorld()
    made.web.set(THEIR_PAGE, article('Talking to customers during an incident', ['See <a href="https://harborlamp.example/">Harborlamp</a>.']))
    owenWrites(made, 'It is up!', PLACED)
    await days(made, 1)
    assert.match(theDeal(made).note, /^Their page links to https:\/\/harborlamp\.example\/ instead of/)
    owenWrites(made, 'Any news?', { ...FULL, summary: 'Owen asks for news.' })
    await days(made, 2)
    assert.match(theDeal(made).note, /^Their page links to .* run: haystack approve 1\nThey wrote: Owen asks for news\.$/)
  })

  test('approve says what is wrong with their link before it asks about the change', async () => {
    const early = await agreedWorld('')
    const asked = await approve(early, (question) => !question.includes('yet'))
    assert.deepEqual([asked.length, isUp(early)], [1, false])
    assert.match(asked[0]!, /^Their link isn't there yet: .*\n\nPut yours up first\?$/)

    const hidden = await agreedWorld('')
    theirLinkGoesUp(hidden)
    await days(hidden, 1)
    theirLinkGoesUp(hidden, ' rel="nofollow"')
    const [first, second] = await approve(hidden)
    assert.match(first!, /^Their link is up, but: marked nofollow.*\n\nIs that fine with you\?$/)
    assert.match(second!, /Put it up\?$/)
  })

  test('the answer is about the site they name, even if they name it later', async () => {
    const made = await world(AUTOPILOT)
    addSite(made.web, 'tideline.example', 'Tideline', { '/blog/spring-tides': article('Spring tides'), '/tide-tables': article('Tide tables') })
    made.publish('https://tideline.example/blog/spring-tides', '<p>Spring tides come twice a month. They catch out many sailors who are new to a coast.</p>', 'Spring tides')
    const [first] = made.tools.config.my_sites
    made.tools.config.my_sites.push({ ...first!, url: 'https://tideline.example', about: 'Tideline explains the tides to sailors.', link_targets: [] })
    owenWrites(made, 'Are you open to a link swap?', NO_SITES)
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, theDeal(made).mySite], ['asked_for_sites', 'https://harborlamp.example'])
    const pages = { link_to_owner: { page: THEIR_PAGE, target: 'https://tideline.example/tide-tables' }, link_to_them: { target: THEIR_TARGET, page: 'https://tideline.example/blog/spring-tides' } }
    owenWrites(made, `${FULL_TEXT} It would go to https://tideline.example/tide-tables, and ours could stand on https://tideline.example/blog/spring-tides`, { ...FULL, ...pages })
    await days(made, 1)
    assert.deepEqual([theDeal(made).mySite, theDeal(made).myPage, theDeal(made).myTarget], ['https://tideline.example', 'https://tideline.example/blog/spring-tides', 'https://tideline.example/tide-tables'])
    assert.doesNotMatch(made.written.at(-1)!.text, /harborlamp/)

    owenWrites(made, `Better link to ${MY_TARGET}, please.`, { ...FULL, link_to_owner: { page: THEIR_PAGE, target: MY_TARGET } })
    await days(made, 1)
    assert.match(theDeal(made).doubt!, /They name https:\/\/harborlamp\.example\/blog\/status-page-examples, but this swap is about tideline\.example\./)
  })
})

test('when no page of the owner can be read, only the offers that need one wait', async () => {
  for (const [targets, message] of [[[{ url: MY_TARGET, about: null }], /None of the pages under "link_targets" could be read/], [[], /None of your articles could be read on https:\/\/harborlamp\.example\. Is "url" in haystack\.yaml right/]] as const) {
    const made = await world(AUTOPILOT)
    made.tools.config.my_sites[0]!.link_targets = [...targets]
    const web = new Map(made.web)
    for (const address of web.keys()) if (address.includes('harborlamp')) made.web.set(address, { status: 403 })
    owenWrites(made, 'Would you swap links with opsnotes.example?', SITE_ONLY)
    made.theyWrite('kim', 'Kim <kim@seller.example>', 'Links', 'It costs 300 USD.', { kind: 'paid_link' })
    await run(made.tools)
    assert.deepEqual([theDeal(made, 1).status, theDeal(made, 2).status].sort(), ['junk', 'new'])
    assert.ok(made.lines.some((line) => /that didn't work\. Next try in 2 hours/.test(line) && message.test(line)), String(made.lines))
    for (const [address, page] of web) made.web.set(address, page)
    // Every run starts without what the last one has read.
    made.tools.articles.clear()
    await days(made, 1)
    assert.ok(made.db.deals('offered').length === 1 && sent(made) === 1, 'taken up again by itself')
  }
})

describe('settings that change in the middle of a swap', () => {
  test('a site that the owner blocks gets neither a letter nor a link', async () => {
    const agreed = await agreedWorld()
    agreed.tools.config.standards.blocked_sites.push('opsnotes.example')
    theirLinkGoesUp(agreed)
    await days(agreed, 2)
    assert.deepEqual([theDeal(agreed).status, isUp(agreed), letters(agreed)], ['needs_you', false, ['agree']])
    assert.match(theDeal(agreed).note, /opsnotes\.example: it is on your list of blocked sites/)

    const offered = await world(AUTOPILOT)
    owenWrites(offered, 'Would you swap links with opsnotes.example?', SITE_ONLY)
    await run(offered.tools)
    offered.tools.config.standards.blocked_sites.push('opsnotes.example')
    owenWrites(offered, FULL_TEXT, FULL)
    await days(offered, 1)
    assert.deepEqual([theDeal(offered).status, letters(offered)], ['junk', ['offer']])
  })

  test('a daily run finds a new allowance of emails every day', async () => {
    const made = await world(`${AUTOPILOT}limits: { emails_per_day: 2, new_swaps_per_month: 20 }\n`)
    for (let number = 1; number <= 6; number++) made.theyWrite(`t${number}`, `Kim <kim@site${number}.example>`, 'Swap?', 'Would you swap links?', NO_SITES)
    const perDay: number[] = []
    for (let day = 0; day < 3; day++) {
      const before = sent(made)
      await run(made.tools)
      perDay.push(sent(made) - before)
      made.passDays(1)
    }
    assert.deepEqual(perDay, [2, 2, 2])
  })

  test('another link to the same social network is not theirs', async () => {
    const made = await agreedWorld()
    const post = 'https://www.linkedin.com/posts/dana-123'
    made.db.updateDeal(1, { myTarget: post })
    made.web.set(THEIR_PAGE, article('Talking to customers during an incident', ['<a href="https://www.linkedin.com/company/opsnotes">Follow us</a>']))
    await days(made, 6)
    assert.deepEqual([theDeal(made).status, letters(made)], ['waiting_for_their_link', ['agree', 'nudge']])
    assert.equal(theDeal(made).myTarget, post)
  })
})

test('while a pull request waits, words of the owner do not hide it', async () => {
  const made = await agreedWorld()
  const cms = made.tools.cmsFor(made.tools.config.my_sites[0]!)!
  made.tools.cmsFor = () => ({ load: cms.load, save: async () => ({ note: 'Merge https://github.com/a/b/pull/6 to publish the change.', needsOwner: true }) })
  theirLinkGoesUp(made)
  await days(made, 1)
  owenWrites(made, 'Do you take guest posts?', { ...FULL, open_question: 'Do you take guest posts?' })
  await days(made, 1)
  made.ownerWrites('owen', 'No, sorry.')
  await days(made, 2)
  assert.deepEqual([theDeal(made).status, theDeal(made).note], ['ready_to_place', 'Merge https://github.com/a/b/pull/6 to publish the change.'])
  assert.equal(MY_TARGET, theDeal(made).myTarget)
})
