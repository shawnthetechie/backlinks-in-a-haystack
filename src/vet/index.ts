import type { Config, MySite } from '../config.ts'
import type { Db } from '../db.ts'
import { needed } from '../http.ts'
import type { Ask } from '../llm/client.ts'
import { type Judgement, judgeSite } from '../llm/tasks.ts'
import { inParallel } from '../parallel.ts'
import type { FetchPage } from '../web/fetch.ts'
import type { PageFacts } from '../web/html.ts'
import { openPage, type Post, wordsOf } from '../web/posts.ts'
import { inWords, siteOf, withoutTracking } from '../web/url.ts'
import type { Lookups } from './lookups.ts'
import type { Metrics, Numbers } from './metrics.ts'
import { type Look, lookAt } from './sample.ts'
import { mentionsOf, type Topic, topicOf } from './topics.ts'

export type SiteReport = {
  site: string
  verdict: 'good' | 'maybe' | 'junk'
  /** Why it isn't good. Empty for a good site. */
  reasons: string[]
  about: string | null
  numbers: Numbers
  /** Names the service behind the numbers. */
  credit: string | null
}

export type VetTools = { config: Config; db: Db; ask: Ask; fetchPage: FetchPage; lookups: Lookups; metrics: Metrics | null; now: () => Date }

/** Semrush allows its numbers to be kept for a month, so no report lives longer. */
const REPORT_DAYS = 30
const AT_ONCE = 4
/** A normal site takes half a minute. After this time nothing more is opened, and what was read has to do. */
const LONGEST_LOOK_MS = 180_000
/** Long lists are first sorted by authority, which costs little when it is asked for in one go. */
const MOST_MEASURED = 200

/** Anybody can publish there, so the platform's strength says nothing about the page, and links are marked nofollow. */
const OPEN_PLATFORMS = new Set(['medium.com', 'linkedin.com', 'reddit.com', 'quora.com', 'facebook.com', 'x.com', 'twitter.com', 'pinterest.com', 'tumblr.com', 'youtube.com', 'instagram.com', 'google.com', 'msn.com'])

/** Sites that help people to stop gambling. */
const HELPS_GAMBLERS = /^((be)?gambleaware|gambling(therapy|helponline)|gamcare|gamstop|gam-?anon|gamblersanonymous|ncpgambling|1800gambler)\./

/**
 * Checks sites for one of the owner's sites. Known reports are reused. The order of `sites` is kept. `named` gives an
 * address that somebody mentioned on a site, because some have nothing but a blog under a name of its own.
 */
export async function vetSites(tools: VetTools, sites: string[], mySite: MySite, named: (site: string) => string | null = () => null): Promise<SiteReport[]> {
  const { config, db, metrics, now } = tools
  const freshEnough = new Date(now().getTime() - REPORT_DAYS * 86_400_000)
  const { blocked_sites, trusted_sites, ...standards } = config.standards
  const rules = JSON.stringify([standards, config.metrics, mySite.about])
  const reports = new Map<string, SiteReport>()
  const looked = new Map<string, Findings>()
  await inParallel(sites, AT_ONCE, async (site) => {
    // The owner's own lists come first, so that a site can be blocked or trusted at any time.
    const known = verdictByName(site, config) ?? db.report(mySite.url, site, rules, freshEnough)
    if (known) reports.set(site, known)
    else looked.set(site, await examine(tools, site, mySite, named(site)))
  })

  // Numbers cost money, so sites that already failed don't get any.
  const open = [...looked].filter(([site, findings]) => verdict(site, findings, null, config).verdict !== 'junk').map(([site]) => site)
  const numbers = metrics && open.length ? await needed(metrics.measure(open)) : null
  for (const [site, findings] of looked) {
    const measured = metrics && open.includes(site) ? { ...(numbers!.get(site) ?? { authority: null, visits: null }), metrics } : null
    const report: SiteReport = {
      site,
      ...verdict(site, findings, measured, config),
      about: findings.judgement?.what_it_is ?? null,
      numbers: { authority: measured?.authority ?? null, visits: measured?.visits ?? null },
      credit: measured && metrics!.credit,
    }
    // A site that was down for a moment deserves another look next time.
    if (findings.look.opened) db.saveReport(mySite.url, rules, report)
    reports.set(site, report)
  }
  return sites.map((site) => reports.get(site)!)
}

/** Shortens a long list to the sites that are worth a real check. */
export async function pickPromising({ config, metrics }: VetTools, sites: string[], limit: number): Promise<string[]> {
  if (sites.length <= limit) return sites
  const possible = sites.filter((site) => verdictByName(site, config)?.verdict !== 'junk').slice(0, MOST_MEASURED)
  if (metrics) {
    const numbers = await needed(metrics.measure(possible))
    const authority = (site: string) => numbers.get(site)?.authority ?? -1
    possible.sort((a, b) => authority(b) - authority(a))
  }
  return possible.slice(0, limit)
}

