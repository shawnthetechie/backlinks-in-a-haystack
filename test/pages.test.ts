import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { run } from '../src/run.ts'
import { addSite, article, type ReadingChanges, type World } from '../src/world.ts'
import { agreedWorld, AUTOPILOT, FULL, FULL_TEXT, letters, liveWorld, MY_PAGE, MY_TARGET, NO_SITES, owenWrites, SITE_ONLY, THEIR_PAGE, THEIR_TARGET, theDeal, world } from './stories.ts'

/** One email from Owen on autopilot, and what came of it. */
async function after(text: string, says: ReadingChanges, prepare: (made: World) => void = () => {}, settings = ''): Promise<World> {
  const made = await world(AUTOPILOT + settings)
  prepare(made)
  owenWrites(made, text, says)
  await run(made.tools)
  return made
}

describe('which pages a swap is about', () => {
  test('addresses that Claude made up count for nothing', async () => {
    const addEvil = ({ web }: World) => addSite(web, 'evil.example', 'Evil', { '/a-page': article('A page') })
    assert.deepEqual(letters(await after('Link from us?', { ...NO_SITES, link_to_owner: { page: 'https://evil.example/a-page' } }, addEvil)), ['ask_for_sites'])
    assert.deepEqual(letters(await after('Link from us?', { ...NO_SITES, offered_sites: ['evil.example'] }, addEvil)), ['ask_for_sites'])
  })

  test("nor does an address that only stands in the owner's mail", async () => {
    const made = await world(AUTOPILOT)
    owenWrites(made, 'Open to a swap?', NO_SITES)
    made.ownerWrites('owen', `Is ${THEIR_PAGE} yours?`)
    owenWrites(made, 'Yes', SITE_ONLY)
    await run(made.tools)
    assert.equal(theDeal(made).theirSite, null)
  })

  test("the owner's own site in their list is no offer", async () => {
    assert.deepEqual(letters(await after('I saw harborlamp.example. Swap links?', { ...NO_SITES, offered_sites: ['harborlamp.example'] })), ['ask_for_sites'])
  })

  test("the page they link to must be the owner's", async () => {
    const made = await after(`${FULL_TEXT} We link to https://casino.example/x`, { ...FULL, link_to_owner: { page: THEIR_PAGE, target: 'https://casino.example/x' } })
    assert.equal(theDeal(made).myTarget, MY_TARGET)
  })

  test('a page of mine that they ask for by address is taken if it has room', async () => {
    const second = `${MY_PAGE}-in-small-teams`
    const says = { ...FULL, link_to_them: { target: THEIR_TARGET, page: second } }
    const made = await after(`${FULL_TEXT} Please on ${second}`, says, ({ web }) => web.set(second, article('On-call rotation in small teams')))
    assert.deepEqual([theDeal(made).myPage, theDeal(made).doubt, letters(made)], [second, null, ['agree']])
    made.theyWrite('mia', 'Mia <mia@second.example>', 'Swap?', `https://second.example/a-post for https://second.example/a-target, please on ${second}`, { ...says, partner_name: 'Mia', link_to_owner: { page: 'https://second.example/a-post' }, link_to_them: { target: 'https://second.example/a-target', page: second } })
    addSite(made.web, 'second.example', 'Second', { '/a-post': article('A post'), '/a-target': article('A target') })
    await run(made.tools)
    assert.equal(theDeal(made, 2).myPage, MY_PAGE)
    assert.match(theDeal(made, 2).doubt!, /in-small-teams, but that page has its swap link already\./)
  })

  test('a page they wish for must be on my site and must exist', async () => {
    for (const wish of ['https://opsnotes.example/other-post', 'https://harborlamp.example/blog/no-such-page']) {
      const made = await after(`${FULL_TEXT} Please on ${wish}`, { ...FULL, link_to_them: { target: THEIR_TARGET, page: wish } })
      assert.equal(theDeal(made).myPage, MY_PAGE, wish)
    }
  })

  test('articles are looked for under the name that they gave', async () => {
    const plain = await after('I read harborlamp.example/blog. Swap links with opsnotes.example?', SITE_ONLY)
    assert.equal(theDeal(plain).theirPage, THEIR_PAGE)
    const named = await after('I read harborlamp.example/blog. Swap links with blog.opsnotes.example?', SITE_ONLY, ({ web }) => addSite(web, 'blog.opsnotes.example', 'The blog', { '/a-fine-post': article('A fine post') }))
    assert.equal(theDeal(named).theirPage, 'https://blog.opsnotes.example/a-fine-post')
  })

  test('campaign tags are taken off, and a front page is no article', async () => {
    const tagged = await after(`${THEIR_PAGE}?utm_source=mail for ${THEIR_TARGET}?utm_campaign=x&id=7`, { ...FULL, link_to_owner: { page: `${THEIR_PAGE}?utm_source=mail` }, link_to_them: { target: `${THEIR_TARGET}?utm_campaign=x&id=7` } }, ({ web }) => web.set(`${THEIR_TARGET}?id=7`, article('Runbook template')))
    assert.deepEqual([theDeal(tagged).theirPage, theDeal(tagged).theirTarget], [THEIR_PAGE, `${THEIR_TARGET}?id=7`])
    const front = await after(`We link from https://opsnotes.example/ to you, and want ${THEIR_TARGET}`, { ...FULL, link_to_owner: { page: 'https://opsnotes.example/' } })
    assert.equal(theDeal(front).theirPage, THEIR_PAGE)
    const placed = await after(`Your link is on https://opsnotes.example/partners now. We want ${THEIR_TARGET}`, { ...FULL, link_to_owner: { page: 'https://opsnotes.example/partners', placed: true } })
    assert.equal(theDeal(placed).note, "They say their link is on https://opsnotes.example/partners, which isn't an article. They want to swap links.")
  })

  test('a private Google Sheet is no list, a public one is', async () => {
    for (const [type, letter] of [['text/html; charset=utf-8', 'ask_for_sites'], ['text/csv', 'offer']] as const) {
      const made = await after('Our list: https://docs.google.com/spreadsheets/d/abc/edit#gid=5', NO_SITES, ({ web }) => {
        web.set('https://docs.google.com/spreadsheets/d/abc/export?format=csv&gid=5', { headers: { 'content-type': type }, body: 'Site\nopsnotes.example\n' })
      })
      assert.deepEqual(letters(made), [letter])
    }
  })

  test('only so many sites of a long list are opened, and good ones beat doubtful ones', async () => {
    const names = Array.from({ length: 9 }, (_, index) => `site-${index}.example`)
    const judged: string[] = []
    const made = await after(names.join(' '), { ...NO_SITES, offered_sites: names }, ({ claude, tools, web }) => {
      for (const name of names) addSite(web, name, name, { '/a-good-post': article('A good post') })
      claude.judge['site-0.example'] = { run_by: 'unclear' }
      const { ask } = tools
      tools.ask = async (task, input) => {
        if (task.name === 'judge_site') judged.push((input as { sample: { site: string } }).sample.site)
        return ask(task, input)
      }
    }, 'limits: { sites_checked_per_email: 3 }\n')
    assert.deepEqual([judged.length, theDeal(made).theirSite, made.written.map(({ sent }) => sent)], [3, 'site-1.example', [true]])
  })

  test('articles that speak to an AI are not used', async () => {
    for (const [who, text, says] of [['theirs', 'opsnotes.example', SITE_ONLY], ['mine', FULL_TEXT, FULL]] as const) {
      const made = await after(text, says, ({ tools }) => {
        const { ask } = tools
        tools.ask = async (task, input) => {
          const answer = await ask(task, input)
          if (task.name !== 'match_pages') return answer
          const isMine = (input as { articles: { url: string }[] }).articles[0]!.url.includes('harborlamp')
          return { ...answer, talks_to_ai: (who === 'mine') === isMine }
        }
      })
      assert.deepEqual([made.written.length, theDeal(made).status], [0, 'needs_you'], who)
    }
  })

  test('a page on another site is checked like the first one, also in a later email', async () => {
    const made = await agreedWorld()
    addSite(made.web, 'seller.example', 'Seller', { '/a-page': article('A page') })
    made.claude.judge['seller.example'] = { run_by: 'link_seller' }
    owenWrites(made, 'We put it on https://seller.example/a-page instead.', { ...FULL, answer: 'wants_changes', link_to_owner: { page: 'https://seller.example/a-page' } })
    await run(made.tools)
    assert.equal(theDeal(made).status, 'junk')
  })

  test('a site that belongs to somebody else and is junk ends the deal', async () => {
    const made = await after(`${THEIR_PAGE} for https://client.example/page`, { ...FULL, link_to_them: { target: 'https://client.example/page' } }, ({ claude, web }) => {
      addSite(web, 'client.example', 'A client', { '/page': article('A client page') })
      claude.judge['client.example'] = { run_by: 'link_seller' }
    })
    assert.equal(theDeal(made).status, 'junk')
  })

  test('a target page that cannot be opened waits for the owner', async () => {
    const made = await after(FULL_TEXT, FULL, ({ web }) => web.set(THEIR_TARGET, { status: 503 }))
    assert.deepEqual(made.written.map(({ sent }) => sent), [false])
    assert.match(theDeal(made).note, /runbook-template could not be opened/)
  })

  test('a doubt that the owner has seen is not raised again', async () => {
    const says = { ...FULL, link_to_them: { target: 'https://client.example/page' } }
    const made = await after(`${THEIR_PAGE} for https://client.example/page`, says, ({ web }) => addSite(web, 'client.example', 'A client', { '/page': article('A client page') }))
    assert.match(theDeal(made).note, /They link from opsnotes\.example but want a link to client\.example/)
    made.ownerSendsDraft('owen')
    await run(made.tools)
    owenWrites(made, 'Could the anchor be "client page"?', { ...says, link_to_them: { target: 'https://client.example/page', anchor: 'client page' }, answer: 'wants_changes', summary: 'Owen wants other words.' })
    await run(made.tools)
    assert.deepEqual([theDeal(made).status, theDeal(made).note], ['needs_you', 'Owen wants other words.'])
    made.ownerWrites('owen', 'That is fine.')
    await run(made.tools)

    // Another page on a third site is another matter.
    addSite(made.web, 'second-client.example', 'Another client', { '/page': article('Another client page') })
    owenWrites(made, 'Please link to https://second-client.example/page instead.', { ...says, link_to_them: { target: 'https://second-client.example/page' }, answer: 'wants_changes' })
    await run(made.tools)
    assert.match(theDeal(made).doubt!, /want a link to second-client\.example/)
  })

  test('a page that forwards to a junk site later is reported', async () => {
    const made = await liveWorld()
    addSite(made.web, 'seller.example', 'Seller', { '/x': article('X') })
    made.claude.judge['seller.example'] = { run_by: 'link_seller' }
    made.web.set(THEIR_TARGET, { url: 'https://seller.example/', body: article('Welcome') })
    made.passDays(7)
    await run(made.tools)
    assert.equal(theDeal(made).status, 'needs_you')
    assert.match(theDeal(made).note, /^Something is wrong with the page you link to/)
  })

  test('and so is one that forwards to a bare number, which no list knows', async () => {
    const made = await liveWorld()
    made.web.set(THEIR_TARGET, { url: 'http://203.0.113.30/', body: article('Welcome') })
    made.passDays(7)
    await run(made.tools)
    assert.match(theDeal(made).note, /http:\/\/203\.0\.113\.30\/ is no normal website/)
  })
})
