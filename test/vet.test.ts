import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { parseConfig } from '../src/config.ts'
import { ServiceDown, ServiceError } from '../src/http.ts'
import type { Judgement } from '../src/llm/tasks.ts'
import { describeReport, pickPromising, type SiteReport, vetSites, verdict } from '../src/vet/index.ts'
import { publicLookups } from '../src/vet/lookups.ts'
import { createMetrics, type Metrics, type Numbers } from '../src/vet/metrics.ts'
import { lookAt } from '../src/vet/sample.ts'
import { topicOf } from '../src/vet/topics.ts'
import { inParallel } from '../src/parallel.ts'
import type { FetchPage } from '../src/web/fetch.ts'
import { addSite, article, createWorld, type World } from '../src/world.ts'
import { fakeServices } from './services.ts'

const CONFIG = `
me: { name: Dana }
my_sites: [{ url: https://harborlamp.example, about: Harborlamp makes status pages for small software teams. }]
`
type Findings = Parameters<typeof verdict>[1]
type Opened = Extract<Findings['look'], { opened: true }>

const judgement: Judgement = { what_it_is: 'A blog about servers.', topic: 'software', run_by: 'real_business_or_person', open_to_anyone: false, evidence: 'named team', readers: 'overlapping', talks_to_ai: false }

/** A decent site, with whatever makes it different. */
function findings({ look, ...changes }: Partial<Omit<Findings, 'look'>> & { look?: Partial<Opened> } = {}): Findings {
  return {
    look: { opened: true, forwardsTo: null, articlesRead: 6, outgoing: [], casino: null, sample: { site: 'a.example', title: '', description: '', text: '', articles: [], otherArticles: [], sellsLinks: [] }, ...look },
    judgement, harmful: new Set(), ageMonths: 60, ...changes,
  }
}
const judge = (found: Findings, measured: (Numbers & { metrics: Metrics }) | null = null, settings = '') => verdict('a.example', found, measured, parseConfig(CONFIG + settings))
const link = (href: string, text = 'a link') => ({ href, text })