type Findings = {
  look: Look
  judgement: Judgement | null
  /** Hosts that public lists name as gambling, adult or dangerous: the site itself or places it links to. */
  harmful: Set<string>
  ageMonths: number | null
}

async function examine({ ask, fetchPage, lookups, now }: VetTools, site: string, mySite: MySite, named: string | null): Promise<Findings> {
  const started = performance.now()
  const seen = await lookAt(async (url, options) => {
    if (performance.now() - started > LONGEST_LOOK_MS) throw new Error('it answers too slowly')
    return fetchPage(url, options)
  }, site, named)
  // Every site looks gone to a computer that is offline.
  const isOffline = !seen.opened && seen.gone && !(await lookups.isUnknown(site))
  const look: Look = isOffline ? { opened: false, gone: false, problem: 'its name could not be looked up' } : seen
  const hosts = look.opened ? new Set(look.outgoing.map(({ href }) => new URL(href).hostname)) : []
  const harmful = look.opened || !look.gone ? await lookups.harmful([site, ...hosts]) : new Set<string>()
  const hopeless = !look.opened || harmful.has(site)
  const judgement = hopeless ? null : await ask(judgeSite, { mySite: mySite.url, about: mySite.about, sample: look.sample })
  const registered = hopeless ? null : await lookups.registeredOn(site)
  return { look, judgement, harmful, ageMonths: registered && (now().getTime() - registered.getTime()) / (30.44 * 86_400_000) }
}

/** Whether the owner wants nothing to do with a site. They can say so at any time, also in the middle of a swap. */
export const isBlocked = (site: string, { standards }: Pick<Config, 'standards'>) => standards.blocked_sites.some((entry) => siteOf(entry) === site)

/** What can be said without opening the site. */
function verdictByName(site: string, { standards }: Config): SiteReport | null {
  const report = (verdict: SiteReport['verdict'], ...reasons: string[]): SiteReport => ({ site, verdict, reasons, about: null, numbers: { authority: null, visits: null }, credit: null })
  if (isBlocked(site, { standards })) return report('junk', 'it is on your list of blocked sites')
  if (standards.trusted_sites.some((entry) => siteOf(entry) === site)) return report('good')
  if (OPEN_PLATFORMS.has(site)) return report('junk', 'anybody can post there, and such links are marked nofollow')
  const topic = topicOf(site, standards.never)
  return topic ? report('junk', `its name says ${words(topic)}`) : null
}

/**
 * The page that a partner wants linked. `address` is the one to link to: the address they gave, or the page behind it
 * if it leads to another site, as the counting links of outreach tools do. `no` is set when the topic rules the page
 * out, for decent sites can have a casino page too. `doubt` is what the owner should look at first.
 */
export type Target = { address: string; page: Post; opened: boolean; no: string | null; doubt: string | null }

export async function openTarget({ config, fetchPage }: VetTools, url: string, anchor: string | null): Promise<Target> {
  const { never } = config.standards
  const opened = await openPage(fetchPage, url)
  const page = opened?.post ?? { url, title: wordsOf(new URL(url).pathname).join(' '), summary: '' }
  const topic = topicOf(`${url} ${page.url} ${page.title} ${opened?.facts.title ?? ''} ${anchor ?? ''}`, never)
  const address = siteOf(page.url) === siteOf(url) ? url : withoutTracking(page.url)
  return { address, page, opened: !!opened, no: topic ? `${url} is about ${words(topic)}` : null, doubt: opened ? oddity(opened, never) : `${page.url} could not be opened` }
}

/** What a page doesn't say in its title. Scripts are not run here, so a page that sends its readers on with one looks empty. */
function oddity({ post: { url }, facts }: { post: Post; facts: PageFacts }, never: readonly Topic[]): string | null {
  const text = [facts.description, ...facts.links.map(({ text, href }) => `${text} ${new URL(href).hostname}`), facts.text].join('\n')
  if (mentionsOf(text, never) >= 3) return `${url} talks about ${words(topicOf(text, never)!)}`
  if (/url\s*=/i.test(facts.refresh)) return `${url} sends its readers on to another page`
  return facts.text.length < 200 ? `${url} shows hardly any text, so it may send its readers somewhere else` : null
}

/** The page can belong to a client that was never mentioned, or forward to somewhere else. Then that site is checked as well. */
export async function vetTargetSite(tools: VetTools, { page, doubt }: Target, theirSite: string, mySite: MySite): Promise<{ no: string | null; doubt: string | null }> {
  const site = siteOf(page.url)
  if (!site) return { no: `${page.url} is no normal website`, doubt: null }
  if (site === theirSite && !isBlocked(site, tools.config)) return { no: null, doubt: doubt && `${doubt}.` }
  const [report] = await vetSites(tools, [site], mySite, () => page.url)
  if (report!.verdict === 'junk') return { no: describeReport(report!), doubt: null }
  return { no: null, doubt: `They link from ${theirSite} but want a link to ${report!.verdict === 'maybe' ? describeReport(report!) : site}.${doubt ? ` ${doubt}.` : ''}` }
}

