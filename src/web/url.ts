import { domainToASCII, domainToUnicode } from 'node:url'
import { parse } from 'tldts'

const TRACKING = /^(utm_|fbclid$|gclid$|mc_|ref$|source$)/i
/** Reserved names that never exist on the internet. The demo and the tests use them. */
const INVENTED = /\.(example|test)$/i

/** Blog hosts that give everybody a name of their own, but are missing in the public list of such hosts. */
const BLOG_HOSTS = new Set([
  'wordpress.com', 'substack.com', 'ghost.io', 'beehiiv.com', 'hashnode.dev', 'squarespace.com', 'weebly.com', 'strikingly.com', 'mystrikingly.com',
  'jimdofree.com', 'jimdosite.com', 'webnode.page', 'godaddysites.com', 'super.site', 'svbtle.com', 'micro.blog', 'posthaven.com', 'buttondown.com',
  'livejournal.com', 'typepad.com', 'over-blog.com', 'canalblog.com', 'neocities.org', 'edublogs.org', 'home.blog', 'fc2.com', 'livedoor.blog',
])

/** Browsers and servers give up at about this length, too. */
const LONGEST_ADDRESS = 2000

/**
 * The registrable domain of a URL or bare host: "https://blog.acme.co.uk/x" gives "acme.co.uk".
 * Sites on shared hosts keep their own name: "me.github.io" stays "me.github.io".
 */
export function siteOf(input: string): string | null {
  const found = parse(input.trim(), { allowPrivateDomains: true })
  if (!found.domain || found.isIp || !(found.isIcann || found.isPrivate || INVENTED.test(found.domain))) return null
  const site = domainToASCII(found.domain.toLowerCase())
  const name = BLOG_HOSTS.has(site) && domainToASCII(found.subdomain?.split('.').at(-1)?.toLowerCase() ?? '')
  return (name && name !== 'www' ? `${name}.${site}` : site) || null
}

/** The way people write a site: "müller.de" and not "xn--mller-kva.de". */
export function inWords(site: string): string {
  return domainToUnicode(site) || site
}

/** Turns "acme.com/blog" or "HTTP://Acme.com" into a full URL. Null when it isn't a web address. */
export function toUrl(input: string): string | null {
  const text = input.trim()
  const withScheme = /^https?:\/\//i.test(text) ? text : `https://${text}`
  try {
    const url = new URL(withScheme)
    return siteOf(url.hostname) && !url.username ? url.href : null
  } catch {
    return null
  }
}

/** One spelling per page, so that http/https, www, a trailing slash or a tracking tag make no difference. */
export function pageKey(input: string): string {
  try {
    const url = new URL(input)
    const query = [...url.searchParams]
      .filter(([name]) => !TRACKING.test(name))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => `${name}=${value}`)
      .join('&')
    const path = decoded(url.pathname).replace(/(?<!\/)\/+$/, '')
    return `${url.host.toLowerCase().replace(/^www\./, '')}${path}${query ? `?${query}` : ''}`
  } catch {
    return input
  }
}

/** Removes the campaign tags that outreach tools add to their links. */
export function withoutTracking(input: string): string {
  const url = new URL(input)
  for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name)
  return url.href
}

export function samePage(a: string, b: string): boolean {
  return pageKey(a) === pageKey(b)
}

/** "/caf%C3%A9" gives "/café". Broken escapes stay as they are. */
export function decoded(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** Scripts that put no spaces between words, as the inside of a character class for the flag "v". */
export const UNSPACED = String.raw`\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}`

/** In these, a sentence runs on right behind an address: "opsnotes.comと相互リンクしませんか". Korean does that with its endings. */
const JOINED = String.raw`${UNSPACED}\p{scx=Hangul}`
const LETTER = String.raw`[[\p{L}\p{N}]--[${JOINED}]]`
/** Each part of a name is written in one kind of script, so that is where an address begins or ends. */
const PART = String.raw`(?:${LETTER}(?:[${LETTER}\-]*${LETTER})?|(?<![${JOINED}])[[${JOINED}]&&\p{L}]+)`
const QUOTES = String.raw`"'\u0060“”„‟«»‹›‘’‚`
const URL_IN_TEXT = new RegExp([
  String.raw`(?<![@_.\-${LETTER}])(?:https?:\/\/)?`,
  String.raw`(?:${PART}\.)+[\p{L}--[${JOINED}]]{2,}(?::\d+)?`,
  String.raw`(?:[\/?#][^\s<>\|${QUOTES}${JOINED}\uff01-\uff65]*)?`,
].join(''), 'giv')

/** Every web address written in a text, full or bare. Email addresses are left out. */
export function findUrls(text: string): string[] {
  const urls = new Set<string>()
  const plain = text.replace(/\s?[[(]\s*dot\s*[\])]\s?/gi, '.')
  for (const [match] of plain.matchAll(URL_IN_TEXT)) {
    const url = match.length <= LONGEST_ADDRESS && toUrl(withoutPunctuation(match))
    if (url) urls.add(url)
  }
  return [...urls]
}

/** Drops the punctuation that follows an address in a sentence: "see acme.com/post)." */
export function withoutPunctuation(match: string): string {
  let text = match.replace(END_OF_SENTENCE, '')
  while (/[)\]}]$/.test(text)) {
    const open = { ')': '(', ']': '[', '}': '{' }[text.at(-1) as ')' | ']' | '}']
    if (text.split(open).length >= text.split(text.at(-1)!).length) break
    text = text.slice(0, -1).replace(END_OF_SENTENCE, '')
  }
  return text
}

const END_OF_SENTENCE = /(?<![.,;:!?*_…–—])[.,;:!?*_…–—]+$/