describe('the verdict', () => {
  test('is good for a decent site', () => assert.deepEqual(judge(findings()), { verdict: 'good', reasons: [] }))

  const junk: [string, Findings][] = [
    ['public lists name it', findings({ harmful: new Set(['a.example']) })],
    ['a site made for selling links', findings({ judgement: { ...judgement, run_by: 'link_seller' } })],
    ['a topic the owner rules out', findings({ judgement: { ...judgement, topic: 'loans' } })],
    ['text that steers AI tools', findings({ judgement: { ...judgement, talks_to_ai: true } })],
    ['two links to casinos', findings({ look: { outgoing: [link('https://lucky-casino.example/'), link('https://shop.example/', 'online slots')] } })],
    ['links to two sites that public lists name', findings({ harmful: new Set(['x.example', 'y.example']), look: { outgoing: [link('https://x.example/'), link('https://y.example/')] } })],
    ['casinos in every tenth post', findings({ look: { casino: { posts: 100, of: 1000 } } })],
    ['a site that is gone', findings({ look: { opened: false, gone: true, problem: 'there is no such site' } as never })],
  ]
  for (const [name, found] of junk) test(`is junk for ${name}`, () => assert.equal(judge(found).verdict, 'junk'))

  const maybe: [string, Findings][] = [
    ['one odd link', findings({ look: { outgoing: [link('https://lucky-casino.example/')] } })],
    ['a few casino posts', findings({ look: { casino: { posts: 8, of: 1000 } } })],
    ['a site that is down', findings({ look: { opened: false, gone: false, problem: 'status 503' } as never })],
    ['no readable article', findings({ look: { articlesRead: 0 } })],
    ['a site that forwards elsewhere', findings({ look: { forwardsTo: 'b.example' } })],
    ['an unclear owner', findings({ judgement: { ...judgement, run_by: 'unclear' } })],
    ['a platform that is open to anyone', findings({ judgement: { ...judgement, open_to_anyone: true } })],
    ['other readers', findings({ judgement: { ...judgement, readers: 'different' } })],
    ['a young domain', findings({ ageMonths: 3 })],
  ]
  for (const [name, found] of maybe) test(`is maybe for ${name}`, () => assert.equal(judge(found).verdict, 'maybe'))

  test('does not fall for idioms, help lines or a single word in a big archive', () => {
    const outgoing = [link('https://news.example/1', 'We are betting on Postgres'), link('https://www.gamblingtherapy.org/', 'help with gambling'), link('https://b.example/', 'betting that it holds')]
    assert.deepEqual(judge(findings({ look: { outgoing: outgoing.slice(0, 1), casino: { posts: 3, of: 400 } } })).reasons, [])
    assert.deepEqual(judge(findings({ look: { outgoing } })).reasons, [])
  })

  test('uses numbers when there are some, with the minimum of the service or of the owner', () => {
    const metrics = { usualMinimum: 20 } as Metrics
    assert.equal(judge(findings(), { authority: 25, visits: 5000, metrics }).verdict, 'good')
    assert.equal(judge(findings(), { authority: 12, visits: 5000, metrics }).verdict, 'junk')
    assert.equal(judge(findings(), { authority: 12, visits: 5000, metrics }, 'standards: { min_authority: 10 }').verdict, 'good')
    assert.equal(judge(findings(), { authority: 25, visits: 10, metrics }).verdict, 'junk')
    assert.equal(judge(findings(), { authority: 25, visits: null, metrics }).verdict, 'good')
    assert.equal(judge(findings(), { authority: null, visits: null, metrics }).verdict, 'maybe')
    assert.deepEqual([[20, 300], [19, 300], [20, 299]].map(([authority, visits]) => judge(findings(), { authority: authority!, visits: visits!, metrics }).verdict), ['good', 'junk', 'junk'], 'the minimum itself is enough')
  })

  test('few visits are only a doubt when they were counted in one country', () => {
    const { verdict, reasons } = judge(findings(), { authority: 25, visits: 10, metrics: { usualMinimum: 12, country: 'US' } as Metrics })
    assert.deepEqual([verdict, reasons], ['maybe', ['it gets about 10 visits a month from desktops in US, and nothing is known about other countries']])
  })

  test('casinos in the archive count by their share, and only for owners who mind', () => {
    const judged = (posts: number, of: number, settings = '') => judge(findings({ look: { casino: { posts, of } } }), null, settings).verdict
    assert.deepEqual([judged(5, 5000), judged(4, 10), judged(5, 1000), judged(49, 1000), judged(50, 1000), judged(500, 1000, 'standards: { never: [adult] }')], ['good', 'good', 'maybe', 'maybe', 'junk', 'good'])
  })
})

describe('telling words', () => {
  const never = parseConfig(CONFIG).standards.never

  test('are found in names, titles and addresses, however they are joined', () => {
    for (const [topic, texts] of Object.entries({
      gambling: ['lucky-casino99.example', 'bestonlinecasino.example', 'https://a.example/best_casino_bonus', 'Sports betting tips', 'sportsbettingnickel.example', 'online slots', 'slot gacor', 'poker sites', 'not on GamStop', 'togelhk.example'],
      adult: ['pornhub.example', 'xxx videos', 'escort-agency.example', 'sex cams'],
      pharmacy: ['Buy Viagra', 'cheapcialis.example', 'cialis 20mg', 'buy xanax online'],
      loans: ['payday-loans.example', 'paydayloans.example', 'Loans online', 'bad credit loans'],
      crypto: ['crypto casino', 'memecoin', 'Buy Bitcoin now'],
      essay_writing: ['write my essay', 'Essay writing service', 'buyessays.example'],
      piracy: ['free torrents', 'nulled plugins', 'watch the new film online free'],
    })) for (const text of texts) assert.ok(topicOf(text, never), `${text} should count as ${topic}`)
  })

  test('are not found inside honest words', () => {
    for (const text of [
      'Ask a specialist', 'commercialise your research', 'Socialist history', 'Fulmarus glacialis', 'Essex Campus tour', 'Siriporn K.', 'Pornic, France', 'aiding and abetting',
      'taigaming.example', 'Torrent Power Ltd', 'How BitTorrent works', 'Essay writing tips for students', 'a free slot in my diary', 'time slots', 'Tramadol side effects', 'student loans explained',
      'We are betting on Postgres', 'Ford Escort', 'crypto libraries for Node',
    ]) assert.equal(topicOf(text, never), null, text)
  })

  test('only count when the owner minds the topic', () => assert.equal(topicOf('lucky-casino.example', ['loans']), null))
})

