import type { FetchPage, Page } from './fetch.ts'
import { type Link, readPage } from './html.ts'
import { crawlRules } from './robots.ts'
import { samePage, siteOf } from './url.ts'

/** More links to other sites than this, and the page is a list of links rather than an article. */
const LINK_LIST = 80

export type LinkCheck = {
  /** `unknown` means the page could not be read, which is not proof that the link is gone. */
  state: 'live' | 'missing' | 'unknown'
  /** Reasons why search engines may not count the link. Empty for a clean one. */
  problems: string[]
  anchor: string | null
  /** What the page calls itself. */
  title: string
  /** For a missing link: another page of the same site that the page does link to. */
  other: string | null
  detail: string
}

/** Opens `page` and reports whether it links to `target`, and whether that link counts. */
export async function checkLink(fetchPage: FetchPage, page: string, target: string): Promise<LinkCheck> {
  let response: Page
  try {
    response = await fetchPage(page)
  } catch (error) {
    return unknown(`${page} could not be opened: ${(error as Error).message}`)
  }
  if (response.status === 404 || response.status === 410) {
    return { state: 'missing', problems: [], anchor: null, title: '', other: null, detail: `${page} no longer exists (${response.status})` }
  }
  if (response.status !== 200) return unknown(`${page} answered with status ${response.status}`)

  const facts = readPage(response.body, response.url)
  const title = `${facts.title} ${facts.heading}`.trim()
  const link = bestLink(facts.links.filter((candidate) => samePage(candidate.href, target)))
  if (!link) {
    if (response.truncated || !facts.isWhole) return unknown(`${page} is too long to read to the end`)
    if (!facts.links.length && facts.text.length < 200) return unknown(`${page} shows no text without JavaScript, so this tool can't read it`)
    const other = facts.links.find((candidate) => siteOf(candidate.href) === siteOf(target))?.href ?? null
    return {
      state: 'missing', problems: [], anchor: null, title, other,
      detail: other ? `${page} links to ${other}, not to ${target}` : `${page} has no link to ${target}`,
    }
  }

  const problems = marksOf(link).map((value) => `marked ${value}`)
  if (link.hidden) problems.push('hidden from readers')
  else if (isEmpty(link)) problems.push('without any words that a reader could click')
  const robots = [...facts.robots, ...headerRobots(response.headers['x-robots-tag'] ?? '')]
  if (robots.includes('noindex') || robots.includes('none')) problems.push('page is set to noindex')
  if (robots.includes('nofollow') || robots.includes('none')) problems.push('page is set to nofollow')
  if (facts.canonical && !samePage(facts.canonical, response.url)) problems.push(`page names ${facts.canonical} as the original`)
  if (!(await googleMayOpen(fetchPage, response.url))) problems.push('page is blocked in robots.txt')
  const others = new Set(facts.links.map(({ href }) => siteOf(href)).filter((site) => site && site !== siteOf(response.url))).size
  if (others > LINK_LIST) problems.push(`page links to ${others} other sites`)
  return {
    state: 'live', problems, anchor: link.text.trim() || null, title, other: null,
    detail: problems.length ? `link is up, but ${problems.join(', ')}` : 'link is up and counts',
  }
}

function unknown(detail: string): LinkCheck {
  return { state: 'unknown', problems: [], anchor: null, title: '', other: null, detail }
}

/** Values that tell search engines not to count a link. Others, such as "noopener", don't matter to them. */
const marksOf = ({ rel }: Link) => rel.filter((value) => ['nofollow', 'ugc', 'sponsored'].includes(value))
const isEmpty = ({ text, hasPicture }: Link) => !hasPicture && !/[\p{L}\p{N}]/u.test(text)

/** A page can link twice. The clean, visible one in the text speaks for the page. */
function bestLink(links: Link[]): Link | undefined {
  const flaws = (link: Link) => (link.hidden || isEmpty(link) ? 10 : 0) + (marksOf(link).length ? 5 : 0) + (link.boilerplate ? 1 : 0)
  return links.toSorted((a, b) => flaws(a) - flaws(b))[0]
}

/** "noindex, nofollow" or "googlebot: noindex". Rules that name another crawler don't count. */
function headerRobots(header: string): string[] {
  const values: string[] = []
  let crawler = ''
  for (const part of header.toLowerCase().split(',')) {
    const named = /^\s*([a-z][\w-]*)\s*:\s*(.*)$/.exec(part)
    const isDate = named?.[1] === 'unavailable_after' || named?.[1]?.startsWith('max-')
    if (named && !isDate) crawler = named[1]!
    if (!crawler || crawler === 'googlebot') values.push((named && !isDate ? named[2]! : part).trim())
  }
  return values
}

async function googleMayOpen(fetchPage: FetchPage, url: string): Promise<boolean> {
  try {
    const robots = await fetchPage(new URL('/robots.txt', url).href, { accept: 'text/plain' })
    return robots.status !== 200 || crawlRules(robots.body, 'googlebot')(url)
  } catch {
    return true
  }
}
