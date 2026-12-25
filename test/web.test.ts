import assert from 'node:assert/strict'
import dns from 'node:dns'
import * as http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { after, before, describe, test } from 'node:test'
import * as zlib from 'node:zlib'
import { createFetcher, type FetchPage, isPublicAddress, RefusedAddress } from '../src/web/fetch.ts'
import { type PageFacts, readHtml, readPage } from '../src/web/html.ts'
import { checkLink } from '../src/web/linkcheck.ts'
import { findPostUrls, openFrontPage, rankByTopic } from '../src/web/posts.ts'
import { crawlRules, sitemapsIn } from '../src/web/robots.ts'
import { findUrls, inWords, samePage, siteOf } from '../src/web/url.ts'

/** A web made of a plain object: address to body, or to a full answer. */
function fakeWeb(pages: Record<string, string | { status?: number; body?: string; headers?: Record<string, string>; url?: string }>): FetchPage {
  return async (url) => {
    const page = pages[url]
    if (page === undefined) return { url, status: 404, headers: {}, body: '', truncated: false }
    const answer = typeof page === 'string' ? { body: page } : page
    return { url: answer.url ?? url, status: answer.status ?? 200, headers: answer.headers ?? {}, body: answer.body ?? '', truncated: false }
  }
}

/** Fails if a stranger's text can keep the tool busy. Counts only the work of this test, for other programs may be busy as well. */
function takesLittleTime(work: () => unknown): void {
  const before = process.cpuUsage()
  work()
  const { user, system } = process.cpuUsage(before)
  const seconds = (user + system) / 1_000_000
  assert.ok(seconds < 5, `took ${seconds.toFixed(1)} seconds`)
}

