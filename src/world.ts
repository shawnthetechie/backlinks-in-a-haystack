import { CannotEdit, type Cms } from './cms/index.ts'
import { type Config, parseConfig } from './config.ts'
import { type Db, openDb } from './db.ts'
import type { Ask, Task } from './llm/client.ts'
import type { Judgement, Match, Placement, Reading } from './llm/tasks.ts'
import { type Mail, type Mailbox, OwnerIsWriting, type Thread } from './mail/index.ts'
import { ApprovalNeeded } from './mail/mcp.ts'
import type { Tools } from './tools.ts'
import type { Metrics } from './vet/metrics.ts'
import type { FetchPage, Page } from './web/fetch.ts'
import type { Post } from './web/posts.ts'

/**
 * An invented Gmail, web and blog for the demo and the tests. Claude's answers are written down in advance.
 * Everything else, from the vetting rules to the letters and the edits, is the real code.
 */

export type World = {
  tools: Tools
  db: Db
  /** Lines the tool has printed. */
  lines: string[]
  /** Every email and draft the tool has written, newest last. */
  written: { threadId: string; to: string; text: string; sent: boolean }[]
  web: Map<string, string | Partial<Page>>
  /** What Claude would say, by task. A test can replace any of them. */
  claude: Script
  /** Posts on the owner's site that the tool can edit, by address. */
  posts: Map<string, string>
  /** Puts a post on the owner's site, for its editor and for its readers. */
  publish: (address: string, raw: string, title?: string) => void
  labels: Map<string, string>
  threads: Map<string, Mail[]>
  drafts: Map<string, { threadId: string; text: string }>
  passDays: (days: number) => void
  /** Whether the owner has told Google that this tool may send emails. */
  google: { allows: boolean }
  /** The partner writes. `says` is what Claude would report about the thread after this email. */
  theyWrite: (threadId: string, from: string, subject: string, text: string, says: ReadingChanges, replyTo?: string) => void
  /** The owner answers in Gmail, or sends the draft that waits there. */
  ownerWrites: (threadId: string, text: string) => void
  ownerSendsDraft: (threadId: string) => void
}

type Script = {
  judge: Record<string, Partial<Judgement>>
  match: (articles: Post[], targets: Post[], wish: string | null) => Match['match']
  place: (paragraphs: { id: number; text: string; canAdd: boolean }[], target: Post) => Placement['place']
  post: string | null
  translate: (text: string, language: string) => string
}

export type ReadingChanges = Partial<Omit<Reading, 'link_to_owner' | 'link_to_them'>> & {
  link_to_owner?: Partial<Reading['link_to_owner']>
  link_to_them?: Partial<Reading['link_to_them']>
}

const LOREM = 'This part of the article explains the matter in more detail, with an example from a small team and what they learned from it over time. '

/** A page that looks like a real article to the reader code. */
export function article(title: string, paragraphs: string[] = [], head = ''): string {
  return `<html lang="en"><head><title>${title}</title><meta name="description" content="${title}, explained for small teams.">${head}</head><body><nav><a href="/">Home</a></nav><article><h1>${title}</h1>\n${paragraphs.map((text) => `<p>${text}</p>`).join('\n')}\n<p>${LOREM.repeat(6)}</p></article></body></html>`
}

