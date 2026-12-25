import type { Config, MySite } from '../config.ts'
import type { Deal } from '../db.ts'
import { matchPages, type Reading } from '../llm/tasks.ts'
import type { Mail } from '../mail/index.ts'
import type { Tools } from '../tools.ts'
import { describeReport, isBlocked, pickPromising, type SiteReport, vetSites } from '../vet/index.ts'
import { topicOf } from '../vet/topics.ts'
import { findPostUrls, mayBeArticle, openFrontPage, openPage, openPosts, type Post, rankByTopic } from '../web/posts.ts'
import { findUrls, samePage, siteOf, toUrl, withoutTracking } from '../web/url.ts'

/** Chooses the two pages of a swap: the one of theirs that links to us, and the one of ours that links to them. */

const ARTICLES_COMPARED = 12
const SITES_TRIED = 3

type TheirPage =
  | { theirSite: string; theirPage: string; myTarget: string; myAnchor?: string | null; doubt: string | null }
  | { problem: 'no_site' | 'only_junk' | 'nothing_fits' | 'not_an_article'; note: string }

/** Finds the article that should link to us: the one they named, or the best one on the best site they offer. */
export async function chooseTheirPage(tools: Tools, deal: Deal, mails: Mail[], reading: Reading, mySite: MySite): Promise<TheirPage> {
  const { ask, config, fetchPage } = tools
  const inMails = addressesIn(mails)
  const reported = inMails.page(reading.link_to_owner.page)
  const page = reported && await realAddress(tools, reported)
  if (page && reading.link_to_owner.placed && !mayBeArticle(page)) return { problem: 'not_an_article', note: `They say their link is on ${page}, which isn't an article.` }
  const named = page && mayBeArticle(page) ? page : deal.theirPage
  const wanted = reading.link_to_owner.target && toUrl(reading.link_to_owner.target)
  // Whoever mistypes an address of ours would end up linking to an error page.
  const myTarget = wanted && siteOf(wanted) === siteOf(mySite.url) && await openPage(fetchPage, wanted) ? wanted : deal.myTarget
  // A site that was checked when the deal began isn't checked again with every email.
  if (named && myTarget && deal.theirSite && siteOf(named) === deal.theirSite && !isBlocked(deal.theirSite, config)) return { theirSite: deal.theirSite, theirPage: named, myTarget, doubt: null }

  let sites = named ? [siteOf(named)!] : [...new Set(reading.offered_sites.map(inMails.site).filter((site) => site !== null))]
  if (!sites.length) sites = await sitesInSheets(tools, mails)
  const mine = new Set(config.my_sites.map(({ url }) => siteOf(url)))
  sites = sites.filter((site) => !mine.has(site))
  if (!sites.length) return { problem: 'no_site', note: '' }

  const reports = await vetSites(tools, await pickPromising(tools, sites, config.limits.sites_checked_per_email), mySite, inMails.addressOn)
  const usable = byVerdict(reports)
  if (!usable.length) {
    const unchecked = sites.length - reports.length
    return { problem: 'only_junk', note: `${reports.map(describeReport).join('\n')}${unchecked ? `\nNot checked: ${unchecked} more` : ''}` }
  }

  const targets = await myTargets(tools, mySite)
  const topic = `${mySite.about} ${targets.map(({ title }) => title).join(' ')}`
  for (const report of usable.slice(0, SITES_TRIED)) {
    const doubt = report.verdict === 'maybe' ? `Not sure about ${describeReport(report)}.` : null
    if (named && myTarget) return { theirSite: report.site, theirPage: named, myTarget, doubt }
    const choices = [...(named ? [await openPosts(fetchPage, [named], 1)] : []), await articlesOn(tools, report.site, topic, inMails.addressOn(report.site))]
    for (const articles of choices) {
      if (!articles.length || !targets.length) continue
      const { match, talks_to_ai } = await ask(matchPages, { articles, targets })
      const from = match && articles[match.from - 1]
      const to = match && targets[match.to - 1]
      if (from && to && !talks_to_ai) {
        // The words are a suggestion for the partner, and their own article had a say in them.
        const myAnchor = topicOf(match.anchor, config.standards.never) ? null : match.anchor
        return { theirSite: report.site, theirPage: from.url, myTarget: to.url, myAnchor, doubt }
      }
    }
  }
  if (!targets.length) throw new Error(noneOfMine(mySite, mySite.link_targets.length ? 'the pages under "link_targets"' : 'your articles'))
  return { problem: 'nothing_fits', note: `No article there fits your pages, although the site is fine. ${describeReport(usable[0]!)}` }
}

/** That is no fault of the partner's, so the deal waits until the owner's site can be read again. */
const noneOfMine = ({ url }: MySite, what: string) => `None of ${what} could be read on ${url}. Is "url" in haystack.yaml right, and does the site let this tool in?`

/** Good sites first, the strongest on top. The doubtful ones only count when there is no good one. */
function byVerdict(reports: SiteReport[]): SiteReport[] {
  const strongest = reports.toSorted((a, b) => (b.numbers.authority ?? -1) - (a.numbers.authority ?? -1))
  const good = strongest.filter(({ verdict }) => verdict === 'good')
  return good.length ? good : strongest.filter(({ verdict }) => verdict === 'maybe')
}

/** Outreach tools send readers through a counting address first. What counts is the page behind it. */
async function realAddress({ fetchPage }: Tools, url: string): Promise<string> {
  const page = await openPage(fetchPage, url)
  return page && siteOf(page.post.url) !== siteOf(url) ? withoutTracking(page.post.url) : url
}

/**
 * Finds the article of ours that links to them. A page that the new emails ask for by address is taken if it's an
 * article with room for a link. If not, such as a partner page, the owner should know. A wish can also be in words.
 */