describe('checking sites', () => {
  const world = (settings = '', options = {}): Promise<World> => createWorld(CONFIG + settings, options)
  const vet = ({ tools }: World, ...sites: string[]): Promise<SiteReport[]> => vetSites(tools, sites, tools.config.my_sites[0]!)

  test('asks for no numbers about sites that already failed, and keeps reports for a month', async () => {
    const measured: string[][] = []
    const metrics: Metrics = { credit: '', usualMinimum: 20, measure: async (sites) => (measured.push(sites), new Map(sites.map((site) => [site, { authority: 40, visits: 900 }]))) }
    const made = await world('', { metrics })
    for (const site of ['good.example', 'seller.example']) addSite(made.web, site, site, { '/an-article': article('An article') })
    made.claude.judge['seller.example'] = { run_by: 'link_seller' }
    const reports = await vet(made, 'seller.example', 'good.example', 'lucky-casino.example')
    assert.deepEqual(reports.map(({ site, verdict }) => [site, verdict]), [['seller.example', 'junk'], ['good.example', 'good'], ['lucky-casino.example', 'junk']])
    assert.deepEqual(measured, [['good.example']])
    await vet(made, 'good.example')
    assert.equal(measured.length, 1)
    made.passDays(31)
    await vet(made, 'good.example')
    assert.equal(measured.length, 2)
  })

  test('a site that was down gets another look the next time', async () => {
    const made = await world()
    made.web.set('https://good.example/', { status: 503 })
    assert.equal((await vet(made, 'good.example'))[0]!.verdict, 'maybe')
    addSite(made.web, 'good.example', 'Good', { '/an-article': article('An article') })
    assert.equal((await vet(made, 'good.example'))[0]!.verdict, 'good')
  })

  test("the owner's own lists also win over an old report", async () => {
    const made = await world()
    addSite(made.web, 'good.example', 'Good', { '/an-article': article('An article') })
    assert.equal((await vet(made, 'good.example'))[0]!.verdict, 'good')
    made.tools.config = parseConfig(`${CONFIG}standards: { blocked_sites: [good.example] }`)
    assert.equal((await vet(made, 'good.example'))[0]!.verdict, 'junk')
  })

  test('sites are found under www, and under a name that somebody mentioned', async () => {
    const made = await world()
    made.web.set('https://www.shop.example/', article('A shop'))
    made.web.set('https://www.shop.example/sitemap.xml', '<url><loc>https://www.shop.example/an-article</loc></url>')
    made.web.set('https://www.shop.example/an-article', article('An article'))
    assert.equal((await vet(made, 'shop.example'))[0]!.verdict, 'good')
    addSite(made.web, 'notes.blog.example', 'Notes', { '/an-article': article('An article') })
    const [named] = await vetSites(made.tools, ['blog.example'], made.tools.config.my_sites[0]!, () => 'https://notes.blog.example/an-article')
    assert.equal(named!.verdict, 'good')
    assert.equal((await vet(made, 'blog.example'))[0]!.verdict, 'good', 'and the report is kept')
  })

  test('without a connection no site is called junk', async () => {
    const made = await world()
    made.tools.fetchPage = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }
    assert.deepEqual((await vet(made, 'gone.example'))[0]!.reasons, ['there is no such site'])
    made.tools.lookups.isUnknown = async () => false
    const [{ verdict, reasons } = { verdict: '', reasons: [''] }] = await vet(made, 'fine.example')
    assert.deepEqual([verdict, reasons], ['maybe', ['it could not be opened: its name could not be looked up']])
  })

  test('names in other alphabets stand next to their plain spelling', async () => {
    const made = await world()
    addSite(made.web, 'xn--mller-kva.example', 'Müller', { '/an-article': article('An article') })
    assert.match(describeReport((await vet(made, 'xn--mller-kva.example'))[0]!), /^müller\.example \(xn--mller-kva\.example\): /)
  })

  test('a service for numbers that nobody can use stops the run, and one odd site does not', async () => {
    for (const [status, stops] of [[0, true], [401, true], [402, true], [403, true], [429, true], [400, false], [408, false], [500, false]] as const) {
      const made = await world('', { metrics: { credit: '', usualMinimum: 20, measure: async () => { throw new ServiceError('no', status) } } })
      addSite(made.web, 'good.example', 'Good', { '/an-article': article('An article') })
      await assert.rejects(vet(made, 'good.example'), (error) => (error instanceof ServiceDown) === stops, String(status))
    }
  })

  test("the owner's own lists come first", async () => {
    const made = await world('standards: { blocked_sites: [bad.example], trusted_sites: [https://www.friend.example/] }\n')
    assert.deepEqual((await vet(made, 'bad.example', 'friend.example', 'medium.com')).map(({ verdict }) => verdict), ['junk', 'good', 'junk'])
  })

  test('numbers never stand without the credit that their source asks for', async () => {
    process.env.TEST_KEY = 'secret'
    const { credit } = createMetrics(parseConfig(`${CONFIG}metrics: { type: ahrefs_free, key_env: TEST_KEY }`).metrics)!
    const made = await world('', { metrics: { credit, usualMinimum: 20, measure: async () => new Map([['good.example', { authority: 52.4, visits: 14000 }], ['weak.example', { authority: 3, visits: null }]]) } })
    for (const site of ['good.example', 'weak.example', 'new.example']) addSite(made.web, site, site, { '/an-article': article('An article') })
    assert.deepEqual((await vet(made, 'good.example', 'weak.example', 'new.example')).map(describeReport), [
      'good.example: good.example (authority 52, 14,000 visits a month; Domain Rating by Ahrefs, https://ahrefs.com/)',
      'weak.example: its authority is 3, below 20 (authority 3; Domain Rating by Ahrefs, https://ahrefs.com/)',
      'new.example: the metrics service does not know it',
    ])
    assert.match(describeReport((await vet(made, 'good.example'))[0]!), /Domain Rating by Ahrefs/, 'a report from the store has it too')
  })

  test('long lists are cut down to the strongest sites', async () => {
    const metrics: Metrics = { credit: '', usualMinimum: 20, measure: async (sites) => new Map(sites.map((site) => [site, { authority: Number(/\d+/.exec(site)![0]), visits: null }])) }
    const made = await world('', { metrics })
    const sites = Array.from({ length: 30 }, (_, index) => `site${index}.example`)
    assert.deepEqual(await pickPromising(made.tools, [...sites, 'lucky-casino99.example'], 3), ['site29.example', 'site28.example', 'site27.example'])
  })
})