/** A small website: a front page, a sitemap and some articles. */
export function addSite(web: World['web'], site: string, front: string, articles: Record<string, string>): void {
  web.set(`https://${site}/`, article(front))
  web.set(`https://${site}/sitemap.xml`, `<urlset>${Object.keys(articles).map((path) => `<url><loc>https://${site}${path}</loc></url>`).join('')}</urlset>`)
  for (const [path, html] of Object.entries(articles)) web.set(`https://${site}${path}`, html)
}

export async function createWorld(configText: string, { metrics = null, start = '2026-12-01T09:00:00Z' }: { metrics?: Metrics | null; start?: string } = {}): Promise<World> {
  let clock = new Date(start)
  const now = () => new Date(clock)
  const config: Config = parseConfig(configText)
  const db = await openDb(':memory:', now)
  const lines: string[] = []
  const written: World['written'] = []
  const web: World['web'] = new Map()
  const posts: World['posts'] = new Map()
  const titles = new Map<string, string>()
  const labels: World['labels'] = new Map()
  const threads: World['threads'] = new Map()
  const drafts: World['drafts'] = new Map()
  const google = { allows: true }
  const readings = new Map<string, Reading>()
  const replyTos = new Map<string, string>()
  let counter = 0

  const claude: Script = {
    judge: {},
    match: () => ({ from: 1, to: 1, anchor: 'a helpful guide' }),
    place: (paragraphs) => ({ kind: 'add_sentence', paragraph: paragraphs.find(({ canAdd }) => canAdd)!.id, before: ' There is also ', anchor: 'a template for this', after: ' that saves some time.' }),
    post: 'A clear guide for small teams that want to get better at this.',
    translate: (text, language) => `(${language}) ${text}`,
  }

  function addMail(threadId: string, from: string, subject: string, text: string, mine: boolean): string {
    const [, name = '', email = from] = /^(.*?)\s*<(.+)>$/.exec(from) ?? []
    const id = `mail-${++counter}`
    const mail: Mail = { id, from: { name, email }, to: [], date: now().toISOString(), subject, text, hidden: '', links: [], attachments: [], mine }
    threads.set(threadId, [...(threads.get(threadId) ?? []), mail])
    return id
  }
  const addOwn = (threadId: string, text: string) => addMail(threadId, `${config.me.name} <me@owner.example>`, `Re: ${threads.get(threadId)![0]!.subject}`, text, true)

  const mailbox: Mailbox = {
    async search(query) {
      const since = new Date(clock.getTime() - Number(/newer_than:(\d+)d/.exec(query)![1]) * 86_400_000).toISOString()
      return [...threads].filter(([, mails]) => mails.some(({ mine, date }) => !mine && date >= since)).reverse()
        .map(([threadId, mails]) => ({ threadId, from: mails[0]!.from.email, subject: mails[0]!.subject, snippet: mails.at(-1)!.text.slice(0, 100) }))
    },
    async thread(id) {
      return { id, url: `https://mail.example/${id}`, mails: [...threads.get(id) ?? []] } satisfies Thread
    },
    async replyTo({ id, from }) {
      return replyTos.get(id) ?? from.email
    },
    async hasDraft(id) {
      return drafts.has(id)
    },
    async reply(thread, to, text, { notice, oldDraft }) {
      const waiting = [...drafts].filter(([, draft]) => draft.threadId === thread.id).map(([id, { text }]) => ({ id, text }))
      if (!waiting.every((draft) => draft.id === oldDraft?.id && draft.text === oldDraft.text)) throw new OwnerIsWriting()
      const isAutomatic = notice !== null && !waiting.length
      if (isAutomatic) text = `${notice}\n\n${text}`
      const sent = isAutomatic && google.allows
      written.push({ threadId: thread.id, to, text, sent })
      if (sent) return { sent, mailId: addOwn(thread.id, text) }
      const draftId = waiting[0]?.id ?? `draft-${++counter}`
      drafts.set(draftId, { threadId: thread.id, text })
      return { sent, draftId, text, heldBack: isAutomatic ? 'Google wants your OK' : null }
    },
    async sendDraft({ id, text }) {
      const draft = drafts.get(id)
      if (draft?.text !== text) return null
      if (!google.allows) throw new ApprovalNeeded('Google wants your OK')
      drafts.delete(id)
      written.push({ threadId: draft.threadId, to: '', text, sent: true })
      return addOwn(draft.threadId, text)
    },
    async label(threadId, name) {
      labels.set(threadId, name)
    },
  }

  const fetchPage: FetchPage = async (address) => {
    const page = web.get(address) ?? web.get(address.replace(/\?haystack=\w+$/, ''))
    if (page === undefined) return { url: address, status: 404, headers: {}, body: '', truncated: false }
    return { url: address, status: 200, headers: {}, body: '', truncated: false, ...(typeof page === 'string' ? { body: page } : page) }
  }

  const publish: World['publish'] = (address, raw, title = titles.get(address) ?? 'Post') => {
    titles.set(address, title)
    posts.set(address, raw)
    web.set(address, article(title, [raw]))
  }

  const cms: Cms = {
    async load(pageUrl) {
      const raw = posts.get(pageUrl)
      if (raw === undefined) throw new CannotEdit(`There is no post at ${pageUrl}`)
      return { id: pageUrl, format: 'html', raw, version: '1' }
    },
    async save({ id }, raw) {
      publish(id, raw)
      return null
    },
  }

  const answers: Record<string, (input: never) => unknown> = {
    read_thread: ({ mails }: { mails: Mail[] }) => readings.get(mails.at(-1)!.id),
    judge_site: ({ sample }: { sample: { site: string; title: string } }) => ({
      what_it_is: `${sample.title}.`, topic: 'software', run_by: 'real_business_or_person', open_to_anyone: false, evidence: 'It names its team.', readers: 'overlapping', talks_to_ai: false, ...claude.judge[sample.site],
    }),
    match_pages: ({ articles, targets, wish }: { articles: Post[]; targets: Post[]; wish?: string | null }) => {
      if (!articles.length || !targets.length) throw new Error('There is nothing to choose from, so this question is a waste of money')
      return { match: claude.match(articles, targets, wish ?? null), talks_to_ai: false }
    },
    place_link: ({ paragraphs, target }: { paragraphs: Parameters<Script['place']>[0]; target: Post }) => {
      if (!paragraphs.length) throw new Error('There is no text to choose from, so this question is a waste of money')
      return { place: claude.place(paragraphs, target) }
    },
    translate_letter: ({ text, language }: { text: string; language: string }) => ({ body: claude.translate(text, language) }),
    write_post: () => ({ text: claude.post }),
  }
  // Checked against the real answer formats, so that the script can't drift away from them.
  const ask: Ask = async <Input, Output>(task: Task<Input, Output>, input: Input) => task.schema.parse(answers[task.name]!(input as never))

  return {
    db, lines, written, web, claude, posts, publish, labels, threads, drafts, google,
    tools: {
      config, db, ask, fetchPage, mailbox, metrics, now,
      lookups: { harmful: async () => new Set(), registeredOn: async () => new Date('2018-01-01'), isUnknown: async () => true },
      screen: null,
      channels: [],
      cmsFor: ({ cms: { type } }) => (type === 'manual' ? null : cms),
      articles: new Map(),
      pause: async () => {},
      isAttended: false,
      log: (line) => lines.push(line),
    },
    passDays: (days) => {
      clock = new Date(clock.getTime() + days * 86_400_000)
    },
    theyWrite: (threadId, from, subject, text, says, replyTo) => {
      const id = addMail(threadId, from, subject, text, false)
      if (replyTo) replyTos.set(id, replyTo)
      readings.set(id, {
        kind: 'link_exchange', summary: 'They want to swap links.', talks_to_ai: false, automatic: false, partner_name: null, language: 'en', money: 'none',
        offered_sites: [], list_is_elsewhere: false, answer: 'none', owner_must_go_first: false, open_question: null, ...says,
        link_to_owner: { page: null, target: null, placed: false, ...says.link_to_owner },
        link_to_them: { page: null, target: null, anchor: null, any_page_is_fine: false, ...says.link_to_them },
      })
    },
    ownerWrites: (threadId, text) => void addOwn(threadId, text),
    ownerSendsDraft: (threadId) => {
      const [id, draft] = [...drafts].find(([, { threadId: thread }]) => thread === threadId)!
      drafts.delete(id)
      addOwn(threadId, draft.text)
    },
  }
}