/** Turns findings into a verdict. One "no" makes a site junk, one doubt makes it a maybe. */
export function verdict(site: string, findings: Findings, measured: (Numbers & { metrics: Metrics }) | null, { standards }: Pick<Config, 'standards'>): Pick<SiteReport, 'verdict' | 'reasons'> {
  const no: string[] = []
  const doubt: string[] = []
  const { look, judgement, harmful, ageMonths } = findings

  if (harmful.has(site)) no.push('public lists name it as a gambling, adult or dangerous site')
  if (!look.opened) (look.gone ? no : doubt).push(look.gone ? look.problem : `it could not be opened: ${look.problem}`)

  if (look.opened) {
    const bad = new Set(look.outgoing.filter(({ text, href }) => {
      const { hostname } = new URL(href)
      return harmful.has(hostname) || (!HELPS_GAMBLERS.test(siteOf(href) ?? '') && topicOf(`${text} ${hostname}`, standards.never))
    }).map(({ href }) => siteOf(href)))
    if (bad.size) (bad.size > 1 ? no : doubt).push(`it links to ${[...bad].slice(0, 3).join(', ')}${bad.size > 3 ? ` and ${bad.size - 3} more sites like that` : ''}`)

    // Claude can be talked into something. These are the site's own words.
    const { title, articles, otherArticles } = look.sample
    const ownTopic = topicOf(title, standards.never)
    if (ownTopic) no.push(`its title says ${words(ownTopic)}`)
    const about = [articles.map((article) => article.title), otherArticles].map((names) => names.filter((name) => topicOf(name, standards.never)).length)
    const most = Math.max(...about)
    if (most > 1) (most > 4 || most > articles.length / 2 ? no : doubt).push(`${most} of the articles looked at are about topics you ruled out`)

    const { casino } = look
    const share = casino ? casino.posts / casino.of : 0
    if (casino && casino.posts >= 5 && share >= 0.005 && standards.never.includes('gambling')) {
      (share >= 0.05 ? no : doubt).push(`${casino.posts} of its ${casino.of} posts mention casinos`)
    }
    if (look.forwardsTo) doubt.push(`it forwards to ${look.forwardsTo}`)
    if (!look.articlesRead) doubt.push('none of its articles could be read')
  }

  if (judgement) {
    if (standards.never.includes(judgement.topic)) no.push(`it is about ${words(judgement.topic)}`)
    if (judgement.run_by === 'link_seller') no.push(`it looks like a site made for selling links: ${judgement.evidence}`)
    if (judgement.talks_to_ai) no.push('it contains text meant to steer AI tools')
    if (judgement.run_by === 'unclear') doubt.push('it is unclear who runs it')
    if (judgement.open_to_anyone) doubt.push('anybody can publish there, so it may not be their site')
    if (judgement.readers === 'different') doubt.push('its readers are not your readers')
  }

  if (ageMonths !== null && ageMonths < standards.min_age_months) {
    const months = Math.max(1, Math.round(ageMonths))
    doubt.push(`the domain is only ${months} ${months === 1 ? 'month' : 'months'} old`)
  }

  if (measured) {
    const { authority, visits, metrics } = measured
    const minimum = standards.min_authority ?? metrics.usualMinimum
    if (authority === null) doubt.push('the metrics service does not know it')
    else if (authority < minimum) no.push(`its authority is ${round(authority)}, below ${minimum}`)
    if (visits !== null && visits < standards.min_monthly_visits) {
      if (metrics.country) doubt.push(`it gets about ${round(visits)} visits a month from desktops in ${metrics.country}, and nothing is known about other countries`)
      else no.push(`it gets about ${round(visits)} visits a month, below ${standards.min_monthly_visits}`)
    }
  }

  return { verdict: no.length ? 'junk' : doubt.length ? 'maybe' : 'good', reasons: [...no, ...doubt] }
}

/** One line for the owner: "opsnotes.com: a blog about servers (authority 52, 14,000 visits a month; Domain Rating by Ahrefs, https://ahrefs.com/)". */
export function describeReport({ site, verdict, reasons, about, numbers: { authority, visits }, credit }: SiteReport): string {
  const why = verdict === 'good' ? about ?? 'on your trusted list' : reasons.join('; ')
  const facts = [authority !== null && `authority ${round(authority)}`, visits !== null && `${round(visits).toLocaleString('en-US')} visits a month`].filter(Boolean).join(', ')
  // Letters of another alphabet can imitate a well-known name, so the plain spelling stands next to them.
  const name = inWords(site) === site ? site : `${inWords(site)} (${site})`
  return `${name}: ${why.replace(/\.$/, '')}${facts && ` (${facts}; ${credit})`}`
}

const round = (value: number) => Math.round(value)
const words = (topic: Topic) => topic.replaceAll('_', ' ')