describe('looking at a site', () => {
  test('sees the links in its articles, counts casino posts and notices that it sells space', async () => {
    const { web, tools } = await createWorld(CONFIG)
    addSite(web, 'blog.example', 'A blog', { '/first-article': article('First', ['Buy <a href="https://shop.example/x">cheap flights</a> or <a href="https://x.com/share">share</a>']) })
    web.set('https://blog.example/', article('A blog', ['<a href="/write-for-us">Write for us</a> <a href="/pricing">Our app</a> <a href="https://ads.example/">Advertise in the paper</a>']))
    web.set('https://blog.example/pricing', article('Our app', ['It costs $20 a month.']))
    web.set('https://ads.example/', article('The paper', ['A page costs $900.']))
    web.set('https://blog.example/write-for-us', article('Write for us', ['A sponsored post costs $90, casino $150.']))
    const count = (total: number) => ({ headers: { 'x-wp-total': String(total) }, body: '[]' })
    web.set('https://blog.example/wp-json/wp/v2/posts?per_page=1&_fields=id', count(200))
    web.set('https://blog.example/wp-json/wp/v2/posts?per_page=1&_fields=id&search=casino', count(12))
    const look = await lookAt(tools.fetchPage, 'blog.example')
    assert.ok(look.opened)
    assert.deepEqual(look.casino, { posts: 12, of: 200 })
    assert.deepEqual(look.sample.articles, [{ title: 'First', links: ['"cheap flights" to shop.example'] }])
    assert.deepEqual(look.sample.sellsLinks, ['A sponsored post costs $90, casino $150.'])
  })

  test('opens articles from the whole archive, because link sellers put clean ones on top', async () => {
    const { web, tools } = await createWorld(CONFIG)
    addSite(web, 'blog.example', 'A blog', Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`/post-${String(index).padStart(2, '0')}`, article(`Post ${index}`)])))
    const look = await lookAt(tools.fetchPage, 'blog.example')
    assert.ok(look.opened)
    assert.deepEqual(look.sample.articles.map(({ title }) => title), ['Post 0', 'Post 6', 'Post 12', 'Post 17', 'Post 23', 'Post 29'])
  })

  test('tells a site that is gone from one that does not answer, and says where one forwards to', async () => {
    const failing = (codeFor: (url: string) => string): FetchPage => async (url) => { throw Object.assign(new Error(codeFor(url)), { code: codeFor(url) }) }
    assert.deepEqual(await lookAt(failing(() => 'ENOTFOUND'), 'a.example'), { opened: false, gone: true, problem: 'there is no such site' })
    assert.deepEqual(await lookAt(failing((url) => (url.includes('www') ? 'ENOTFOUND' : 'ETIMEDOUT')), 'a.example'), { opened: false, gone: false, problem: 'ETIMEDOUT' })
    const look = await lookAt(async (url) => ({ url: url === 'https://a.example/' ? 'https://b.example/' : url, status: 200, headers: {}, body: article('B'), truncated: false }), 'a.example')
    assert.equal(look.opened && look.forwardsTo, 'b.example')
  })

  test('sends Claude a sample of a bearable size, whatever is on the site', async () => {
    const { web, tools } = await createWorld(CONFIG)
    const flood = 'word '.repeat(2000)
    const links = Array.from({ length: 50 }, (_, index) => `<a href="https://s${index}.example/">${flood}</a>`)
    addSite(web, 'blog.example', flood, Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`/${'long-'.repeat(200)}${index}`, article(flood, links)])))
    const look = await lookAt(tools.fetchPage, 'blog.example')
    assert.ok(look.opened && JSON.stringify(look.sample).length < 20_000)
  })
})

