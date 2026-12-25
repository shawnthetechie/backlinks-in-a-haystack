import type { DatabaseSync } from 'node:sqlite'
import type { StillToDo } from './cms/index.ts'
import type { Change, PostFormat } from './cms/insert.ts'
import type { Letter } from './deal/letters.ts'
import type { SiteReport } from './vet/index.ts'

export type DealStatus =
  | 'new'                     // found, nothing done yet
  | 'asked_for_sites'         // waiting for their list
  | 'offered'                 // we named a page, waiting for their answer
  | 'waiting_for_their_link'  // agreed, their link is next
  | 'ready_to_place'          // the owner's link is next, and the owner has to do something for it
  | 'waiting_for_my_link'     // the owner's link is saved and shows up soon
  | 'live'                    // both links are up
  | 'broken'                  // their link disappeared
  | 'on_hold'                 // good, but this month's swaps are used up
  | 'needs_you'               // something only a person can decide
  | 'you_answered'            // the owner wrote to them, waiting for their answer
  | 'junk'                    // nothing in the mail is worth it
  | 'not_an_exchange'
  | 'closed'                  // ended without a swap. A new mail opens it again.
  | 'skipped'                 // the owner said no, for good

const FINISHED: DealStatus[] = ['junk', 'not_an_exchange', 'closed', 'skipped']

/** The draft of a finished deal may still lie in Gmail, and so may one that the owner answered without. Nobody waits for those. */
export const hasWaitingDraft = ({ status, draftId }: Deal): boolean => draftId !== null && status !== 'you_answered' && !FINISHED.includes(status)

/** One email thread about one swap: a page of theirs links to us, a page of ours links to them. */
export type Deal = {
  id: number
  threadId: string
  /** Opens the thread in Gmail. */
  threadUrl: string
  /** Where answers go. */
  partnerEmail: string
  /** Their first name, as they sign their emails. */
  partnerName: string | null
  subject: string
  language: string
  /** Address of the site of mine that they wrote about. */
  mySite: string
  status: DealStatus
  /** One sentence on why the deal is where it is. */
  note: string
  /** What the owner has not decided yet. Until then, the tool neither writes nor edits by itself. */
  doubt: string | null
  theirSite: string | null
  theirPage: string | null
  myTarget: string | null
  myAnchor: string | null
  myPage: string | null
  theirTarget: string | null
  theirAnchor: string | null
  /** When the tool first saw their link. Null as long as it never did. */
  theirLinkSeen: string | null
  /** The newest email in the thread when the tool last dealt with it. */
  lastMailId: string | null
  /** The tool's last answer that went into the owner's Gmail drafts, as the tool wrote it. Null once it was sent. */
  draftId: string | null
  draftText: string | null
  followUps: number
  /** Looks in a row at which their page opened, but without their link. */
  misses: number
  /** Looks in a row at which their page did not open. */
  outages: number
  /** Failed attempts in a row. */
  failures: number
  /** When to look at the deal again if nobody writes. After a failure, when to try again. */
  checkAfter: string
  /** The tool's label that is on the thread in Gmail. */
  label: string | null
  createdAt: string
}

export type DealChanges = Partial<Omit<Deal, 'id' | 'threadId' | 'createdAt'>>

export type NewDeal = Omit<Deal, 'id'>

/** A deal as it starts out. `haystack scan` works with one that is never saved. */
export function newDeal(thread: Pick<Deal, 'threadId' | 'threadUrl' | 'partnerEmail' | 'subject' | 'mySite'>, now: Date): NewDeal {
  const at = now.toISOString()
  return {
    ...thread,
    partnerName: null, language: 'en', status: 'new', note: '', doubt: null,
    theirSite: null, theirPage: null, myTarget: null, myAnchor: null, myPage: null, theirTarget: null, theirAnchor: null,
    theirLinkSeen: null, lastMailId: null, draftId: null, draftText: null, followUps: 0, misses: 0, outages: 0, failures: 0, checkAfter: at, label: null, createdAt: at,
  }
}

