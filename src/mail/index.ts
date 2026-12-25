type Address = { name: string; email: string }

export type Mail = {
  id: string
  from: Address
  to: string[]
  date: string
  subject: string
  /** The new text of this email, without the older emails quoted below it. */
  text: string
  /** Text that the email contains but doesn't show to its reader. Often just a preview line for the inbox. */
  hidden: string
  /** Addresses hidden behind words, such as "see our list". */
  links: { text: string; href: string }[]
  /** Names only. Google doesn't let AI tools open attachments. */
  attachments: string[]
  mine: boolean
}

/** `url` opens the thread in Gmail. Drafts are not part of `mails`. */
export type Thread = { id: string; url: string; mails: Mail[] }

export type Draft = { id: string; text: string }

/** What a search shows without opening the thread. */
export type Preview = { threadId: string; from: string; subject: string; snippet: string }

/** The owner has started an answer of their own in this thread, so the tool keeps out of it. */
export class OwnerIsWriting extends Error {}

/** `text` is what stands in the draft. `heldBack` says what it takes to send it, if it should have gone out by itself. */
type Delivery = { sent: true; mailId: string } | { sent: false; draftId: string; text: string; heldBack: string | null }

export interface Mailbox {
  /** Threads that match a Gmail search, newest first. */
  search(query: string, limit: number): Promise<Preview[]>
  /** Without any emails when the thread no longer exists. */
  thread(id: string): Promise<Thread>
  /** Where an answer to this email goes. Contact forms and outreach tools send from another address than they read. */
  replyTo(mail: Mail): Promise<string>
  /** Whether a draft still waits. The owner may have sent or deleted it. */
  hasDraft(id: string): Promise<boolean>
  /**
   * Answers the last email of a thread. The answer is sent if there is a `notice`, which stands on top of it and says that
   * an AI wrote it. Without one, the answer waits in the owner's drafts. `oldDraft` is an earlier answer of this tool that
   * may still wait there. The new one takes its place, unless the owner has changed it.
   */
  reply(thread: Thread, to: string, text: string, options: { notice: string | null; oldDraft: Draft | null }): Promise<Delivery>
  /** Sends a draft as it is and returns the id of the email. Null when the owner has changed the draft. */
  sendDraft(draft: Draft): Promise<string | null>
  /** Puts one of the tool's labels on a thread and takes its other ones off. */
  label(threadId: string, name: string): Promise<void>
}