describe('addresses', () => {
  test('siteOf finds the site behind any spelling', () => {
    for (const [input, site] of Object.entries({
      'https://blog.acme.co.uk/x?y=1': 'acme.co.uk',
      'WWW.Acme.com': 'acme.com',
      'me.github.io': 'me.github.io',
      'https://opsnotes.wordpress.com/best': 'opsnotes.wordpress.com',
      'blog.acme.substack.com': 'acme.substack.com',
      'www.wordpress.com': 'wordpress.com',
      'https://www.Müller-Statik.de/x': 'xn--mller-statik-dlb.de',
      'https://www.xn--mller-statik-dlb.de/x': 'xn--mller-statik-dlb.de',
    })) assert.equal(siteOf(input), site)
    for (const nonsense of ['localhost', '127.0.0.1', 'http://[::1]/', 'node.js', '']) assert.equal(siteOf(nonsense), null)
  })

  test('inWords spells a site the way people do', () => {
    assert.equal(inWords('xn--mller-statik-dlb.de'), 'müller-statik.de')
    assert.equal(inWords('acme.com'), 'acme.com')
  })

  test('samePage ignores what makes no difference and nothing more', () => {
    assert.ok(samePage('http://www.acme.com/a/', 'https://acme.com/a?utm_source=x#top'))
    assert.ok(!samePage('https://acme.com/a', 'https://acme.com/b'))
    assert.ok(!samePage('https://acme.com/a?id=1', 'https://acme.com/a?id=2'))
    assert.ok(!samePage('https://acme.com/a', 'https://blog.acme.com/a'))
    assert.ok(!samePage('https://acme.com/a', 'https://acme.com:8443/a'))
    assert.ok(samePage('https://acme.com/caf%C3%A9', 'https://acme.com/café'))
  })

  test('findUrls reads addresses out of ordinary email', () => {
    const mail = 'Hi! We run acme.com (DR 71), https://blog.beta.io/post-1, and gamma.co.uk/links). Write to maria@delta.example or see <https://eps.org/a_(b)>.'
    assert.deepEqual(findUrls(mail), ['https://acme.com/', 'https://blog.beta.io/post-1', 'https://gamma.co.uk/links', 'https://eps.org/a_(b)'])
  })

  test('findUrls knows where an address ends in every language and punctuation', () => {
    for (const [text, found] of Object.entries({
      '当サイトopsnotes.comと相互リンクしませんか？': 'https://opsnotes.com/',
      '당사 사이트 opsnotes.com과 링크를 교환하시겠습니까?': 'https://opsnotes.com/',
      '我们的网站opsnotes.com想和您交换链接。': 'https://opsnotes.com/',
      '「https://opsnotes.com/a-b」をご覧ください': 'https://opsnotes.com/a-b',
      'https://opsnotes.com/blog/incidentをご覧ください': 'https://opsnotes.com/blog/incident',
      'เว็บไซต์opsnotes.comครับ': 'https://opsnotes.com/',
      'Please link to “https://acme.com/guide”.': 'https://acme.com/guide',
      '„https://acme.com/guide“ bitte': 'https://acme.com/guide',
      '«acme.com/guide»': 'https://acme.com/guide',
      'https://acme.com/guide…': 'https://acme.com/guide',
      'acme.com—a nice site': 'https://acme.com/',
      '*acme.com*': 'https://acme.com/',
      'https://acme.com/wiki/Michelson–Morley_experiment now': 'https://acme.com/wiki/Michelson%E2%80%93Morley_experiment',
      'opsnotes [dot] com': 'https://opsnotes.com/',
      'müller-statik.de, bitte': 'https://xn--mller-statik-dlb.de/',
    })) assert.deepEqual(findUrls(text), [found], text)
    assert.deepEqual(findUrls('acme.com,beta.io;gamma.net'), ['https://acme.com/', 'https://beta.io/', 'https://gamma.net/'])
    assert.deepEqual(findUrls(`Write to dana@acme.example about node.js v1.2.3 or https://acme.com/${'x'.repeat(3000)}`), [])
  })

  test('findUrls gets through any text quickly', () => {
    for (const part of ['é', '交换链接', '中a', 'a-', 'a.', '中.', '1.', '( ', 'https://', `a.com/${')'.repeat(1900)} `]) takesLittleTime(() => findUrls(part.repeat(200_000 / part.length)))
    for (const text of [`a.com/${'.'.repeat(200_000)}a`, `a.com/${'('.repeat(100_000)}${')'.repeat(100_000)})`]) takesLittleTime(() => findUrls(text))
    takesLittleTime(() => samePage(`https://a.com${'/'.repeat(200_000)}a`, 'https://a.com/'))
  })
})

