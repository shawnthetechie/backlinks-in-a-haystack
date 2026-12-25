import { findUrls, samePage, withoutPunctuation } from '../web/url.ts'
import { ghostParagraphs, insertIntoGhost, undoInGhost } from './ghost-posts.ts'
import { escapeText, htmlLink, htmlSpots } from './html-posts.ts'
import { checkSurroundings, markdownLink, markdownSpots } from './markdown-posts.ts'
import { CannotInsert, endsSentence, findWords, gapAfter, hasTemplateCode, runsOf, SHORTEST_PARAGRAPH, type Spot } from './spots.ts'

/**
 * Puts one link into an existing post and leaves every other character as it was. Posts are never parsed and
 * written back, because that quietly rewrites markup. The new piece is cut in at an exact position instead.
 */

export { CannotInsert }

export type Paragraph = {
  id: number
  text: string
  /** False when the paragraph leads into something ("Here is how:"), where an extra sentence would read wrong. */
  canAdd: boolean
}

export type Edit =
  | { kind: 'link_words'; paragraph: number; words: string }
  | { kind: 'add_sentence'; paragraph: number; before: string; anchor: string; after: string }

/** The one piece that changed. Enough to undo the edit later, even if the rest of the post has moved on. */
export type Change = { before: string; after: string }

export type PostFormat = 'html' | 'markdown' | 'lexical'

export function paragraphsOf(format: PostFormat, raw: string): Paragraph[] {
  if (format === 'lexical') return ghostParagraphs(raw)
  return spotsIn(format, raw).map(({ id, text, canAdd }) => ({ id, text, canAdd }))
}

function spotsIn(format: 'html' | 'markdown', raw: string): (Spot & Paragraph)[] {
  return (format === 'html' ? htmlSpots(raw) : markdownSpots(raw))
    .filter((spot) => spot.text.length >= SHORTEST_PARAGRAPH && !hasTemplateCode(raw.slice(spot.start, spot.end)))
    .map((spot, index) => ({ ...spot, id: index + 1, canAdd: endsSentence(spot.text) }))
}

/**
 * Keeps the paragraphs that readers can see on the page. Page builders show their own copy of a text, a file can hold
 * pieces that never get published, and two posts can share the last part of their addresses.
 */
export function shownOn(pageText: string, paragraphs: Paragraph[]): Paragraph[] {
  const onPage = new Set(runsOf(pageText))
  return paragraphs.filter(({ text }) => {
    const runs = runsOf(text.replace(/\]\([^)]*\)/g, ']'))
    return runs.filter((run) => onPage.has(run)).length >= runs.length / 2
  })
}

export function insertLink(format: PostFormat, raw: string, edit: Edit, target: string, rel = ''): { raw: string; change: Change } {
  const href = safeAddress(target)
  if (edit.kind === 'add_sentence') {
    edit = { ...edit, before: edit.before.trimStart(), after: edit.after.trimEnd() }
    checkSentence(edit)
  }
  if (format === 'lexical') return insertIntoGhost(raw, edit, href, rel)

  const spot = spotsIn(format, raw).find(({ id }) => id === edit.paragraph)
  if (!spot) throw new CannotInsert(`There is no paragraph ${edit.paragraph}`)
  const link = (before: string, words: string, after: string) => {
    if (format === 'html') return htmlLink(words, href, rel)
    checkSurroundings(before, words, after)
    return markdownLink(words, href, rel)
  }

  if (edit.kind === 'link_words') {
    const { start, end } = findWords(raw, spot.linkable, edit.words)
    const before = raw.slice(start, end)
    const after = link(raw.slice(spot.start, start), before, raw.slice(end, spot.end))
    return { raw: raw.slice(0, start) + after + raw.slice(end), change: { before, after } }
  }
  if (!spot.canAdd) throw new CannotInsert(`Paragraph ${edit.paragraph} does not end with a full sentence`)
  const [before, anchor, after] = [gapAfter(spot.text) + edit.before, edit.anchor, edit.after].map((text) => (format === 'html' ? escapeText(text) : text)) as [string, string, string]
  const sentence = before + link(before, anchor, after) + after
  return { raw: raw.slice(0, spot.end) + sentence + raw.slice(spot.end), change: { before: '', after: sentence } }
}

/** Partners choose their address, so signs that a template engine, a shortcode or Markdown could act on are written as codes. */
function safeAddress(target: string): string {
  const { protocol, href } = new URL(target)
  if (protocol !== 'https:' && protocol !== 'http:') throw new CannotInsert(`${target} is not a web address`)
  return href.replace(/[{}[\]\\|^`]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** Takes a change back out. Works on the post as it is now, so later edits elsewhere survive. */
export function undoChange(format: PostFormat, raw: string, change: Change): string {
  if (format === 'lexical') return undoInGhost(raw, change)
  const at = raw.indexOf(change.after)
  if (at < 0 || raw.indexOf(change.after, at + 1) >= 0) throw new CannotInsert('The link is no longer in the post the way it was added')
  return raw.slice(0, at) + change.before + raw.slice(at + change.after.length)
}

/** Whether a post links to this page, however its format or a later edit spells the address. */
export function linksTo({ format, raw }: { format: PostFormat; raw: string }, target: string): boolean {
  const text = raw.replaceAll('\\/', '/').replace(/&(?:amp|#0?38);/g, '&')
  const addresses = format === 'markdown' ? /https?:\/\/[^\s"<>\\]+/gi : /(?<=href\s*=\s*\\?["']?\s*|"url":\s*")https?:\/\/[^\s"<>\\]+/gi
  return [...text.matchAll(addresses)]
    .some(([address]) => [address, address.split("'")[0]!, address.split(')')[0]!, address.replace(/\)$/, '')].some((spelling) => samePage(spelling, target) || samePage(withoutPunctuation(spelling), target)))
}

function checkSentence({ before, anchor, after }: { before: string; anchor: string; after: string }): void {
  const sentence = before + anchor + after
  if (/[<>[\]{}`*_\\\n\r]/.test(sentence)) throw new CannotInsert('The new sentence may only hold plain text')
  if (findUrls(sentence).length || /:\/\/|@|www\./i.test(sentence)) throw new CannotInsert('The new sentence must not contain a web address')
  // Letters of another alphabet can imitate a word that would be refused. Persian needs the one sign that is let through.
  if (/[^\P{C}\u200C]|\p{sc=Latin}[\p{sc=Cyrillic}\p{sc=Greek}\p{sc=Armenian}]|[\p{sc=Cyrillic}\p{sc=Greek}\p{sc=Armenian}]\p{sc=Latin}/u.test(sentence)) throw new CannotInsert('The new sentence has invisible signs or mixes two alphabets in one word')
  if (sentence.length > 320) throw new CannotInsert('The new sentence is too long')
  if (!anchor.trim() || anchor.length > 90) throw new CannotInsert('The link text must be 1 to 90 characters')
  if (anchor !== anchor.trim()) throw new CannotInsert('The link text must not start or end with a space')
  if (!endsSentence(sentence)) throw new CannotInsert('The new sentence must end with a full stop')
}
