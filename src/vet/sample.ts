import type { SiteSample } from '../llm/tasks.ts'
import type { FetchPage } from '../web/fetch.ts'
import { type Link, readPage } from '../web/html.ts'
import { findPostUrls, openFrontPage, openPage } from '../web/posts.ts'
import { decoded, siteOf } from '../web/url.ts'

const ARTICLES_OPENED = 6
const TITLES_LISTED = 25
/** "Share this" buttons and profile links stand on every blog and say nothing about it. */
const SOCIAL = /(^|\.)(facebook|twitter|x|linkedin|instagram|youtube|pinterest|reddit|threads|tiktok|whatsapp|telegram|bsky|chatgpt|claude|perplexity|google|gravatar)\.(com|net|app|org|ai)$|^(wa|t)\.me$/
const SELLS_SPACE = /write[-\s]?for[-\s]?us|guest[-\s]?post|sponsored|advertis|contribut|link[-\s]?insertion/i
const PRICE_OR_LINK_TALK = /(guest|sponsored|paid)\s+(post|article|content)|link\s+insertion|do-?follow|casino|[$€£]\s?\d/i

type Outgoing = Pick<Link, 'text' | 'href'>

export type Look =
  | { opened: false; gone: boolean; problem: string }
  | {
    opened: true
    /** Set when the address leads to a different site. */
    forwardsTo: string | null
    articlesRead: number
    /** Links to other sites, first those in the articles and then those on the front page. */
    outgoing: Outgoing[]
    /** How many posts mention casinos, where the site lets anybody count. Sites that sell links have hundreds. */
    casino: { posts: number; of: number } | null
    sample: SiteSample
  }

/** Reads what a visitor would see: the front page, some articles from different times, and pages that sell space. */
export async function lookAt(fetchPage: FetchPage, site: string, named: string | null = null): Promise<Look> {
  const home = await openFrontPage(fetchPage, site, named)
  if ('problem' in home) return { opened: false, ...home }
  const landed = siteOf(home.page.url) ?? site
  const toOthers = (links: Link[]): Outgoing[] => links.filter(({ href }) => {
    const other = siteOf(href)
    return other && other !== site && other !== landed && !SOCIAL.test(new URL(href).hostname)
  }).map(({ text, href }) => ({ text: text.replace(/\s+/g, ' ').trim(), href }))

  const front = readPage(home.page.body, home.page.url)
  const posts = await findPostUrls(fetchPage, home.page.url)
  const inArticles: Outgoing[][] = []
  const articles: SiteSample['articles'] = []
  for (const url of spread(posts, ARTICLES_OPENED)) {
    const article = (await openPage(fetchPage, url))?.facts
    if (!article) continue
    const links = toOthers(article.links.filter(({ boilerplate }) => !boilerplate))
    inArticles.push(links)
    articles.push({
      title: (article.heading || article.title).trim().slice(0, 150),
      links: [...new Set(links.map(({ text, href }) => `"${text.slice(0, 60)}" to ${new URL(href).hostname}`))].slice(0, 12),
    })
  }

  const sellsLinks: string[] = []
  const offers = front.links.filter((link) => siteOf(link.href) === landed && SELLS_SPACE.test(`${link.text} ${link.href}`))
  for (const url of [...new Set(offers.map(({ href }) => href))].slice(0, 2)) {
    const lines = (await openPage(fetchPage, url))?.facts.text.split('\n').filter((line) => PRICE_OR_LINK_TALK.test(line)) ?? []
    sellsLinks.push(...lines.slice(0, 5).map((line) => line.trim().slice(0, 200)))
  }

  return {
    opened: true,
    forwardsTo: landed === site ? null : landed,
    articlesRead: articles.length,
    outgoing: [...inArticles.flat(), ...toOthers(front.links)],
    casino: await countCasinoPosts(fetchPage, home.page.url),
    sample: {
      site,
      title: front.title.slice(0, 200),
      description: front.description.slice(0, 500),
      text: front.text.slice(0, 3000),
      articles,
      otherArticles: spread(posts, TITLES_LISTED).map((url) => decoded(new URL(url).pathname).slice(0, 150)),
      sellsLinks,
    },
  }
}

/** WordPress tells anybody how many posts there are and how many match a word. */
async function countCasinoPosts(fetchPage: FetchPage, home: string): Promise<{ posts: number; of: number } | null> {
  const count = async (search: string) => {
    const page = await fetchPage(new URL(`/wp-json/wp/v2/posts?per_page=1&_fields=id${search}`, home).href, { accept: 'application/json' })
    return page.status === 200 ? Number(page.headers['x-wp-total'] ?? NaN) : NaN
  }
  try {
    const of = await count('')
    const posts = of > 0 ? await count('&search=casino') : NaN
    return Number.isNaN(posts) ? null : { posts, of }
  } catch {
    return null
  }
}

/** Takes items from all over the list, because link sellers put clean articles at the top. */
function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items
  return Array.from({ length: count }, (_, index) => items[Math.round((index * (items.length - 1)) / (count - 1))]!)
}
