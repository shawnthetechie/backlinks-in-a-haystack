import { readHtml } from '../web/html.ts'
import { wordsOf } from '../web/posts.ts'
import { type Draft, type Mail, type Mailbox, OwnerIsWriting, type Preview, type Thread } from './index.ts'
import { ApprovalNeeded, type CallTool, Denied, Refused } from './mcp.ts'
import { aboveQuote, withoutQuote } from './quotes.ts'

/** The parts of the server's message object that are used here. */
type GmailMessage = {
  id: string
  sender?: string
  toRecipients?: string[]
  date?: string
  subject?: string
  snippet?: string
  labelIds?: string[]
  plaintextBody?: string
  htmlBody?: string
  addressDisplayNames?: { emailAddress: string; displayName: string }[]
  attachments?: { filename?: string }[]
}

const LABEL_ROOT = 'Haystack/'
const LONGEST_BODY = 200_000
const MOST_LINKS = 1000
/** Characters that take up no room. Email programs pad hidden preview lines with them. */
const NO_WIDTH = /[\u200B-\u200F\u2060\uFEFF\u00AD\u034F]/g

export function gmail(call: CallTool): Mailbox {
  let labels: Map<string, string> | null = null

  async function labelId(name: string): Promise<string> {
    if (!labels) {
      const known = await call<{ labels?: { labelId: string; name: string }[] }>('list_labels', {}, { reads: true })
      labels = new Map((known.labels ?? []).map((label) => [label.name, label.labelId]))
    }
    const id = labels.get(name) ?? (await call<{ labelId: string }>('create_label', { displayName: name })).labelId
    labels.set(name, id)
    return id
  }

  /** Google counts this as 10 of the 5,000 requests a day, so it's only done where asking for one draft isn't enough. */
  async function allDrafts(): Promise<(Draft & { threadId: string })[]> {
    const found: (Draft & { threadId: string })[] = []
    let pageToken = ''
    do {
      const page = await call<{ drafts?: { id: string; threadId: string; plaintextBody?: string }[]; nextPageToken?: string }>(
        'list_drafts', { view: 'DRAFT_VIEW_FULL', pageSize: 50, ...(pageToken && { pageToken }) }, { reads: true })
      found.push(...(page.drafts ?? []).map(({ id, threadId, plaintextBody = '' }) => ({ id, threadId, text: plaintextBody })))
      pageToken = page.nextPageToken ?? ''
    } while (pageToken)
    return found
  }

  async function draftText(id: string): Promise<string | null> {
    try {
      const { plaintextBody = '' } = await call<{ plaintextBody?: string }>('get_draft', { draftId: id }, { reads: true })
      return plaintextBody
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      // Google doesn't document how it says that a draft is gone, so the list has the last word.
      return (await allDrafts()).find((draft) => draft.id === id)?.text ?? null
    }
  }

  async function openThread(id: string): Promise<Thread> {
    try {
      const { messages = [], viewUrl = '' } = await call<{ messages?: GmailMessage[]; viewUrl?: string }>('get_thread', { threadId: id, messageFormat: 'FULL_CONTENT' }, { reads: true })
      const earlier: string[] = []
      return { id, url: viewUrl, mails: messages.filter(({ labelIds = [] }) => !labelIds.includes('TRASH') && !labelIds.includes('DRAFT')).map((message) => readMail(message, earlier)) }
    } catch (error) {
      if (error instanceof Refused && /not found/i.test(error.message)) return { id, url: '', mails: [] }
      throw error
    }
  }

  return {
    hasDraft: async (id) => await draftText(id) !== null,

    async search(query, limit) {
      const found: Preview[] = []
      let pageToken = ''
      do {
        const page = await call<{ threads?: { id: string; messages?: GmailMessage[] }[]; nextPageToken?: string }>('search_threads', {
          query, view: 'THREAD_VIEW_MINIMAL', pageSize: Math.min(50, limit - found.length), ...(pageToken && { pageToken }),
        }, { reads: true })
        found.push(...(page.threads ?? []).map(({ id, messages = [] }) => {
          const theirs = messages.findLast(({ labelIds = [] }) => !labelIds.includes('SENT')) ?? messages.at(-1)
          return { threadId: id, from: theirs?.sender ?? '', subject: subjectOf(theirs), snippet: theirs?.snippet ?? '' }
        }))
        pageToken = page.nextPageToken ?? ''
      } while (pageToken && found.length < limit)
      return found
    },

    thread: openThread,

    async replyTo({ id, from }) {
      try {
        const { raw = '' } = await call<{ raw?: string }>('get_message', { messageId: id, messageFormat: 'RAW' }, { reads: true })
        return replyAddress(raw) ?? from.email
      } catch (error) {
        // Google shows the raw email only if it has no attachments or pictures.
        if (error instanceof Refused) return from.email
        throw error
      }
    },

    async reply(thread, to, text, { notice, oldDraft }) {
      const last = thread.mails.at(-1)!
      const waiting = (await allDrafts()).filter(({ threadId }) => threadId === thread.id)
      // The last try made this draft after all, but Google's answer got lost.
      if (!oldDraft && waiting.length === 1 && isSame(waiting[0]!.text, text)) return { sent: false, draftId: waiting[0]!.id, text, heldBack: null }
      if (!waiting.every((draft) => draft.id === oldDraft?.id && isSame(draft.text, oldDraft.text))) throw new OwnerIsWriting('You have a draft of your own in this thread')
      if (oldDraft && waiting.length) {
        await call('update_draft', { draftId: oldDraft.id, to: [to], body: text })
        return { sent: false, draftId: oldDraft.id, text, heldBack: null }
      }
      const subject = /^\s*re\s*:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`
      const mail = (body: string) => ({ replyToMessageId: last.id, to: [to], subject, body })
      let heldBack: string | null = null
      if (notice) {
        const withNotice = `${notice}\n\n${text}`
        try {
          return { sent: true, mailId: (await call<{ id: string }>('send_message', mail(withNotice))).id }
        } catch (error) {
          if (error instanceof ApprovalNeeded) {
            heldBack = error.message
            text = withNotice
          } else if (!(error instanceof Denied)) throw error
        }
      }
      const { id } = await call<{ id: string }>('create_draft', mail(text))
      return { sent: false, draftId: id, text, heldBack }
    },

    // One tool sends everything, so that the owner's "always allow" to Google covers it all.
    async sendDraft({ id, text }) {
      const now = await draftText(id)
      return now !== null && isSame(now, text) ? (await call<{ id: string }>('send_message', { draftId: id })).id : null
    },

    async label(threadId, name) {
      const id = await labelId(LABEL_ROOT + name)
      const others = [...labels!].filter(([label, other]) => label.startsWith(LABEL_ROOT) && other !== id).map(([, other]) => other)
      try {
        await call('label_thread', { threadId, labelIds: [id] })
        if (others.length) await call('unlabel_thread', { threadId, labelIds: others })
      } catch (error) {
        // A thread that the owner has deleted needs no label.
        if (!(error instanceof Refused) || (await openThread(threadId)).mails.length) throw error
      }
    },
  }
}

/** In one line, for it's printed as the tool's own words are. A subject can hide a line break in a coded part. */
const subjectOf = (message?: GmailMessage) => (message?.subject ?? '').replace(/\p{Cc}+/gu, ' ')

/** Whether a draft is still what the tool wrote. Gmail wraps lines as it likes, so only the letters count. */
function isSame(draft: string, written: string): boolean {
  const squeezed = (text: string) => text.replace(/\s+/g, '')
  return [draft, aboveQuote(draft)].some((text) => squeezed(text) === squeezed(written))
}

/** Whether an email says more in its formatted version, which is the one that people see, than in the plain one that comes with it. */
function saysMore(shown: string, plain: string): boolean {
  const known = new Set(wordsOf(plain))
  return !plain.trim() || new Set(wordsOf(shown).filter((word) => !known.has(word))).size >= 4
}

/** `earlier` collects the texts of the emails in a thread, for the next ones to be compared with. */
function readMail(message: GmailMessage, earlier: string[]): Mail {
  const email = (/[^\s<>"]+@[^\s<>"]+/.exec(message.sender ?? '')?.[0] ?? '').toLowerCase()
  const page = message.htmlBody ? readHtml(message.htmlBody, 'https://mail.invalid/') : null
  const [plain, shown] = [message.plaintextBody ?? '', page?.text ?? ''].map((text) => text.slice(0, LONGEST_BODY).replace(NO_WIDTH, '')) as [string, string]
  const text = withoutQuote(saysMore(shown, plain) ? shown : plain, earlier)
  earlier.push(plain, shown)
  return {
    id: message.id,
    from: { name: message.addressDisplayNames?.find(({ emailAddress }) => emailAddress.toLowerCase() === email)?.displayName ?? '', email },
    to: (message.toRecipients ?? []).map((address) => address.toLowerCase()),
    date: message.date ?? new Date(0).toISOString(),
    subject: subjectOf(message),
    text,
    hidden: (page?.hidden ?? '').replace(NO_WIDTH, '').replace(/\s+/g, ' ').trim(),
    links: (page?.links ?? []).slice(0, MOST_LINKS).filter(({ href }) => !text.includes(href.replace(/\/$/, ''))).map(({ text, href }) => ({ text, href })),
    attachments: (message.attachments ?? []).flatMap(({ filename }) => filename ?? []),
    mine: !!message.labelIds?.some((label) => label === 'SENT' || label === 'SCHEDULED'),
  }
}

/** Reads the Reply-To line out of a raw email, where long lines are folded. */
function replyAddress(raw: string): string | null {
  // The normal Gmail API packs this text into base64. Google doesn't say whether this server does, too.
  const text = /^[\w+/=-]+$/.test(raw.slice(0, 200)) ? Buffer.from(raw, 'base64url').toString('latin1') : raw
  const [head = ''] = text.split(/\r?\n\r?\n/, 1)
  const line = /^reply-to:(.*)$/im.exec(head.replace(/\r?\n[ \t]+/g, ' '))?.[1] ?? ''
  const address = /<([^\s<>]+@[^\s<>]+)>/.exec(line)?.[1] ?? /[^\s<>"(),;:]+@[^\s<>"(),;:]+/.exec(line)?.[0]
  return address?.toLowerCase() ?? null
}
