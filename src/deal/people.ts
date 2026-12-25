import type { Config } from '../config.ts'
import { siteOf } from '../web/url.ts'

/** Anybody can have an address there, so a shared domain proves nothing. */
const MAIL_PROVIDERS = /^((gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|icloud|me|mac|aol|proton|protonmail|pm|gmx|web|mail|zoho|yandex|fastmail|hey|qq|163|126|t-online|freenet|posteo|libero|virgilio|orange|wanadoo|laposte|onet|interia|seznam|naver|hanmail|rediffmail|comcast|btinternet|tuta|tutanota)\.|(free\.fr|sfr\.fr|wp\.pl|o2\.pl|ukr\.net|bk\.ru|list\.ru|inbox\.ru|uol\.com\.br|bol\.com\.br)$)/

/** Whether two addresses belong to the same person or to colleagues. */
export function samePerson(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return true
  const [domain, other] = [a, b].map((email) => siteOf(email.split('@')[1] ?? ''))
  return !!domain && domain === other && !MAIL_PROVIDERS.test(domain)
}

/** Whether an answer to this address gets lost: it's one for sending only, or the owner's own contact form. */
export function nobodyReads(email: string, { my_sites }: Pick<Config, 'my_sites'>): boolean {
  const [name = '', domain = ''] = email.split('@')
  return /^(no|do-?not|never)[-_.]?reply|^wordpress$/i.test(name) || my_sites.some(({ url }) => siteOf(url) === siteOf(domain))
}