describe('robots.txt', () => {
  const mayCrawl = (robotsTxt: string, crawler: string, url: string) => crawlRules(robotsTxt, crawler)(url)
  const robots = 'User-agent: *\nDisallow: /private/\nAllow: /private/open\n\nUser-agent: Googlebot\nUser-agent: Bingbot\nDisallow: /*.pdf$\nDisallow: /tmp'
  test('the longest rule wins and a named crawler has its own rules', () => {
    assert.ok(!mayCrawl(robots, 'other', 'https://a.com/private/x'))
    assert.ok(mayCrawl(robots, 'other', 'https://a.com/private/open'))
    assert.ok(mayCrawl(robots, 'googlebot', 'https://a.com/private/x'))
    assert.ok(!mayCrawl(robots, 'googlebot', 'https://a.com/x/y.pdf'))
    assert.ok(mayCrawl(robots, 'googlebot', 'https://a.com/x/y.pdf?download'))
    assert.ok(!mayCrawl(robots, 'bingbot', 'https://a.com/tmp/1'))
    assert.ok(mayCrawl('User-agent: *\nDisallow:', 'googlebot', 'https://a.com/'))
  })

  test('stars stand for anything, and among equals the friendly rule wins', () => {
    for (const [rule, path, may] of [
      ['/a*c', '/a-b-c-d', false], ['/a*c', '/a-b', true], ['/*?print=', '/post?print=1', false], ['/*?print=', '/post', true],
      ['/a*b*c$', '/a1b2c', false], ['/a*b*c$', '/a1b2c3', true], ['/a*b*c$', '/a1c', true], ['/a*ab$', '/ab', true], ['/post$', '/post', false], ['/post$', '/posts', true],
    ] as const) assert.equal(mayCrawl(`User-agent: *\nDisallow: ${rule}`, 'other', `https://a.com${path}`), may, `${rule} ${path}`)
    for (const rules of ['Disallow: /post\nAllow: /post', 'Allow: /post\nDisallow: /post']) assert.ok(mayCrawl(`User-agent: *\n${rules}`, 'other', 'https://a.com/post/1'))
    assert.ok(!mayCrawl('User-agent: *\nAllow: /p\nDisallow: /post', 'other', 'https://a.com/post/1'))
  })

  test('names sitemaps in any spelling', () => {
    assert.deepEqual(sitemapsIn('User-agent: *\r\nSITEMAP : https://a.com/one.xml\r\n  sitemap:/two.xml\n# Sitemap: https://a.com/three.xml'), ['https://a.com/one.xml', '/two.xml'])
  })

  test('is read quickly, however large it is', () => {
    const rules = `User-agent: *\n${'Disallow: /*a*b*c*d$\n'.repeat(200_000)}Sitemap: https://a.com/late.xml`
    takesLittleTime(() => {
      const mayOpen = crawlRules(rules, 'other')
      for (let page = 0; page < 200; page++) mayOpen(`https://a.com/${'abc'.repeat(600)}${page}`)
    })
    assert.deepEqual(sitemapsIn(rules), [], 'nobody reads more than the first 500 KB')
    takesLittleTime(() => sitemapsIn(' '.repeat(500_000)))
    takesLittleTime(() => sitemapsIn(' \n'.repeat(250_000)))
  })
})

