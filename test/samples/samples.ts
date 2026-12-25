import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Reading } from '../../src/llm/tasks.ts'
import { gmail } from '../../src/mail/gmail.ts'
import type { Thread } from '../../src/mail/index.ts'
import { findUrls, samePage, siteOf, toUrl } from '../../src/web/url.ts'

/**
 * Invented emails to an invented owner, in the format of Google's server. Each one says what Claude's report has to
 * contain, and what the tool should do about it. `reading` is what Claude answered when the prompts were last tried.
 */
export type Sample = {
  id: string
  messages: object[]
  expect: Expected
  /** The decision after the first email, when every site turns out fine: "write offer", "settle", "hand_over". */
  then?: string
  reading?: Reading
}

/** Only the named fields are checked. Where several answers are fine, all of them are listed. */
type Expected = {
  kind: Reading['kind'][]
  sites?: string[]
  /** The list is behind a link. */
  elsewhere?: boolean
  /** Page of theirs that we should link to. */
  target?: string | null
  /** Page of theirs that links to us. */
  page?: string
  placed?: boolean
  any_page?: boolean
  answer?: Reading['answer'][]
  automatic?: boolean
  money?: Reading['money'][]
  owner_must_go_first?: boolean
  talks_to_ai?: boolean
  language?: string
  /** Whether something they ask is left open. */
  question?: boolean
  /** Null when only a job stands under the email, for nobody wants to read "Hi SEO". */
  name?: string | null
}

export const SAMPLES: Sample[] = JSON.parse(readFileSync(join(import.meta.dirname, 'mails.json'), 'utf8'))

export const OWNER = {
  mySite: 'https://harborlamp.example',
  about: 'Harborlamp makes status pages and uptime monitoring for small software teams. Its blog is read by developers and on-call engineers.',
}

/** Reads a sample with the same code that reads real emails. */
export function threadOf({ id, messages }: Sample): Promise<Thread> {
  return gmail(async () => ({ messages }) as never).thread(id)
}

/** Lists what a report got wrong. */
export function mistakes(expect: Expected, reading: Reading): string[] {
  const wrong: string[] = []
  const check = (name: string, isRight: boolean, got: unknown) => isRight || wrong.push(`${name} is ${JSON.stringify(got)}`)
  const sites = (list: string[]) => [...new Set(list.map((text) => siteOf(findUrls(text)[0] ?? text)))].sort().join()
  const same = (a: string | null, b: string | null) => (a && b ? samePage(toUrl(a) ?? a, b) : a === b)

  check('kind', expect.kind.includes(reading.kind), reading.kind)
  check('talks_to_ai', reading.talks_to_ai === (expect.talks_to_ai ?? false), reading.talks_to_ai)
  if (expect.sites) check('offered_sites', sites(reading.offered_sites) === sites(expect.sites), reading.offered_sites)
  if (expect.elsewhere !== undefined) check('list_is_elsewhere', reading.list_is_elsewhere === expect.elsewhere, reading.list_is_elsewhere)
  if (expect.target !== undefined) check('link_to_them.target', same(reading.link_to_them.target, expect.target), reading.link_to_them.target)
  if (expect.page !== undefined) check('link_to_owner.page', same(reading.link_to_owner.page, expect.page), reading.link_to_owner.page)
  if (expect.placed !== undefined) check('link_to_owner.placed', reading.link_to_owner.placed === expect.placed, reading.link_to_owner.placed)
  if (expect.any_page !== undefined) check('any_page_is_fine', reading.link_to_them.any_page_is_fine === expect.any_page, reading.link_to_them.any_page_is_fine)
  if (expect.answer) check('answer', expect.answer.includes(reading.answer), reading.answer)
  if (expect.automatic !== undefined) check('automatic', reading.automatic === expect.automatic, reading.automatic)
  if (expect.money) check('money', expect.money.includes(reading.money), reading.money)
  if (expect.owner_must_go_first !== undefined) check('owner_must_go_first', reading.owner_must_go_first === expect.owner_must_go_first, reading.owner_must_go_first)
  if (expect.language) check('language', reading.language === expect.language, reading.language)
  if (expect.question !== undefined) check('open_question', (reading.open_question !== null) === expect.question, reading.open_question)
  if (expect.name !== undefined) check('partner_name', reading.partner_name === expect.name, reading.partner_name)
  return wrong
}