export async function chooseMyPage(tools: Tools, deal: Deal, mails: Mail[], wish: string | null, mySite: MySite, target: Post): Promise<{ page: string; doubt: string | null } | null> {
  const { ask, config, fetchPage } = tools
  const home = siteOf(mySite.url)!
  const hasRoom = (url: string) => otherLinksOn(tools, deal, url) < config.limits.swap_links_per_page
  const asked = addressesIn(mails).page(wish)
  let doubt: string | null = null
  if (asked && siteOf(asked) === home) {
    const [article] = mayBeArticle(asked) ? await openPosts(fetchPage, [asked], 1) : []
    if (article && siteOf(article.url) === home && hasRoom(article.url)) return { page: article.url, doubt }
    doubt = `They want their link on ${asked}, ${article ? 'but that page has its swap link already' : "which isn't an article"}.`
  } else if (deal.myPage && hasRoom(deal.myPage)) {
    return { page: deal.myPage, doubt }
  }
  const all = await articlesOn(tools, home, `${target.title} ${target.summary} ${wish ?? ''}`, mySite.url)
  if (!all.length) throw new Error(noneOfMine(mySite, 'your articles'))
  const mine = all.filter(({ url }) => hasRoom(url))
  if (!mine.length) return null
  const { match, talks_to_ai } = await ask(matchPages, { articles: mine, targets: [target], wish })
  const page = !talks_to_ai && match ? mine[match.from - 1]?.url : undefined
  return page ? { page, doubt } : null
}

/** Links that other swaps have on a page or were promised there. */
function otherLinksOn({ db }: Tools, deal: Deal, url: string): number {
  return db.standing().filter(({ id, status, myPage }) => id !== deal.id && status !== 'on_hold' && myPage !== null && samePage(myPage, url)).length
}

/** The articles on a site that come closest to a topic. An address that somebody named for the site is the best place to look. */
async function articlesOn({ config, fetchPage, articles }: Tools, site: string, topic: string, named: string | null): Promise<Post[]> {
  const key = `${site} ${named} ${topic}`
  const known = articles.get(key)
  if (known) return known
  let addresses = named ? await findPostUrls(fetchPage, named) : []
  if (!addresses.length) {
    const front = await openFrontPage(fetchPage, site)
    if ('page' in front) addresses = await findPostUrls(fetchPage, front.page.url)
  }
  const isFine = (words: string) => !topicOf(words, config.standards.never)
  const posts = (await openPosts(fetchPage, rankByTopic(addresses.filter(isFine), topic), ARTICLES_COMPARED)).filter(({ title }) => isFine(title))
  articles.set(key, posts)
  return posts
}

/** The pages the owner wants links to, or their own articles if they named none. */
async function myTargets(tools: Tools, mySite: MySite): Promise<Post[]> {
  if (!mySite.link_targets.length) return articlesOn(tools, siteOf(mySite.url)!, mySite.about, mySite.url)
  const pages: Post[] = []
  for (const { url, about } of mySite.link_targets) {
    if (about) pages.push({ url, title: about, summary: about })
    else pages.push(...[await openPage(tools.fetchPage, url)].flatMap((page) => page?.post ?? []))
  }
  return pages
}

/** Partners often keep their list in a public Google Sheet. */
async function sitesInSheets({ fetchPage }: Tools, mails: Mail[]): Promise<string[]> {
  const sites = new Set<string>()
  for (const url of partnerUrls(mails)) {
    const sheet = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([\w-]+)/.exec(url)?.[1]
    if (!sheet) continue
    const tab = /[#?&]gid=(\d+)/.exec(url)?.[1] ?? '0'
    const page = await fetchPage(`https://docs.google.com/spreadsheets/d/${sheet}/export?format=csv&gid=${tab}`, { accept: 'text/csv' }).catch(() => null)
    // A private sheet answers with a sign-in page instead.
    if (page?.status !== 200 || !page.headers['content-type']?.startsWith('text/csv')) continue
    for (const found of findUrls(page.body)) sites.add(siteOf(found)!)
  }
  return [...sites]
}

/** What Claude reports counts only if the address really stands in the partner's emails. */
export function addressesIn(mails: Mail[]) {
  const urls = partnerUrls(mails)
  const page = (reported: string | null): string | null => {
    const url = reported && toUrl(reported)
    const found = url && urls.find((known) => samePage(known, url))
    return found ? withoutTracking(found) : null
  }
  return {
    page,
    article(reported: string | null): string | null {
      const found = page(reported)
      return found && mayBeArticle(found) ? found : null
    },
    site(reported: string): string | null {
      const site = siteOf(findUrls(reported)[0] ?? reported)
      return site && urls.some((url) => siteOf(url) === site) ? site : null
    },
    /** An address on this site under a name of its own, such as "blog.acme.com". */
    addressOn(site: string): string | null {
      return urls.find((url) => siteOf(url) === site && ![site, `www.${site}`].includes(new URL(url).hostname)) ?? null
    },
  }
}

/** The site of ours that they write about. One that is named in their emails counts more than the address they wrote to. */
export function siteTheyMean({ my_sites }: Pick<Config, 'my_sites'>, mails: Mail[]): MySite | undefined {
  const to = mails.find(({ mine }) => !mine)?.to ?? []
  const named = [...partnerUrls(mails).map(siteOf), ...to.map((address) => siteOf(address.split('@')[1] ?? ''))]
  return named.flatMap((site) => my_sites.find(({ url }) => siteOf(url) === site) ?? [])[0]
}

export function partnerUrls(mails: Mail[]): string[] {
  return mails.filter(({ mine }) => !mine).flatMap(({ subject, text, links }) => [...findUrls(`${subject}\n${text}`), ...links.map(({ href }) => href)])
}