describe('reading a page', () => {
  const PROSE = `<p>${'Everybody can read this sentence. '.repeat(20)}</p>`
  const read = (html: string): PageFacts => readPage(`${PROSE}${html}`, 'https://acme.example/post')

  test('knows the usual ways to hide something from readers', () => {
    for (const [before, after = '</div>'] of [
      ['<div hidden>'], ['<div popover>'], ['<dialog>', '</dialog>'], ['<div class="card sr-only">'], ['<div class="screen-reader-text">'],
      ['<div style="display: none">'], ['<div style="visibility:hidden">'], ['<div style="opacity:0">'], ['<div style="font-size:1px">'], ['<div style="font-size:0">'],
      ['<div style="height:0;overflow:hidden">'], ['<div style="height:0;overflow:hidden;margin-bottom:5px;padding:0">'], ['<div style="position:absolute;clip:rect(1px, 1px, 1px, 1px)">'], ['<div style="clip-path:inset(50%)">'],
      ['<div style="position:absolute;left:-9999px">'], ['<div style="text-indent:-9999px">'], ['<div style="margin-left:-9999px">'],
      ['<div style="transform:translateX(-9999px)">'], ['<div style="transform:scale(0)">'], ['<DIV STYLE="DISPLAY:NONE !important">'],
    ]) {
      const { text, hidden, links } = read(`${before}secret <a href="https://b.example/">words</a>${after}`)
      assert.deepEqual([text.includes('secret'), hidden, links[0]!.hidden], [false, 'secret words', true], before)
    }
  })

  test('takes nothing for hidden that readers do see', () => {
    for (const before of [
      '<div style="overflow:hidden;height:0;padding-bottom:56.25%">', '<div style="margin-left:-15px">', '<div style="opacity:0.9">', '<div style="font-size:0.9em">', '<div style="left:-20px">',
      '<dialog open>', '<div style="height:100%;overflow:hidden">', '<div style="transform:translateY(-10px)">', '<div style="max-height:400px;overflow:hidden">', '<div class="not-sr-only-here">', '<div style>',
    ]) assert.deepEqual([read(`${before}open words`).text.includes('open words'), read(`${before}open words`).hidden], [true, ''], before)
  })

  test('counts text that fades in, unless it is a small part of the page or stands in an email', () => {
    const faded = `<div style="opacity:0">${PROSE.repeat(3)}<a href="https://b.example/">here</a></div>`
    assert.equal(readPage(faded, 'https://acme.example/').links[0]!.hidden, false)
    assert.equal(read('<div style="opacity:0"><a href="https://b.example/">here</a></div>').links[0]!.hidden, true)
    assert.equal(readHtml(faded, 'https://mail.invalid/').links[0]!.hidden, true)
  })

  test('says what a reader can click', () => {
    const { links } = read('<a href="/1">two <b>words</b></a><a href="/2"><img src="x.png"></a><a href="/3"><img src="x.png" width="1" height="1"></a><a href="/4"><span hidden>secret</span></a><a href="javascript:x()">no</a>')
    assert.deepEqual(links.map(({ href, text, hasPicture }) => [new URL(href).pathname, text, hasPicture]), [['/1', 'two words', false], ['/2', '', true], ['/3', '', false], ['/4', '', false]])
  })

  test('tells the text from menus and footers, except where a theme wraps everything in one', () => {
    const { text, links } = read('<nav>Menu <a href="/x">x</a></nav><article><header>The title</header><a href="/y">y</a></article><footer>The end</footer>')
    assert.deepEqual([/The title/.test(text), /Menu|The end/.test(text), links.map(({ boilerplate }) => boilerplate)], [true, false, [true, false]])
    assert.match(readPage(`<header>${PROSE}</header>`, 'https://acme.example/').text, /Everybody can read/)
  })

  test('finds the name of a page and what it is about', () => {
    const about = (head: string) => readPage(`<head>${head}</head>${PROSE}`, 'https://acme.example/').description
    const [plain, social] = ['<meta name="description" content="Plain">', '<meta property="og:description" content="Social">']
    assert.deepEqual([about(plain), about(social), about(plain + social), about(social + plain), about('')], ['Plain', 'Social', 'Plain', 'Plain', ''])
    assert.equal(read('<h1>On-call <em>rotation</em></h1><h2>Why</h2><h1>Another one</h1>').heading, 'On-call rotation')
    const [title, shared] = ['<title>On-call</title>', '<meta property="og:title" content="Read this!">']
    assert.deepEqual([title, shared, title + shared].map((head) => readPage(`<head>${head}</head>${PROSE}`, 'https://acme.example/').title), ['On-call', 'Read this!', 'On-call'])
  })

  test('survives pages that are made to break it', () => {
    // HTML says that every later <div> repeats all the tags that the first one left open.
    const unfolding = `<div>${Array.from({ length: 3000 }, (_, index) => `<b id=${index}>`).join('')}</div>${'<div>x</div>'.repeat(12_000)}`
    for (const html of [unfolding, '<div>'.repeat(300_000), `<a href="/x" title="${'x'.repeat(5000)}">`.repeat(800), '<'.repeat(500_000), `<p style="${';'.repeat(400_000)}">`, '&amp;'.repeat(400_000)]) {
      takesLittleTime(() => readPage(html, 'https://acme.example/'))
    }
    const { isWhole, text } = readPage(`<p>The start</p>${unfolding}`, 'https://acme.example/')
    assert.deepEqual([isWhole, text.startsWith('The start')], [false, true])
    assert.equal(read('<p>x').isWhole, true)
  })
})

