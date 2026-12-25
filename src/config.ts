import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse, YAMLParseError } from 'yaml'
import { z } from 'zod'
import { TOPICS } from './llm/tasks.ts'
import { siteOf } from './web/url.ts'

const webAddress = z.url({ protocol: /^https?$/, error: 'must be a full address such as https://acme.com' })
const envName = z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'must be the NAME of a variable in .env, not the secret itself')

/** `cms: manual` is short for `cms: { type: manual }`. */
const orJustItsName = <T extends z.ZodType>(setting: T) => z.preprocess((value) => (typeof value === 'string' ? { type: value } : value), setting)

const cms = orJustItsName(z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('manual') }),
  z.strictObject({ type: z.literal('wordpress'), username: z.string(), password_env: envName.default('WORDPRESS_APP_PASSWORD') }),
  z.strictObject({ type: z.literal('ghost'), admin_url: webAddress.optional(), key_env: envName.default('GHOST_ADMIN_KEY') }),
  z.strictObject({
    type: z.literal('github'),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'must look like owner/name'),
    path: z.string().includes('{slug}', 'must contain {slug}, for example content/blog/{slug}.md'),
    branch: z.string().optional(),
    pull_request: z.boolean().default(true),
    token_env: envName.default('GITHUB_TOKEN'),
  }),
]))

const linkTarget = z.union([
  webAddress.transform((url) => ({ url, about: null })),
  z.strictObject({ url: webAddress, about: z.string().min(10, 'should say in a few words what the page is about') }),
], 'must be a full address such as https://acme.com/blog/my-post, or "url" and "about"')

const mySite = z.strictObject({
  url: webAddress.refine((url) => siteOf(url) !== null, 'is not the address of a public website. Is there a typo in it?'),
  about: z.string().min(20, 'should say in a sentence or two what the site is and who reads it'),
  link_targets: z.array(linkTarget).default([]),
  cms: cms.default({ type: 'manual' }),
})
export type MySite = z.infer<typeof mySite>

const finder = orJustItsName(z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('gmail_search') }),
  z.strictObject({ type: z.literal('jev'), via: z.enum(['typesafe', 'openrouter']).default('typesafe'), key_env: envName.default('JEV_API_KEY') }),
]))
export type FinderSettings = z.infer<typeof finder>

const metrics = orJustItsName(z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z.strictObject({ type: z.literal('ahrefs_free'), key_env: envName.default('AHREFS_API_KEY') }),
  z.strictObject({ type: z.literal('ahrefs'), key_env: envName.default('AHREFS_API_KEY') }),
  z.strictObject({ type: z.literal('semrush'), key_env: envName.default('SEMRUSH_API_KEY'), country: z.string().length(2).default('US') }),
  z.strictObject({ type: z.literal('dataforseo'), login_env: envName.default('DATAFORSEO_LOGIN'), password_env: envName.default('DATAFORSEO_PASSWORD') }),
]))
export type MetricsSettings = z.infer<typeof metrics>

const channel = orJustItsName(z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('bluesky'), handle: z.string().min(3), password_env: envName.default('BLUESKY_APP_PASSWORD'), server: webAddress.default('https://bsky.social') }),
  z.strictObject({ type: z.literal('buffer'), channel: z.string().min(1), key_env: envName.default('BUFFER_API_KEY') }),
  z.strictObject({ type: z.literal('webhook'), url_env: envName.default('SOCIAL_WEBHOOK_URL') }),
]))
export type ChannelSettings = z.infer<typeof channel>

const Config = z.strictObject({
  me: z.strictObject({
    name: z.string().min(1),
    signature: z.string().optional(),
  }),
  my_sites: z.array(mySite).min(1),
  autopilot: z.strictObject({
    send_replies: z.boolean().default(false),
    edit_my_site: z.boolean().default(false),
    share_posts: z.boolean().default(false),
  }).prefault({}),
  finder: finder.default({ type: 'gmail_search' }),
  search: z.strictObject({
    newer_than_days: z.int().min(1).max(365).default(30),
    extra_words: z.array(z.string()).default([]),
  }).prefault({}),
  metrics: metrics.default({ type: 'none' }),
  standards: z.strictObject({
    // Every service has its own scale, so without a number here each one brings its own.
    min_authority: z.number().min(0).max(100).optional(),
    min_monthly_visits: z.number().min(0).default(300),
    min_age_months: z.number().min(0).default(12),
    never: z.array(z.enum(TOPICS)).default(['gambling', 'adult', 'loans', 'crypto', 'pharmacy', 'essay_writing', 'piracy']),
    blocked_sites: z.array(z.string()).default([]),
    trusted_sites: z.array(z.string()).default([]),
  }).prefault({}),
  swap: z.strictObject({
    who_goes_first: z.enum(['them', 'me']).default('them'),
    link_rel: z.enum(['', 'nofollow', 'sponsored']).default(''),
    follow_up_after_days: z.number().min(1).default(5),
    max_follow_ups: z.int().min(0).max(3).default(1),
    give_up_after_days: z.number().min(1).default(21),
  }).prefault({}),
  limits: z.strictObject({
    emails_per_day: z.int().min(0).default(10),
    new_swaps_per_month: z.int().min(0).default(4),
    swap_links_per_page: z.int().min(1).default(1),
    sites_checked_per_email: z.int().min(1).default(12),
    new_emails_per_run: z.int().min(1).default(40),
    pages_shared_per_day: z.int().min(0).default(1),
    questions_per_day: z.int().min(1).default(300),
  }).prefault({}),
  social: z.array(channel).default([]),
  model: z.string().default('claude-opus-5-6'),
})
export type Config = z.infer<typeof Config>