test('work that is done side by side ends with the first failure', async () => {
  const done: number[] = []
  await inParallel([1, 2, 3, 4, 5], 2, async (item) => void done.push(item))
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5])
  let count = 0
  await assert.rejects(inParallel([1, 2, 3, 4, 5, 6, 7, 8], 2, async () => {
    count++
    throw new Error('no credit')
  }), /no credit/)
  assert.equal(count, 2, 'one per place, and nothing after the failure')
})

describe('metrics services', () => {
  process.env.TEST_KEY = 'secret'
  const measure = (settings: string, sites: string[]) => createMetrics(parseConfig(`${CONFIG}metrics: ${settings}`).metrics)!.measure(sites)

  test('Ahrefs, the free Domain Rating', async (context) => {
    const calls = fakeServices(context, { 'https://api.ahrefs.com/v3/public/domain-rating-free': { domain_rating: { targets: [{ target: 'https://a.example/', domain_rating: 41 }, { target: 'https://b.example/', domain_rating: null }] } } })
    assert.deepEqual([...await measure('{ type: ahrefs_free, key_env: TEST_KEY }', ['a.example', 'b.example'])], [['a.example', { authority: 41, visits: null }], ['b.example', { authority: null, visits: null }]])
    assert.equal(calls[0]!.headers.get('authorization'), 'Bearer secret')
  })

  test('Ahrefs with a plan, a hundred sites per call', async (context) => {
    const sites = Array.from({ length: 150 }, (_, index) => `s${index}.example`)
    const calls = fakeServices(context, { 'https://api.ahrefs.com/v3/batch-analysis': { targets: [{ url: 'https://s7.example/', domain_rating: 30, org_traffic: 800 }] } })
    const numbers = await measure('{ type: ahrefs, key_env: TEST_KEY }', sites)
    assert.deepEqual([numbers.get('s7.example'), numbers.get('s1.example')], [{ authority: 30, visits: 800 }, undefined])
    assert.deepEqual(calls.map(({ body }) => (body as { targets: unknown[] }).targets.length), [100, 50])
  })

  test('Semrush', async (context) => {
    fakeServices(context, { 'https://api.semrush.com/apis/v4/backlinks/v1/overview?url=a.example': { data: { score: 33 } }, 'https://api.semrush.com/apis/v4/domain-analytics/v1/domain-summaries/monthly?url=a.example': { data: { metrics: { organic_traffic: 1200 } } } })
    assert.deepEqual([...await measure('{ type: semrush, key_env: TEST_KEY }', ['a.example'])], [['a.example', { authority: 33, visits: 1200 }]])
  })

  test('DataForSEO, and an error that hides behind a normal answer', async (context) => {
    const ok = { status_code: 20000, status_message: 'Ok.' }
    fakeServices(context, {
      'https://api.dataforseo.com/v3/backlinks/bulk_ranks/live': { ...ok, tasks: [{ ...ok, result: [{ items: [{ target: 'a.example', rank: 21 }] }] }] },
      'https://api.dataforseo.com/v3/dataforseo_labs/google/bulk_traffic_estimation/live': { ...ok, tasks: [{ ...ok, result: [{ items: [{ target: 'a.example', metrics: { organic: { etv: 640.2 } } }] }] }] },
    })
    const settings = '{ type: dataforseo, login_env: TEST_KEY, password_env: TEST_KEY }'
    assert.deepEqual([...await measure(settings, ['a.example', 'b.example'])], [['a.example', { authority: 21, visits: 640.2 }], ['b.example', { authority: null, visits: null }]])
    context.mock.restoreAll()
    fakeServices(context, { 'https://api.dataforseo.com/': { ...ok, tasks: [{ status_code: 40200, status_message: 'Payment Required.' }] } })
    await assert.rejects(measure(settings, ['a.example']), (error) => error instanceof ServiceError && error.status === 402 && /Payment Required/.test(error.message))
  })

  test('are asked with the key and for the scale and country of the settings', async (context) => {
    Object.assign(process.env, { TEST_LOGIN: 'me', TEST_PASSWORD: 'pw' })
    let calls = fakeServices(context, { 'https://': { status_code: 20000, tasks: [] } })
    await measure('{ type: dataforseo, login_env: TEST_LOGIN, password_env: TEST_PASSWORD }', ['a.example'])
    assert.equal(calls[0]!.headers.get('authorization'), `Basic ${Buffer.from('me:pw').toString('base64')}`)
    assert.deepEqual(calls[0]!.body, [{ targets: ['a.example'], rank_scale: 'one_hundred' }])
    context.mock.restoreAll()
    calls = fakeServices(context, { 'https://': {} })
    await measure('{ type: semrush, key_env: TEST_KEY, country: DE }', ['a.example'])
    assert.deepEqual([calls[0]!.headers.get('authorization'), new URL(calls[1]!.url).searchParams.get('country')], ['Apikey secret', 'DE'])
  })
})