describe('checking a partner link', () => {
  const page = 'https://partner.example/post'
  const target = 'https://mine.example/guide'
  const check = (html: string, extra = {}) => checkLink(fakeWeb({ [page]: { body: html, ...extra } }), page, target)
  const good = '<p>Read <a href="http://www.mine.example/guide/?utm_source=p">this guide</a>.</p>'

  test('a clean link is live, with its text', async () => {
    assert.deepEqual(await check(good), { state: 'live', problems: [], anchor: 'this guide', title: '', other: null, detail: 'link is up and counts' })
  })

  const tricks: [string, string, RegExp, object?][] = [
    ['nofollow', '<a rel="noopener NOFOLLOW" href="https://mine.example/guide">x</a>', /marked nofollow/],
    ['sponsored', '<a rel="sponsored" href="https://mine.example/guide">x</a>', /marked sponsored/],
    ['meta noindex', `<meta name="robots" content="noindex, follow">${good}`, /noindex/],
    ['header noindex', good, /noindex/, { headers: { 'x-robots-tag': 'googlebot: noindex' } }],
    ['header none', good, /nofollow/, { headers: { 'x-robots-tag': 'none' } }],
    ['header noindex after a date', good, /noindex/, { headers: { 'x-robots-tag': 'unavailable_after: 1 Jan 2030, noindex' } }],
    ['header noindex after a limit', good, /noindex/, { headers: { 'x-robots-tag': 'max-snippet: 20, noindex' } }],
    ['canonical elsewhere', `<link rel="canonical" href="https://partner.example/other">${good}`, /as the original/],
    ['hidden link', '<div style="display:none"><a href="https://mine.example/guide">x</a></div>', /hidden/],
    ['moved off screen', '<a style="position:absolute;left:-9999px" href="https://mine.example/guide">x</a>', /hidden/],
    ['a link without words', '<a href="https://mine.example/guide"></a>', /without any words/],
    ['a link on a full stop', 'x<a href="https://mine.example/guide">.</a>', /without any words/],
    ['a page of links', `${good}${Array.from({ length: 90 }, (_, index) => `<a href="https://site${index}.example/">x</a>`).join('')}`, /links to 91 other sites/],
  ]
  for (const [name, html, expected, extra] of tricks) {
    test(`${name} is reported`, async () => {
      const result = await check(html, extra)
      assert.equal(result.state, 'live')
      assert.match(result.problems.join('; '), expected)
    })
  }

  test('links within their own site make no list of links', async () => {
    const own = Array.from({ length: 200 }, (_, index) => `<a href="/${index}">x</a><a href="https://www.partner.example/${index}">y</a>`).join('')
    const others = Array.from({ length: 79 }, (_, index) => `<a href="https://site${index}.example/">x</a>`).join('')
    assert.deepEqual((await check(good + own + others)).problems, [])
  })

  test('things that only look like a link do not count', async () => {
    for (const html of [`<!-- ${good} -->`, `<template>${good}</template>`, `<noscript>${good}</noscript>`, '<p>https://mine.example/guide</p>', `<script>var a='${good}'</script>`]) {
      assert.equal((await check(`<nav><a href="/">Home</a></nav>${html}`)).state, 'missing', html)
    }
  })

  test('a page that is empty without JavaScript proves nothing', async () => {
    const { state, detail } = await check('<div id="root"></div><noscript>You need to enable JavaScript.</noscript><script src="/app.js"></script>')
    assert.deepEqual([state, /JavaScript/.test(detail)], ['unknown', true])
  })

  test('a link to another page of ours is named', async () => {
    const result = await check('<a href="https://mine.example/">Mine</a>')
    assert.equal(result.state, 'missing')
    assert.match(result.detail, /links to https:\/\/mine\.example\/, not to/)
  })

  test('noindex for another crawler is not our problem', async () => {
    assert.deepEqual((await check(good, { headers: { 'x-robots-tag': 'otherbot: noindex, nofollow' } })).problems, [])
  })

  test('the clean copy speaks for a page that links twice', async () => {
    assert.deepEqual((await check(`<footer><a rel="nofollow" href="${target}">x</a></footer>${good}`)).problems, [])
    assert.deepEqual((await check(`<a rel="noopener noreferrer" href="${target}">this</a><a rel="nofollow" href="${target}">x</a>`)).problems, [])
    assert.deepEqual((await check(`<a href="${target}"></a><a rel="nofollow" href="${target}">this</a>`)).problems, ['marked nofollow'], 'an empty copy is worth less than a marked one')
  })

  test('a picture is something to click on', async () => {
    assert.deepEqual((await check(`<a href="${target}"><img src="badge.png" alt=""></a>`)).problems, [])
  })

  test('another port is another page', async () => {
    assert.equal((await check('<a href="https://mine.example:8443/guide">x</a>')).state, 'missing')
  })

  test('nobody is blamed when the page is too long to read', async () => {
    const endless = '<p>x</p>'.repeat(250_000)
    const { state, detail } = await check(endless + good)
    assert.deepEqual([state, /too long/.test(detail)], ['unknown', true])
    assert.equal((await check(good + endless)).state, 'live')
  })

  test('a page blocked for Google is reported', async () => {
    const web = fakeWeb({ [page]: good, 'https://partner.example/robots.txt': 'User-agent: Googlebot\nDisallow: /post' })
    assert.match((await checkLink(web, page, target)).problems.join(), /robots\.txt/)
    const withoutRules: FetchPage = async (url) => {
      if (url.endsWith('/robots.txt')) throw new Error('timeout')
      return web(url)
    }
    assert.deepEqual((await checkLink(withoutRules, page, target)).problems, [], 'nobody knows, so nobody is accused')
  })

  test('a site that turns the checker away is unknown, never missing', async () => {
    for (const status of [401, 403, 429, 500, 503]) assert.equal((await check('', { status })).state, 'unknown')
    assert.equal((await check('', { status: 404 })).state, 'missing')
    assert.equal((await checkLink(async () => { throw new Error('timeout') }, page, target)).state, 'unknown')
  })
})

