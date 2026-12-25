import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { BadConfig, loadConfig, parseConfig } from '../src/config.ts'
import { createScreen, searchFor } from '../src/finder.ts'
import { createChannel } from '../src/social.ts'
import { fakeServices } from './services.ts'

const SMALLEST = `
me: { name: Dana }
my_sites: [{ url: https://harborlamp.example, about: Harborlamp makes status pages for small software teams. }]
`
process.env.TEST_KEY = 'secret'
process.env.TEST_HOOK = 'https://hook.example/x'

describe('the config', () => {
  test('starts out careful: no email, no edit and no post without the owner', () => {
    const { autopilot, swap, my_sites } = parseConfig(SMALLEST)
    assert.deepEqual(autopilot, { send_replies: false, edit_my_site: false, share_posts: false })
    assert.equal(swap.who_goes_first, 'them')
    assert.deepEqual(my_sites[0]!.cms, { type: 'manual' })
    const [site] = parseConfig(SMALLEST.replace(' }]', ', cms: { type: github, repo: dana/site, path: "blog/{slug}.md" } }]')).my_sites
    assert.ok(site!.cms.type === 'github' && site!.cms.pull_request, 'the owner merges')
  })

  test('the example file is valid and shows the real defaults', () => {
    const { me: _me, my_sites: _sites, ...shown } = parseConfig(readFileSync(join(import.meta.dirname, '../haystack.example.yaml'), 'utf8'))
    const { me, my_sites, ...defaults } = parseConfig(SMALLEST)
    assert.deepEqual(shown, defaults)
  })

  const mistakes: [string, string, RegExp][] = [
    ['a misspelled setting', `${SMALLEST}autopilot: { send_reply: true }`, /autopilot: .*send_reply/],
    ['a secret in place of its name', `${SMALLEST}metrics: { type: ahrefs, key_env: sk-abc123 }`, /metrics\.key_env: must be the NAME of a variable/],
    ['a site without its scheme', SMALLEST.replace('https://', ''), /my_sites\.0\.url: must be a full address/],
    ['a link target without its site', SMALLEST.replace(' }]', ', link_targets: [/blog/my-post] }]'), /link_targets\.0: must be a full address .*, or "url" and "about"/],
    ['what a link target is about, in one word', SMALLEST.replace(' }]', ', link_targets: [{ url: https://x.com/dana/1, about: hey }] }]'), /link_targets\.0\.about: should say in a few words/],
    ['a missing setting', SMALLEST.replace(' }]', ', cms: wordpress }]'), /my_sites\.0\.cms\.username: is missing/],
    ['"yes", which is a word in YAML', `${SMALLEST}autopilot: { send_replies: yes }`, /autopilot\.send_replies: must be true or false/],
    ['a number without quotes', `${SMALLEST}social: [{ type: buffer, channel: 42 }]`, /social\.0\.channel: must be in quotes/],
    ['an unknown kind', `${SMALLEST}metrics: moz`, /metrics\.type: must be one of: none, ahrefs_free, ahrefs, semrush, dataforseo$/],
    ['an empty file', '', /file: is missing/],
    ['somebody else\'s page as link target', SMALLEST.replace(' }]', ', link_targets: [https://x.com/dana/1] }]'), /add a line "about"/],
    ['a typo in the address of the site', SMALLEST.replace('harborlamp.example', 'harborlamp.con'), /my_sites\.0\.url: is not the address of a public website/],
    ['one site where a list belongs', `${SMALLEST}standards: { blocked_sites: spam.example }`, /standards\.blocked_sites: must be a list in brackets/],
    ['a value that is not on offer', `${SMALLEST}swap: { who_goes_first: they }`, /swap\.who_goes_first: must be one of: them, me$/],
    ['a line that is there twice', `${SMALLEST}metrics: none\nmetrics: ahrefs_free\n`, /Line 5 repeats a setting from further up/],
    ['a colon in a sentence', 'me:\n  name: Dana: the owner\n', /colon in the text in line 2, put the whole text in quotes/],
    ['a space too few', 'me:\n  name: Dana\n signature: Dana\n', /can be line 3 or one below it\. If you removed a "#", remove the space/],
    ['a bracket that is missing', 'me: {', /Every { needs a }/],
    ['other broken YAML', 'me: "Dana', /Look at line 1: Missing closing "quote/],
  ]
  for (const [name, text, message] of mistakes) {
    test(`explains ${name}`, () => assert.throws(() => parseConfig(text), (error) => error instanceof BadConfig && message.test(error.message)))
  }

  test('what is commented out counts as left out, and a name is enough where nothing else is needed', () => {
    const { autopilot, swap, my_sites, finder, metrics } = parseConfig(`${SMALLEST.replace(' }]', ', cms: manual, link_targets: }]')}
autopilot:
  # send_replies: true
swap: { link_rel: }
finder: jev
metrics: ahrefs_free
`)
    const defaults = parseConfig(SMALLEST)
    assert.deepEqual([autopilot, swap, my_sites], [defaults.autopilot, defaults.swap, defaults.my_sites])
    assert.deepEqual(finder, { type: 'jev', via: 'typesafe', key_env: 'JEV_API_KEY' })
    assert.deepEqual(metrics, { type: 'ahrefs_free', key_env: 'AHREFS_API_KEY' })
  })

  test('a social post of the owner can be a link target once it is described', () => {
    const { my_sites } = parseConfig(SMALLEST.replace(' }]', ', link_targets: [{ url: https://x.com/dana/1, about: How we cut our on-call load in half }] }]'))
    assert.equal(my_sites[0]!.link_targets[0]!.url, 'https://x.com/dana/1')
  })
})

test('what the example leaves to the owner has to be filled in', () => {
  const folder = mkdtempSync(join(tmpdir(), 'haystack-'))
  const path = join(folder, 'haystack.yaml')
  const example = readFileSync(join(import.meta.dirname, '../haystack.example.yaml'), 'utf8')
  try {
    writeFileSync(path, example)
    assert.throws(() => loadConfig(path), /still has the example in it\. Fill in: me\.name, my_sites\.url, my_sites\.about$/)
    writeFileSync(path, example.replace('Your Name', 'Dana').replace('https://example.com', 'https://harborlamp.example'))
    assert.throws(() => loadConfig(path), /Fill in: my_sites\.about$/)
    writeFileSync(path, SMALLEST)
    assert.equal(loadConfig(path).me.name, 'Dana')
  } finally {
    rmSync(folder, { recursive: true })
  }
})

describe('finding emails', () => {
  test('Gmail searches for the usual words and the owner\'s own ones', () => {
    const query = searchFor(parseConfig(`${SMALLEST}search: { extra_words: ['pinky "swap"'] }`), 7)
    assert.match(query, /^newer_than:7d -from:me \{"backlink" .*"link exchange".* "pinky swap"\}$/)
    assert.equal(searchFor(parseConfig(`${SMALLEST}finder: jev`), 7), 'newer_than:7d -from:me -category:social -category:forums', 'Jev looks at everything itself')
  })

  test('Jev decides from the first lines, and a doubt counts as a yes', async (context) => {
    const { finder } = parseConfig(`${SMALLEST}finder: { type: jev, via: openrouter, key_env: TEST_KEY }`)
    const preview = { threadId: 't', from: 'a@b.example', subject: 'Hello', snippet: 'I loved your article' }
    for (const [noul, opens] of [[0.9, true], [0.3, true], [0.02, false], [undefined, true]] as const) {
      const calls = fakeServices(context, { 'https://openrouter.ai/api/v1/decisions': { answers: { link_offer: { type: 'noul', noul } } } })
      assert.equal(await createScreen(finder)!(preview), opens)
      assert.deepEqual((calls[0]!.body as { state: unknown }).state, { from: 'a@b.example', subject: 'Hello', first_lines: 'I loved your article' })
      context.mock.restoreAll()
    }
  })
})

describe('social channels', () => {
  const page = { url: 'https://opsnotes.example/a', title: 'A title', summary: 'A summary' }
  const channel = (settings: string) => createChannel(parseConfig(`${SMALLEST}social: [${settings}]`).social[0]!)

  test('Bluesky gets a post with a link card', async (context) => {
    const calls = fakeServices(context, {
      'https://bsky.social/xrpc/com.atproto.server.createSession': { did: 'did:plc:me', accessJwt: 'jwt' },
      'https://bsky.social/xrpc/com.atproto.repo.createRecord': { uri: 'at://did:plc:me/app.bsky.feed.post/3k' },
    })
    assert.equal(await channel('{ type: bluesky, handle: "@dana.example", password_env: TEST_KEY }').post('Worth a read.', page), 'https://bsky.app/profile/did:plc:me/post/3k')
    assert.deepEqual(calls[0]!.body, { identifier: 'dana.example', password: 'secret' })
    const { record } = calls[1]!.body as { record: { text: string; embed: { external: { uri: string } } } }
    assert.deepEqual([record.text, record.embed.external.uri, calls[1]!.headers.get('authorization')], ['Worth a read.', page.url, 'Bearer jwt'])
  })

  describe('Buffer', () => {
    /** Answers like Buffer, for an account with two teams. */
    function buffer(context: TestContext, createPost: object = { post: { id: '1' } }): object[] {
      const posted: object[] = []
      const channels: Record<string, object[]> = {
        o1: [{ id: '42', name: 'Dana Whitlock', service: 'linkedin' }, { id: '43', name: 'harborlamp', service: 'twitter' }],
        o2: [{ id: '44', name: 'Harborlamp', service: 'facebook' }, { id: '45', name: 'On-call people', service: 'facebook' }],
      }
      context.mock.method(globalThis, 'fetch', async (_url: string, { body }: RequestInit) => {
        const { query, variables: { input } } = JSON.parse(String(body)) as { query: string; variables: { input: { organizationId: string } } }
        if (query.startsWith('mutation')) posted.push(input)
        return Response.json({ data: query.startsWith('mutation') ? { createPost } : query.includes('ChannelsInput') ? { channels: channels[input.organizationId] } : { account: { organizations: [{ id: 'o1' }, { id: 'o2' }] } } })
      })
      return posted
    }
    const to = (name: string) => channel(`{ type: buffer, channel: ${name}, key_env: TEST_KEY }`)

    test('gets a post for the channel with that name, network or id', async (context) => {
      const posted = buffer(context)
      assert.equal(to('linkedin').name, 'Buffer linkedin')
      for (const name of ['LinkedIn', 'X', 'On-call people', '"45"']) await to(name).post('Worth a read.', page)
      assert.deepEqual(posted.map((input) => (input as { channelId: string }).channelId), ['42', '43', '45', '45'])
      assert.deepEqual(posted[0], { channelId: '42', schedulingType: 'automatic', mode: 'addToQueue', text: `Worth a read.\n\n${page.url}`, aiAssisted: true })
    })

    test('says which channels there are when it is not clear which one is meant', async (context) => {
      const posted = buffer(context)
      await assert.rejects(to('facebook').post('Worth a read.', page), /Buffer has 2 channels "facebook"\. Name one of these in the settings: "Dana Whitlock" \(linkedin, 42\), /)
      await assert.rejects(to('mastodon').post('Worth a read.', page), /Buffer has no channel "mastodon"/)
      assert.deepEqual(posted, [])
    })

    test('answers politely when something goes wrong, and that is an error too', async (context) => {
      buffer(context, { message: 'Queue is full' })
      await assert.rejects(to('linkedin').post('Worth a read.', page), /Queue is full/)
      context.mock.restoreAll()
      fakeServices(context, { 'https://api.buffer.com': { data: null, errors: [{ message: 'Not authorized' }] } })
      await assert.rejects(to('linkedin').post('Worth a read.', page), /Buffer: Not authorized/)
    })
  })

  test('a webhook gets everything as JSON', async (context) => {
    const calls = fakeServices(context, { 'https://hook.example/x': 'ok' })
    const { name, post } = channel('{ type: webhook, url_env: TEST_HOOK }')
    assert.equal(name, 'webhook TEST_HOOK', 'two webhooks have two names')
    await post('Worth a read.', page)
    assert.deepEqual(calls[0]!.body, { type: 'link.live', text: 'Worth a read.', url: page.url, title: 'A title' })
  })
})