export type SiteEdit = {
  id: number
  dealId: number
  pageUrl: string
  postId: string
  format: PostFormat
  change: Change
  href: string
  /** `saving` stays only when the tool was interrupted, and then nobody knows whether the change got through. */
  state: 'saving' | 'saved'
  /** What has to happen before the change is public. Null when saving was enough. */
  stillToDo: StillToDo | null
  undoneAt: string | null
  createdAt: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- the owner types these numbers, so a deleted one never comes back
  threadId TEXT NOT NULL UNIQUE,
  threadUrl TEXT NOT NULL,
  partnerEmail TEXT NOT NULL,
  partnerName TEXT,
  subject TEXT NOT NULL,
  language TEXT NOT NULL,
  mySite TEXT NOT NULL,
  status TEXT NOT NULL,
  note TEXT NOT NULL,
  doubt TEXT,
  theirSite TEXT, theirPage TEXT, myTarget TEXT, myAnchor TEXT,
  myPage TEXT, theirTarget TEXT, theirAnchor TEXT,
  theirLinkSeen TEXT,
  lastMailId TEXT,
  draftId TEXT, draftText TEXT,
  followUps INTEGER NOT NULL,
  misses INTEGER NOT NULL,
  outages INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  checkAfter TEXT NOT NULL,
  label TEXT,
  createdAt TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS passed (threadId TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  dealId INTEGER NOT NULL REFERENCES deals(id),
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  mailId TEXT -- of a letter that went out
) STRICT;
CREATE TABLE IF NOT EXISTS memory (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS sites (
  site TEXT NOT NULL,
  mySite TEXT NOT NULL,
  rules TEXT NOT NULL, -- the settings that led to this verdict
  report TEXT NOT NULL,
  checkedAt TEXT NOT NULL,
  PRIMARY KEY (site, mySite)
) STRICT;
CREATE TABLE IF NOT EXISTS edits (
  id INTEGER PRIMARY KEY,
  dealId INTEGER NOT NULL REFERENCES deals(id),
  pageUrl TEXT NOT NULL,
  postId TEXT NOT NULL,
  format TEXT NOT NULL,
  change TEXT NOT NULL,
  href TEXT NOT NULL,
  state TEXT NOT NULL,
  stillToDo TEXT,
  undoneAt TEXT,
  createdAt TEXT NOT NULL
) STRICT;
`

type Row = Record<string, string | number | null>

export class Db {
  readonly #sql: DatabaseSync
  readonly #now: () => Date

  constructor(sql: DatabaseSync, now: () => Date) {
    this.#sql = sql
    this.#now = now
    sql.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    sql.exec(SCHEMA)
  }

  #timestamp(): string {
    return this.#now().toISOString()
  }

  addDeal(deal: NewDeal): Deal {
    const columns = Object.keys(deal)
    const { lastInsertRowid } = this.#sql.prepare(`INSERT INTO deals (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
      .run(...Object.values(deal))
    return this.deal(Number(lastInsertRowid))!
  }

  deal(id: number): Deal | undefined {
    return this.#sql.prepare('SELECT * FROM deals WHERE id = ?').get(id) as Deal | undefined
  }

  dealForThread(threadId: string): Deal | undefined {
    return this.#sql.prepare('SELECT * FROM deals WHERE threadId = ?').get(threadId) as Deal | undefined
  }

  deals(...statuses: DealStatus[]): Deal[] {
    const filter = statuses.length ? `WHERE status IN (${statuses.map(() => '?').join(', ')})` : ''
    return this.#sql.prepare(`SELECT * FROM deals ${filter} ORDER BY id`).all(...statuses) as unknown as Deal[]
  }

  /**
   * Deals to look at by now. A waiting draft may have been sent at any time. Closed ones are looked at as well, because
   * Gmail's search only finds a late answer if it happens to have one of the usual words in it.
   */
  dueDeals(): Deal[] {
    return this.deals().filter((deal) => hasWaitingDraft(deal) || ((deal.status === 'closed' || !FINISHED.includes(deal.status)) && deal.checkAfter <= this.#timestamp()))
  }

  /** Whether the owner's link of a deal is up, or at least saved. The owner may have added it without the tool. */
  hasMyLink(dealId: number): boolean {
    return this.edits(dealId).length > 0 || this.lastOf(dealId, 'placed', 'undone')?.kind === 'placed'
  }

  /** Deals that are going on, and finished ones whose link still stands on the owner's site. */
  standing(): Deal[] {
    return this.deals().filter(({ id, status }) => !FINISHED.includes(status) || this.hasMyLink(id))
  }

  /** Deletes old site reports, and finished deals in which nothing has happened for long. Google wants no lasting copies of what was in the emails. */
  forget({ dealsBefore, reportsBefore }: { dealsBefore: Date; reportsBefore: Date }): void {
    this.#sql.prepare('DELETE FROM sites WHERE checkedAt < ?').run(reportsBefore.toISOString())
    for (const { id, status, threadId, createdAt } of this.deals(...FINISHED)) {
      const lastEvent = this.events(id).at(-1)?.at ?? createdAt
      if (lastEvent >= dealsBefore.toISOString() || this.hasMyLink(id)) continue
      // The numbers of threads that must stay alone are kept.
      if (status === 'skipped' || status === 'not_an_exchange') this.pass(threadId)
      for (const table of ['events', 'edits']) this.#sql.prepare(`DELETE FROM ${table} WHERE dealId = ?`).run(id)
      this.#sql.prepare('DELETE FROM deals WHERE id = ?').run(id)
    }
  }

  /** Remembers a thread that isn't about links, by its number only. */
  pass(threadId: string): void {
    this.#sql.prepare('INSERT OR IGNORE INTO passed (threadId) VALUES (?)').run(threadId)
  }

  wasPassed(threadId: string): boolean {
    return this.#sql.prepare('SELECT 1 FROM passed WHERE threadId = ?').get(threadId) !== undefined
  }

  /** Saves everything that `work` does, or nothing of it. */
  atOnce<T>(work: () => T): T {
    this.#sql.exec('BEGIN')
    try {
      const result = work()
      this.#sql.exec('COMMIT')
      return result
    } catch (error) {
      this.#sql.exec('ROLLBACK')
      throw error
    }
  }

  updateDeal(id: number, changes: DealChanges): Deal {
    const entries = Object.entries(changes).filter(([, value]) => value !== undefined)
    if (!entries.length) return this.deal(id)!
    this.#sql.prepare(`UPDATE deals SET ${entries.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`).run(...entries.map(([, value]) => value), id)
    return this.deal(id)!
  }

  /** Keeps a history of everything the tool did and why. `haystack deals <id>` prints it. */
  addEvent(dealId: number, kind: string, detail: string, mailId: string | null = null): void {
    this.#sql.prepare('INSERT INTO events (dealId, at, kind, detail, mailId) VALUES (?, ?, ?, ?, ?)').run(dealId, this.#timestamp(), kind, detail, mailId)
  }

  events(dealId: number): { at: string; kind: string; detail: string; mailId: string | null }[] {
    return this.#sql.prepare('SELECT at, kind, detail, mailId FROM events WHERE dealId = ? ORDER BY id').all(dealId) as never
  }

  /** Over all deals. */
  countEvents(kind: string, since: Date, detail: string | null = null): number {
    const row = this.#sql.prepare('SELECT count(*) AS count FROM events WHERE kind = ? AND at >= ? AND detail = ifnull(?, detail)').get(kind, since.toISOString(), detail) as Row
    return Number(row.count)
  }

  /** For limits that count by the day. With 20 hours, a run at the same time every day finds a new allowance each time. */
  countToday(kind: string, detail: string | null = null): number {
    return this.countEvents(kind, new Date(this.#now().getTime() - 20 * 3_600_000), detail)
  }

  /** The newest event of these kinds. */
  lastOf(dealId: number, ...kinds: string[]): { at: string; kind: string; detail: string } | undefined {
    return this.events(dealId).findLast(({ kind }) => kinds.includes(kind))
  }

  happened(dealId: number, kind: string, detail?: string): number {
    return this.events(dealId).filter((event) => event.kind === kind && (detail === undefined || event.detail === detail)).length
  }

  /** Writes down that a letter went out, and that the swap is agreed if the letter says so. */
  addLetter(dealId: number, letter: Letter, mailId: string): void {
    this.addEvent(dealId, 'sent', letter, mailId)
    if (letter === 'agree') this.addAgreement(dealId)
  }

  /** Counted for the limit of swaps in a month. */
  addAgreement(dealId: number): void {
    if (!this.happened(dealId, 'agreed')) this.addEvent(dealId, 'agreed', '')
  }

  /** Whether a certain letter went out in this deal. A draft that still waits doesn't count. */
  wrote(dealId: number, letter: Letter): boolean {
    return this.happened(dealId, 'sent', letter) > 0
  }

  recall(name: string): string | undefined {
    return (this.#sql.prepare('SELECT value FROM memory WHERE name = ?').get(name) as { value: string } | undefined)?.value
  }

  remember(name: string, value: string): void {
    this.#sql.prepare('INSERT OR REPLACE INTO memory (name, value) VALUES (?, ?)').run(name, value)
  }

  saveReport(mySite: string, rules: string, report: SiteReport): void {
    this.#sql.prepare('INSERT OR REPLACE INTO sites (site, mySite, rules, report, checkedAt) VALUES (?, ?, ?, ?, ?)')
      .run(report.site, mySite, rules, JSON.stringify(report), this.#timestamp())
  }

  /** A report counts only as long as the settings are the ones it was made with. */
  report(mySite: string, site: string, rules: string, notBefore: Date): SiteReport | undefined {
    const row = this.#sql.prepare('SELECT report FROM sites WHERE site = ? AND mySite = ? AND rules = ? AND checkedAt >= ?')
      .get(site, mySite, rules, notBefore.toISOString()) as Row | undefined
    return row && JSON.parse(String(row.report))
  }

  /** Written down before the change is saved, so that a link can't go up without a trace. */
  addEdit(edit: Omit<SiteEdit, 'id' | 'state' | 'stillToDo' | 'undoneAt' | 'createdAt'>): number {
    const { lastInsertRowid } = this.#sql.prepare("INSERT INTO edits (dealId, pageUrl, postId, format, change, href, state, createdAt) VALUES (?, ?, ?, ?, ?, ?, 'saving', ?)")
      .run(edit.dealId, edit.pageUrl, edit.postId, edit.format, JSON.stringify(edit.change), edit.href, this.#timestamp())
    return Number(lastInsertRowid)
  }

  markSaved(editId: number, stillToDo: StillToDo | null): void {
    this.#sql.prepare("UPDATE edits SET state = 'saved', stillToDo = ? WHERE id = ?").run(stillToDo && JSON.stringify(stillToDo), editId)
  }

  /** For a change that never got into the post. */
  dropEdit(editId: number): void {
    this.#sql.prepare('DELETE FROM edits WHERE id = ?').run(editId)
  }

  /** Links placed by this tool that are still up, newest first. */
  edits(dealId?: number): SiteEdit[] {
    const rows = (dealId === undefined
      ? this.#sql.prepare('SELECT * FROM edits WHERE undoneAt IS NULL ORDER BY id DESC').all()
      : this.#sql.prepare('SELECT * FROM edits WHERE undoneAt IS NULL AND dealId = ? ORDER BY id DESC').all(dealId)) as Row[]
    return rows.map((row) => ({ ...row, change: JSON.parse(String(row.change)), stillToDo: JSON.parse(String(row.stillToDo)) })) as unknown as SiteEdit[]
  }

  markUndone(editId: number): void {
    this.#sql.prepare('UPDATE edits SET undoneAt = ? WHERE id = ?').run(this.#timestamp(), editId)
  }

  close(): void {
    this.#sql.close()
  }
}

export async function openDb(path: string, now: () => Date = () => new Date()): Promise<Db> {
  // Loaded late so that the "SQLite is experimental" notice of Node 22 can be silenced first, in cli.ts.
  const { DatabaseSync } = await import('node:sqlite')
  // Commands that only look don't take the lock, so they may have to wait a moment for one that writes.
  return new Db(new DatabaseSync(path, { timeout: 5000 }), now)
}

/** Keeps others out until `release` is called or this process ends, however it ends. Null if somebody else is in. */
export async function takeLock(path: string): Promise<{ release: () => void } | null> {
  const { DatabaseSync } = await import('node:sqlite')
  const lock = new DatabaseSync(path)
  try {
    lock.exec('BEGIN EXCLUSIVE')
    return { release: () => lock.close() }
  } catch {
    lock.close()
    return null
  }
}