describe('finding posts', () => {
  test('uses the sitemap index, posts first, and skips what is not an article', async () => {
    const web = fakeWeb({
      'https://a.example.com/robots.txt': 'Sitemap: https://a.example.com/index.xml',
      'https://a.example.com/index.xml': '<sitemapindex><sitemap><loc>https://a.example.com/product-sitemap.xml</loc></sitemap><sitemap><loc>https://a.example.com/post-sitemap.xml</loc></sitemap><sitemap><loc>https://evil.example.net/post-sitemap.xml</loc></sitemap></sitemapindex>',
      'https://a.example.com/post-sitemap.xml': ['invoice-late-fees', 'hiring-a-bookkeeper', 'tax-tips-2026', 'tag/tax', 'invoice.pdf'].map((slug) => `<url><loc>https://a.example.com/blog/${slug}</loc></url>`).join(''),
      'https://evil.example.net/post-sitemap.xml': '<url><loc>https://evil.example.net/blog/a-b</loc></url>',
    })
    const urls = await findPostUrls(web, 'https://a.example.com/')
    assert.deepEqual(urls.map((url) => url.split('/').at(-1)), ['invoice-late-fees', 'hiring-a-bookkeeper', 'tax-tips-2026'])
    assert.match(rankByTopic(urls, 'How to charge a late fee on an invoice')[0]!, /invoice-late-fees/)
  })

  const locations = (site: string, paths: string[]) => paths.map((path) => `<url><loc>${site}${path}</loc></url>`).join('')
  const paths = async (web: FetchPage, home: string) => (await findPostUrls(web, home)).map((url) => decodeURIComponent(new URL(url).pathname))

  test('goes on to the usual places when the listed sitemap has none', async () => {
    const home = 'https://a.example/'
    assert.deepEqual(await paths(fakeWeb({ 'https://a.example/robots.txt': 'Sitemap: /my-map.xml', 'https://a.example/my-map.xml': locations('https://a.example', ['/late-fees']) }), home), ['/late-fees'], 'a relative address')
    assert.deepEqual(await paths(fakeWeb({ 'https://a.example/robots.txt': 'Sitemap: https://a.example/gone.xml', 'https://a.example/wp-sitemap.xml': locations('https://a.example', ['/late-fees']) }), home), ['/late-fees'])
    assert.deepEqual(await paths(fakeWeb({ 'https://a.example/feed': '<rss><item><link>https://a.example/late-fees</link></item></rss>' }), home), ['/late-fees'])
    assert.deepEqual(await paths(fakeWeb({ 'https://a.example/blog': '<a href="/blog/late-fees">Late fees</a><a href="/pricing">Pricing</a>' }), home), ['/blog/late-fees'])
    assert.deepEqual(await paths(fakeWeb({}), home), [])
  })

  test('steps over an address that is none', async () => {
    const web = fakeWeb({ 'https://a.example/sitemap.xml': locations('https://a.example', [':99999/late-fees', '/open-letters']) })
    assert.deepEqual(await paths(web, 'https://a.example/'), ['/open-letters'])
  })

  test('respects what robots.txt asks for', async () => {
    const web = fakeWeb({ 'https://a.example/robots.txt': 'User-agent: *\nDisallow: /drafts/', 'https://a.example/sitemap.xml': locations('https://a.example', ['/drafts/late-fees', '/open-letters']) })
    assert.deepEqual(await paths(web, 'https://a.example/'), ['/open-letters'])
  })

  test('finds articles whose addresses are not in English', async () => {
    const web = fakeWeb({ 'https://a.example/sitemap.xml': locations('https://a.example', ['/請求書の書き方', '/%E8%AB%8B%E6%B1%82%E6%9B%B8%E3%81%AE%E6%89%95%E3%81%84%E6%96%B9', '/الفواتير-المتأخرة', '/会社', '/']) })
    assert.deepEqual(await paths(web, 'https://a.example/'), ['/請求書の書き方', '/請求書の払い方', '/الفواتير-المتأخرة'])
  })

  test('opens only a few of the sitemaps that a site lists, also when none of them works', async () => {
    let opened = 0
    const index = `<sitemapindex>${Array.from({ length: 5000 }, (_, number) => `<sitemap><loc>https://a.example/map-${number}.xml</loc></sitemap>`).join('')}</sitemapindex>`
    const web = fakeWeb({ 'https://a.example/sitemap.xml': index })
    await findPostUrls(async (url, options) => (opened++, web(url, options)), 'https://a.example/')
    assert.ok(opened < 40, `${opened} pages opened`)
  })

  test('finds the front page of sites that only answer under www or under the name of their blog', async () => {
    const open = async (pages: Parameters<typeof fakeWeb>[0], named: string | null = null) => {
      const found = await openFrontPage(fakeWeb(pages), 'a.example', named)
      return 'page' in found ? found.page.url : found.problem
    }
    assert.equal(await open({ 'https://www.a.example/': 'Hi' }), 'https://www.a.example/')
    assert.equal(await open({ 'http://a.example/': 'Hi' }), 'http://a.example/')
    assert.equal(await open({ 'https://blog.a.example/': 'Hi' }, 'https://blog.a.example/some/post'), 'https://blog.a.example/')
    assert.equal(await open({ 'https://a.example/': 'Hi', 'https://blog.a.example/': 'Hi' }, 'https://blog.a.example/some/post'), 'https://a.example/', 'the main site is what counts')
    assert.equal(await open({ 'https://a.example/': { status: 503 } }), 'it answered with status 503')
  })
})

