import type { FetchPage, Page } from './fetch.ts'
import { type PageFacts, readPage } from './html.ts'
import { crawlRules, sitemapsIn } from './robots.ts'
import { decoded, pageKey, siteOf } from './url.ts'

export type Post = { url: string; title: string; summary: string }

const MAX_SITEMAPS = 6
const MAX_ADDRESSES = 5000
const SITEMAP_BYTES = 12_000_000
const NOT_A_POST = /\/(tag|tags|category|categories|author|authors|page|search|cart|checkout|account|login|signup|register|(privacy|cookies?)([-_](policy|notice|statement))?|terms([-_](of|and)[-_][a-z_-]+)?|legal([-_]notice)?|imprint|impressum|disclaimer|(contact|about)([-_]us)?|careers|jobs|pricing|((our|useful|friendly)[-_])?(partners?|links?|friends)|blogroll|sponsors?|directory|wp-content|wp-json|feed)(\/|$)|\/resources\/?$|\.(jpe?g|png|gif|webp|svg|pdf|xml|css|js|zip|mp4)$/i
const LOOKS_LIKE_A_POST = /\/(blog|blogs|post|posts|article|articles|guide|guides|news|insights?|resources?|learn|stories|journal|magazine|tutorials?|library)\//i
const COMMON = new Set('a an and are as at be best blog by for from guide how in is it of on or post that the this to top what when why with you your'.split(' '))

/** Opens the front page of a site, whichever way it can be reached. `named` is an address on it that somebody gave. */
export async function openFrontPage(fetchPage: FetchPage, site: string, named: string | null = null): Promise<{ page: Page } | { gone: boolean; problem: string }> {
  const problems: { gone: boolean; problem: string }[] = []
  for (const address of new Set([`https://${site}/`, `https://www.${site}/`, `http://${site}/`, ...(named ? [new URL('/', named).href] : [])])) {
    try {
      const page = await fetchPage(address)
      if (page.status === 200) return { page }
      problems.push({ gone: false, problem: `it answered with status ${page.status}` })
    } catch (error) {
      const gone = (error as NodeJS.ErrnoException).code === 'ENOTFOUND'
      problems.push({ gone, problem: gone ? 'there is no such site' : (error as Error).message })
    }
  }
  return problems.find(({ gone }) => !gone) ?? problems[0]!
}

/** Lists addresses on a site that look like articles, from its sitemap, feed or front page. */
export async function findPostUrls(fetchPage: FetchPage, home: string): Promise<string[]> {
  const site = siteOf(home)
  const at = (path: string) => new URL(path, home).href
  const robots = await textOf(fetchPage, at('/robots.txt'))
  const mayCrawl = crawlRules(robots, 'backlinksinahaystack')
  const usable = (urls: Iterable<string>) => {
    const posts = [...new Set(urls)].filter((url) => isPost(url, site) && mayCrawl(url))
    const inBlog = posts.filter((url) => LOOKS_LIKE_A_POST.test(new URL(url).pathname))
    return inBlog.length >= 5 ? inBlog : posts
  }

  const listed = sitemapsIn(robots).flatMap((address) => URL.parse(address, home)?.href ?? [])
  const sitemaps = [at('/sitemap.xml'), at('/sitemap_index.xml'), at('/wp-sitemap.xml')]
  const feeds = [at('/feed'), at('/rss.xml'), at('/feed.xml')]
  for (const addresses of [listed, sitemaps, feeds]) {
    const posts = usable(await readSitemaps(fetchPage, addresses, site))
    if (posts.length) return posts
  }
  const pages = [at('/blog'), at('/')]
  const links = await Promise.all(pages.map(async (url) => readPage(await textOf(fetchPage, url), url).links))
  return usable(links.flat().map(({ href }) => href).slice(0, MAX_ADDRESSES))
}