/** The message lists everything that is wrong, in words that match the file. */
export class BadConfig extends Error {}

export function parseConfig(text: string): Config {
  let raw: unknown
  try {
    // A heading whose lines are all commented out has no value, and then it counts as left out.
    raw = parse(text, (_key, value: unknown) => value ?? undefined)
  } catch (error) {
    throw new BadConfig(`haystack.yaml can't be read. ${error instanceof YAMLParseError ? whatIsOdd(error) : (error as Error).message}`)
  }
  const result = Config.safeParse(raw)
  if (!result.success) {
    const lines = result.error.issues.map(({ path, message }) => `  ${path.join('.') || 'file'}: ${inPlainWords(message)}`)
    throw new BadConfig(`haystack.yaml needs a fix:\n${lines.join('\n')}`)
  }
  for (const site of result.data.my_sites) {
    for (const target of site.link_targets) {
      if (!target.about && siteOf(target.url) !== siteOf(site.url)) {
        throw new BadConfig(`haystack.yaml needs a fix:\n  link_targets: ${target.url} is not on ${site.url}. If it's yours, such as a social post, add a line "about" that says what it is.`)
      }
    }
  }
  return result.data
}

/** The mistakes that happen when somebody who has never seen YAML takes a "#" away or types a sentence. */
function whatIsOdd({ code, message, linePos }: YAMLParseError): string {
  const line = linePos?.[0].line
  if (code === 'DUPLICATE_KEY') return `Line ${line} repeats a setting from further up. Keep one of the two.`
  if (/nested mappings/i.test(message)) return `If there is a colon in the text in line ${line}, put the whole text in quotes. If not, the line below it starts with too many spaces.`
  if (/flow/i.test(message)) return `A bracket is not closed in line ${line} or above it. Every { needs a }, and every [ needs a ].`
  if (/same column/i.test(message)) return `A line has a space too many or too few at its start. It can be line ${line} or one below it. If you removed a "#", remove the space after it as well.`
  return `Look at line ${line}: ${message}`
}

/** The checker speaks to programmers. */
function inPlainWords(message: string): string {
  if (message.endsWith('received undefined')) return 'is missing'
  if (message.startsWith('Invalid input: expected boolean')) return 'must be true or false'
  if (message === 'Invalid input: expected string, received number') return 'must be in quotes'
  if (message.startsWith('Invalid input: expected array')) return 'must be a list in brackets, such as [one, two]'
  const choices = /^Invalid (?:discriminator value|option|input)[.:] expected (?:one of )?('.+'|".+")$/i.exec(message)?.[1]
  if (choices) return `must be one of: ${choices.replace(/['"]/g, '').replaceAll(/ ?\| ?/g, ', ')}`
  return message
}

export function loadConfig(path: string): Config {
  if (!existsSync(path)) throw new BadConfig(`There is no ${path} in ${resolve('.')}. If you have set haystack up already, go to the folder with that file first. If not, run: haystack init`)
  const config = parseConfig(readFileSync(path, 'utf8'))
  const [{ url, about }] = config.my_sites as [MySite, ...MySite[]]
  const left = [config.me.name === EXAMPLE.name && 'me.name', url === EXAMPLE.url && 'my_sites.url', about.startsWith(EXAMPLE.about) && 'my_sites.about'].filter(Boolean)
  if (left.length) throw new BadConfig(`${path} still has the example in it. Fill in: ${left.join(', ')}`)
  return config
}

/** What stands in the example file where the owner's own words belong. */
export const EXAMPLE = { name: 'Your Name', url: 'https://example.com', about: 'Describe your site and its readers here' }

/** Reads a secret from the environment, and says what is missing instead of failing later. */
export function secret(name: string, neededFor: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new BadConfig(`${name} is not set. Add it to .env, it is needed for ${neededFor}.`)
  return value
}