describe('the fetcher', () => {
  let server: http.Server
  let base = ''
  before(async () => {
    server = http.createServer((request, response) => {
      if (request.url === '/hop') response.writeHead(302, { location: '/page' }).end()
      else if (request.url === '/loop') response.writeHead(302, { location: '/loop' }).end()
      else if (request.url === '/bomb') response.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(20_000_000, 'a')))
      else if (request.url === '/moved') response.writeHead(200, { 'content-type': 'text/html' }).end('<head><META content="0; URL=\'/page\'" http-equiv=Refresh></head>Moved')
      else if (request.url === '/header') response.writeHead(200, { refresh: '3;url=/page' }).end('Moved')
      else if (request.url === '/reloads') response.writeHead(200).end('<meta http-equiv="refresh" content="5">News')
      else if (request.url === '/slideshow') response.writeHead(200).end('<meta http-equiv="refresh" content="60; url=/page">First')
      else if (request.url === '/circle') response.writeHead(200).end('<meta http-equiv="refresh" content="0; url=/circle2">')
      else if (request.url === '/circle2') response.writeHead(200).end('<meta http-equiv="refresh" content="0; url=/circle">')
      else if (request.url === '/noscript') response.writeHead(200).end('<noscript><meta http-equiv="refresh" content="0; url=/page"></noscript>For everybody')
      else if (request.url === '/latin') response.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' }).end(Buffer.from('caf\xe9', 'latin1'))
      else response.writeHead(200, { 'content-encoding': 'br' }).end(zlib.brotliCompressSync('hello'))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => server.close())

  test('follows redirects, unpacks and decodes', async () => {
    const fetchPage = createFetcher({ allowPrivate: true })
    const page = await fetchPage(`${base}/hop`)
    assert.deepEqual([page.url, page.body], [`${base}/page`, 'hello'])
    assert.equal((await fetchPage(`${base}/latin`)).body, 'café')
    await assert.rejects(fetchPage(`${base}/loop`), /too many times/)
  })

  test('follows a page that sends its reader on, as a browser does', async () => {
    const fetchPage = createFetcher({ allowPrivate: true })
    for (const start of ['/moved', '/header']) assert.equal((await fetchPage(base + start)).body, 'hello', start)
    for (const stays of ['/reloads', '/slideshow', '/noscript']) assert.equal((await fetchPage(base + stays)).url, base + stays)
    await assert.rejects(fetchPage(`${base}/circle`), /too many times/)
  })

  test('a small download that unfolds into a huge page is cut off', async () => {
    const page = await createFetcher({ allowPrivate: true })(`${base}/bomb`, { maxBytes: 1_000_000 })
    assert.deepEqual([page.truncated, page.body.length], [true, 1_000_000])
    const usual = await createFetcher({ allowPrivate: true })(`${base}/bomb`)
    assert.deepEqual([usual.truncated, usual.body.length], [true, 4_000_000])
  })

  test('never connects to this machine or the local network', async () => {
    const fetchPage = createFetcher()
    for (const url of [base, 'http://localhost/', 'http://[::1]/', 'http://169.254.169.254/', 'http://0x7f.1/', 'https://example.com:8443/', 'file:///etc/passwd']) {
      await assert.rejects(fetchPage(url), RefusedAddress, url)
    }
    for (const address of ['10.1.2.3', '172.20.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::']) {
      assert.ok(!isPublicAddress(address), address)
    }
    assert.ok(isPublicAddress('1.1.1.1') && isPublicAddress('2606:4700:4700::1111'))
  })

  test('asks where a name leads, and refuses when that is not the public internet', async (context) => {
    let found: { address: string; family: number }[] | null = null
    const asked: string[] = []
    context.mock.method(dns, 'lookup', (name: string, _options: object, answer: (error: Error | null, found: unknown) => void) => {
      asked.push(name)
      setImmediate(() => (found ? answer(null, found) : answer(new Error('no such name'), [])))
    })
    syncBuiltinESMExports()
    try {
      const fetchPage = createFetcher()
      for (const url of ['https://news.example/', 'http://news.example/', 'http://news.example:80/', 'https://news.example:443/post']) await assert.rejects(fetchPage(url), /no such name/, url)
      assert.equal(asked.length, 4)
      for (const [address, family] of [['127.0.0.1', 4], ['192.168.1.1', 4], ['::1', 6]] as const) {
        found = [{ address, family }]
        await assert.rejects(fetchPage('https://news.example/'), RefusedAddress, address)
      }
    } finally {
      context.mock.restoreAll()
      syncBuiltinESMExports()
    }
  })
})