async function readSitemaps(fetchPage: FetchPage, addresses: string[], site: string | null): Promise<Set<string>> {
  const found = new Set<string>()
  // Big sites list hundreds of sitemaps. "blog/sitemap.xml" is worth opening before "integrations-41.xml".
  const promise = (address: string) => Number(/blog|post|article|news|resource|learn|guide|insight/i.test(address))
  const inOrder = (urls: string[]) => [...new Set(urls)].filter((url) => siteOf(url) === site).sort((a, b) => promise(b) - promise(a))
  let queue = inOrder(addresses)
  for (let read = 0, failed = 0; queue.length && read < MAX_SITEMAPS && failed < MAX_SITEMAPS && found.size < MAX_ADDRESSES;) {
    const xml = await textOf(fetchPage, queue.shift()!)
    if (xml) read++
    else failed++
    const locations = xml.matchAll(/<(?:loc|link)>\s*(?:<!\[CDATA\[\s*)?(https?:[^<\]\s]+)/gi).take(MAX_ADDRESSES).map((match) => match[1]!.replaceAll('&amp;', '&'))
    if (/<sitemapindex/i.test(xml)) queue = inOrder([...queue, ...locations])
    else for (const location of locations) found.add(location)
  }
  return found
}

/** Front pages, partner pages, prices and the like are no place for a swapped link. */
export function mayBeArticle(url: string): boolean {
  if (!URL.canParse(url)) return false
  const { pathname, search } = new URL(url)
  return pathname !== '/' && !search && !NOT_A_POST.test(pathname)
}

function isPost(url: string, site: string | null): boolean {
  if (siteOf(url) !== site || !mayBeArticle(url)) return false
  const path = decoded(new URL(url).pathname)
  // Titles become addresses such as "/late-fees". Japanese or Arabic ones often have no hyphen.
  return /[\p{L}\p{N}]-[\p{L}\p{N}]|[^\0-\x7F]{6}/u.test(path) || LOOKS_LIKE_A_POST.test(path)
}

/** Puts the addresses whose words overlap most with `topic` first. Cheap, and good enough to pick what to open. */
export function rankByTopic(urls: string[], topic: string): string[] {
  const wanted = new Set(wordsOf(topic))
  const score = (url: string) => new Set(wordsOf(decoded(new URL(url).pathname))).intersection(wanted).size
  return urls.map((url) => ({ url, score: score(url) })).sort((a, b) => b.score - a.score).map(({ url }) => url)
}

/** A plain slice would keep the whole long text in memory for as long as somebody needs its first words. */
const start = (text: string, length: number) => Buffer.from(text.slice(0, length)).toString()

/** Opens one page, whatever is on it. Null when it can't be read. */
export async function openPage(fetchPage: FetchPage, url: string): Promise<{ post: Post; facts: PageFacts } | null> {
  try {
    const page = await fetchPage(url)
    // A program or a picture is no page to link to.
    if (page.status !== 200 || !/^(text\/html|application\/xhtml|$)/i.test(page.headers['content-type'] ?? '')) return null
    const facts = readPage(page.body, page.url)
    return { facts, post: { url: page.url, title: start(facts.heading || facts.title, 200), summary: start(facts.description || facts.text, 260) } }
  } catch {
    return null
  }
}

/** Opens up to `limit` addresses and returns those that are real, indexable articles. */
export async function openPosts(fetchPage: FetchPage, urls: string[], limit: number): Promise<Post[]> {
  const posts = new Map<string, Post>()
  for (const url of urls.slice(0, limit)) {
    const page = await openPage(fetchPage, url)
    if (page && !page.facts.robots.includes('noindex') && page.facts.text.length >= 600) posts.set(pageKey(page.post.url), page.post)
  }
  return [...posts.values()]
}

export function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((word) => !COMMON.has(word)).map((word) => word.replace(/(?<=\w{3})s$/, ''))
}

async function textOf(fetchPage: FetchPage, url: string): Promise<string> {
  try {
    const page = await fetchPage(url, { maxBytes: SITEMAP_BYTES })
    return page.status === 200 ? page.body : ''
  } catch {
    return ''
  }
}
