import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { callJson, callText } from '../http.ts'

/** Free public sources that know something about any site. */
export interface Lookups {
  /** Which of these hosts are gambling, adult or dangerous sites. */
  harmful(hosts: string[]): Promise<Set<string>>
  /** Null when the registry doesn't say, which is normal for some countries. */
  registeredOn(site: string): Promise<Date | null>
  /** Whether the internet knows no such name. Without a connection that can't be said, so then it's false. */
  isUnknown(site: string): Promise<boolean>
}

/**
 * HaGeZi's list of about 120,000 gambling sites, one per line. It is under the GPL-3.0, so it is downloaded and never
 * shipped with this tool.
 */
const GAMBLING_LIST = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/gambling.medium-onlydomains.txt'
const LIST_DAYS = 7
/** The list costs nothing. Every question to the DNS service is a request. */
const MOST_ASKED = 20

/** Which registry answers for which ending, as published by IANA: [[["com", "net"], ["https://rdap.verisign.com/com/v1/"]], ...] */
type Registries = { services: [string[], string[]][] }
let registries: Promise<Registries> | undefined

/** Popular endings that are missing in IANA's list. */
const UNLISTED: Record<string, string> = {
  io: 'https://rdap.identitydigital.services/rdap/',
  me: 'https://rdap.identitydigital.services/rdap/',
  sh: 'https://rdap.identitydigital.services/rdap/',
  co: 'https://rdap.registry.co/co/',
  us: 'https://rdap.nic.us/',
}

/** `folder` is where the gambling list is kept. */
export function publicLookups(folder: string, log: (line: string) => void): Lookups {
  let gambling: Promise<Set<string>> | undefined
  return {
    async harmful(hosts) {
      const list = await (gambling ??= gamblingSites(join(folder, 'gambling-sites.txt'), log))
      const found = new Set(hosts.filter((host) => withParents(host).some((name) => list.has(name))))
      await Promise.all(hosts.filter((host) => !found.has(host)).slice(0, MOST_ASKED).map(async (host) => {
        if (await isFiltered(host).catch(() => false)) found.add(host)
      }))
      return found
    },
    registeredOn,
    isUnknown: async (site) => (await askDns(site).catch(() => null))?.Status === NO_SUCH_NAME,
  }
}

async function gamblingSites(file: string, log: (line: string) => void): Promise<Set<string>> {
  const age = existsSync(file) ? Date.now() - statSync(file).mtimeMs : Infinity
  if (age > LIST_DAYS * 86_400_000) {
    try {
      const text = await callText('HaGeZi DNS blocklists', GAMBLING_LIST)
      if (!/^bet365\.com$/m.test(text)) throw new Error('the file has a new format')
      writeFileSync(file, text)
    } catch (error) {
      log(`The list of gambling sites could not be updated: ${(error as Error).message}`)
      if (age === Infinity) return new Set()
    }
  }
  return new Set(readFileSync(file, 'utf8').split('\n').filter((line) => line && !line.startsWith('#')))
}

/** "www.shop.acme.com" gives itself, "shop.acme.com" and "acme.com". */
function withParents(host: string): string[] {
  const parts = host.split('.')
  return parts.slice(0, -1).map((_, index) => parts.slice(index).join('.'))
}

const NO_SUCH_NAME = 3

/** Cloudflare's family DNS answers 0.0.0.0 for adult and dangerous sites. It doesn't cover casinos. */
async function isFiltered(host: string): Promise<boolean> {
  const { Answer = [] } = await askDns(host)
  return Answer.some(({ data }) => data === '0.0.0.0')
}

function askDns(host: string): Promise<{ Status: number; Answer?: { data: string }[] }> {
  return callJson('Cloudflare DNS', `https://family.cloudflare-dns.com/dns-query?${new URLSearchParams({ name: host, type: 'A' })}`, { headers: { accept: 'application/dns-json' } })
}

async function registeredOn(site: string): Promise<Date | null> {
  try {
    const ending = site.split('.').at(-1)!
    registries ??= callJson<Registries>('IANA', 'https://data.iana.org/rdap/dns.json').catch((error) => {
      registries = undefined
      throw error
    })
    const registry = UNLISTED[ending] ?? (await registries).services.find(([endings]) => endings.includes(ending))?.[1][0]
    if (!registry) return null
    const { events = [] } = await callJson<{ events?: { eventAction: string; eventDate: string }[] }>(
      'RDAP', new URL(`domain/${encodeURIComponent(site)}`, registry).href, { headers: { accept: 'application/rdap+json' } })
    const registered = events.find(({ eventAction }) => eventAction === 'registration')
    return registered ? new Date(registered.eventDate) : null
  } catch {
    return null
  }
}
