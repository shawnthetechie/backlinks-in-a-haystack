import { type MetricsSettings, secret } from '../config.ts'
import { callJson, ServiceError } from '../http.ts'
import { siteOf } from '../web/url.ts'

/** Null means that the service doesn't know, which is not the same as zero. */
export type Numbers = { authority: number | null; visits: number | null }

export interface Metrics {
  /** Printed next to the numbers, wherever they are shown. Ahrefs asks for exactly these words and this link. */
  credit: string
  /**
   * What a decent small site reaches on this service's 0 to 100 scale. The scales differ, so these are
   * starting points to adjust, not official limits.
   */
  usualMinimum: number
  /** Set if visits are only counted in one country. Then a low number says little about a site from elsewhere. */
  country?: string
  measure(sites: string[]): Promise<Map<string, Numbers>>
}

export function createMetrics(settings: MetricsSettings): Metrics | null {
  switch (settings.type) {
    case 'none': return null
    case 'ahrefs_free': return ahrefsFree(secret(settings.key_env, 'Ahrefs'))
    case 'ahrefs': return ahrefs(secret(settings.key_env, 'Ahrefs'))
    case 'semrush': return semrush(secret(settings.key_env, 'Semrush'), settings.country)
    case 'dataforseo': return dataForSeo(secret(settings.login_env, 'DataForSEO'), secret(settings.password_env, 'DataForSEO'))
  }
}

/** https://ahrefs.com/legal/domain-rating-license */
const AHREFS_CREDIT = 'Domain Rating by Ahrefs, https://ahrefs.com/'

/** Only the Domain Rating, but it costs nothing and needs no paid plan. */
function ahrefsFree(key: string): Metrics {
  return {
    credit: AHREFS_CREDIT,
    usualMinimum: 20,
    async measure(sites) {
      const { domain_rating } = await callJson<{ domain_rating: { targets: { target: string; domain_rating: number | null }[] } }>(
        'Ahrefs', 'https://api.ahrefs.com/v3/public/domain-rating-free', {
          repeatable: true,
          headers: { authorization: `Bearer ${key}` },
          json: { targets: sites.map((site) => `https://${site}`), version: 'dr3' },
        })
      return new Map(domain_rating.targets.map(({ target, domain_rating: authority }) => [siteOf(target) ?? target, { authority, visits: null }]))
    },
  }
}

/** Needs a plan with API units, Lite or higher. */
function ahrefs(key: string): Metrics {
  return {
    credit: AHREFS_CREDIT,
    usualMinimum: 20,
    async measure(sites) {
      const found = new Map<string, Numbers>()
      for (const batch of inBatches(sites, 100)) {
        const { targets } = await callJson<{ targets: { url: string; domain_rating: number | null; org_traffic: number | null }[] }>(
          'Ahrefs', 'https://api.ahrefs.com/v3/batch-analysis/batch-analysis', {
            repeatable: true,
            headers: { authorization: `Bearer ${key}` },
            json: { select: ['url', 'domain_rating', 'org_traffic'], targets: batch.map((site) => ({ url: `https://${site}`, mode: 'subdomains', protocol: 'both' })) },
          })
        for (const { url, domain_rating, org_traffic } of targets) found.set(siteOf(url) ?? url, { authority: domain_rating, visits: org_traffic })
      }
      return found
    },
  }
}

/** API version 4. Traffic is counted for one country. */
function semrush(key: string, country: string): Metrics {
  const get = async <T>(path: string, query: Record<string, string>): Promise<T | null> => {
    const { data } = await callJson<{ data?: T }>('Semrush', `https://api.semrush.com/apis/v4/${path}?${new URLSearchParams(query)}`, { headers: { authorization: `Apikey ${key}` } })
    return data ?? null
  }
  return {
    credit: `Authority Score and visits from desktops in ${country} by Semrush`,
    usualMinimum: 12,
    country,
    async measure(sites) {
      const found = new Map<string, Numbers>()
      for (const site of sites) {
        const where = { url: site, scope: 'ROOT_DOMAIN' }
        const links = await get<{ score?: number }>('backlinks/v1/overview', where)
        const traffic = await get<{ metrics?: { organic_traffic?: number } }>(
          'domain-analytics/v1/domain-summaries/monthly', { ...where, country, device_type: 'DESKTOP', fields: 'rank,month,organic_traffic' })
        found.set(site, { authority: links?.score ?? null, visits: traffic?.metrics?.organic_traffic ?? null })
      }
      return found
    },
  }
}

type DataForSeoAnswer<T> = { status_code: number; status_message: string; tasks?: { status_code: number; status_message: string; result?: { items?: T[] }[] | null }[] }

/** Prepaid and without a subscription. One call covers up to 1,000 sites and all countries. */
function dataForSeo(login: string, password: string): Metrics {
  async function items<T>(path: string, task: Record<string, unknown>): Promise<T[]> {
    const answer = await callJson<DataForSeoAnswer<T>>('DataForSEO', `https://api.dataforseo.com/v3/${path}`, {
      repeatable: true,
      headers: { authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}` },
      json: [task],
    })
    const problem = [answer, ...(answer.tasks ?? [])].find(({ status_code }) => status_code !== 20000)
    // Their own numbers follow the usual ones: 40200 means "payment required", like 402.
    if (problem) throw new ServiceError(`DataForSEO: ${problem.status_message}`, Math.floor(problem.status_code / 100))
    return (answer.tasks ?? []).flatMap(({ result }) => result ?? []).flatMap(({ items }) => items ?? [])
  }
  return {
    credit: 'Rank and visits by DataForSEO',
    usualMinimum: 10,
    async measure(sites) {
      const ranks = await items<{ target: string; rank: number | null }>('backlinks/bulk_ranks/live', { targets: sites, rank_scale: 'one_hundred' })
      const traffic = await items<{ target: string; metrics?: { organic?: { etv: number | null } | null } }>(
        'dataforseo_labs/google/bulk_traffic_estimation/live', { targets: sites, item_types: ['organic'] })
      const rankOf = new Map(ranks.map(({ target, rank }) => [target, rank]))
      const visitsOf = new Map(traffic.map(({ target, metrics }) => [target, metrics?.organic?.etv ?? null]))
      return new Map(sites.map((site) => [site, { authority: rankOf.get(site) ?? null, visits: visitsOf.get(site) ?? null }]))
    },
  }
}

function inBatches<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))
}