describe('public lists', () => {
  test('find gambling sites by name or parent, and adult ones through the DNS filter', async (context) => {
    const folder = mkdtempSync(join(tmpdir(), 'haystack-'))
    context.after(() => rmSync(folder, { recursive: true }))
    writeFileSync(join(folder, 'gambling-sites.txt'), '# a comment\nbet365.com\nlucky.example\n')
    const calls = fakeServices(context, { 'https://family.cloudflare-dns.com/dns-query?name=adult.example': { Answer: [{ data: '0.0.0.0' }] }, 'https://family.cloudflare-dns.com/': { Answer: [{ data: '192.0.2.1' }] } })
    const { harmful } = publicLookups(folder, () => {})
    assert.deepEqual([...await harmful(['www.lucky.example', 'fine.example', 'adult.example', 'unlucky.example'])], ['www.lucky.example', 'adult.example'])
    assert.ok(calls.every(({ url }) => !url.includes('github')), 'a fresh list is not downloaded again')
  })

  test('compare every host with the list, and ask the DNS filter about a few', async (context) => {
    const folder = mkdtempSync(join(tmpdir(), 'haystack-'))
    context.after(() => rmSync(folder, { recursive: true }))
    writeFileSync(join(folder, 'gambling-sites.txt'), 'bet365.com\nlucky.example\n')
    const calls = fakeServices(context, { 'https://family.cloudflare-dns.com/': { Status: 0 } })
    const hosts = [...Array.from({ length: 300 }, (_, index) => `s${index}.example`), 'www.lucky.example']
    assert.deepEqual([...await publicLookups(folder, () => {}).harmful(hosts)], ['www.lucky.example'])
    assert.ok(calls.length <= 20)
  })

  test('are kept for a week, and an old one is better than none', async (context) => {
    const folder = mkdtempSync(join(tmpdir(), 'haystack-'))
    context.after(() => rmSync(folder, { recursive: true }))
    const lines: string[] = []
    const isLucky = async () => (await publicLookups(folder, (line) => lines.push(line)).harmful(['lucky.example'])).size === 1
    const calls = fakeServices(context, { 'https://raw.githubusercontent.com/': 'bet365.com\nlucky.example\n', 'https://family.cloudflare-dns.com/': { Status: 0 } })
    assert.deepEqual([await isLucky(), await isLucky()], [true, true])
    assert.equal(calls.filter(({ url }) => url.startsWith('https://raw')).length, 1)
    context.mock.restoreAll()
    utimesSync(join(folder, 'gambling-sites.txt'), new Date(0), new Date(0))
    fakeServices(context, { 'https://raw.githubusercontent.com/': new Response('no', { status: 404 }) })
    assert.deepEqual([await isLucky(), lines.length], [true, 1])
  })

  test('know whether a name exists, and silence is no answer', async (context) => {
    fakeServices(context, { 'https://family.cloudflare-dns.com/dns-query?name=gone.example': { Status: 3 }, 'https://family.cloudflare-dns.com/dns-query?name=fine.example': { Status: 0 } })
    const { isUnknown } = publicLookups('/nowhere', () => {})
    assert.deepEqual([await isUnknown('gone.example'), await isUnknown('fine.example'), await isUnknown('no-answer.example')], [true, false, false])
  })

  test('say so and go on when the list cannot be downloaded', async (context) => {
    const folder = mkdtempSync(join(tmpdir(), 'haystack-'))
    context.after(() => rmSync(folder, { recursive: true }))
    fakeServices(context, { 'https://raw.githubusercontent.com/': 'a new format' })
    const lines: string[] = []
    assert.equal((await publicLookups(folder, (line) => lines.push(line)).harmful(['fine.example'])).size, 0)
    assert.match(lines[0]!, /could not be updated/)
  })

  test('the registry tells how old a domain is, and silence is no answer', async (context) => {
    fakeServices(context, {
      'https://data.iana.org/rdap/dns.json': { services: [[['com'], ['https://rdap.example/com/']]] },
      'https://rdap.example/com/domain/acme.com': { events: [{ eventAction: 'last changed', eventDate: '2025-01-01T00:00:00Z' }, { eventAction: 'registration', eventDate: '1999-05-01T00:00:00Z' }] },
    })
    const { registeredOn } = publicLookups('/nowhere', () => {})
    assert.equal((await registeredOn('acme.com'))?.getUTCFullYear(), 1999)
    assert.equal(await registeredOn('acme.zz'), null)
  })
})
