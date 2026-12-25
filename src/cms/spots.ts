import { UNSPACED } from '../web/url.ts'

/** What the post formats have in common: paragraphs, and the plain text in them that may become a link. */

export type Range = { start: number; end: number }

/** A paragraph in the source of a post. */
export type Spot = Range & { text: string; linkable: Range[] }

export class CannotInsert extends Error {}

export const SHORTEST_PARAGRAPH = 60

/** Where words have no spaces between them, a phrase can begin and end anywhere. */
const LETTER = String.raw`[[\p{L}\p{N}]--[${UNSPACED}]]`
const EDGE_OF_WORD = `(?!(?<=${LETTER})(?=${LETTER}))`
const WORDS = new RegExp(String.raw`[[\p{L}\p{N}]&&[${UNSPACED}]]|${LETTER}+`, 'gv')

/** Where a phrase stands in the source. Refuses to guess when there is more than one place. */
export function findWords(source: string, linkable: Range[], words: string): Range {
  const parts = words.trim().split(/\s+/)
  if (!parts[0] || words.length > 90) throw new CannotInsert('The words to link must be 1 to 90 characters')
  // The source may write "&" and fixed spaces as entities. The name of an entity itself is not a word.
  const phrase = parts.map((part) => escapeRegExp(part).replaceAll('&', '&(?:amp;)?')).join('(?:\\s|&nbsp;)+')
  const pattern = new RegExp(`(?<!&(?:#x?)?)${EDGE_OF_WORD}${phrase}${EDGE_OF_WORD}`, 'gv')
  const found = linkable.flatMap(({ start, end }) => [...source.slice(start, end).matchAll(pattern)]
    .map((match) => ({ start: start + match.index, end: start + match.index + match[0].length })))
  if (found.length === 0) throw new CannotInsert(`"${words}" does not appear as plain text in that paragraph`)
  if (found.length > 1) throw new CannotInsert(`"${words}" appears more than once in that paragraph`)
  return found[0]!
}

const SENTENCE_END = /[.!?…。！？।؟]["'”’»)\]」』）]*$/

export function endsSentence(text: string): boolean {
  return SENTENCE_END.test(text.trim())
}

/** A new sentence follows after a space, except in Chinese and Japanese. */
export function gapAfter(text: string): string {
  return /[。！？]["'”’»)\]」』）]*$/.test(text) ? '' : ' '
}

/** WordPress [shortcodes], {{ handlebars }}, {% liquid %}: text that something else rewrites later. */
export function hasTemplateCode(text: string): boolean {
  return /\[\/?[a-z][\w-]*(\s[^\]]*)?\](?![([])|\{\{|\{%/i.test(text)
}

/** Runs of five words. Two different texts hardly ever share one. */
export function runsOf(text: string): string[] {
  const words = text.normalize('NFC').toLowerCase().match(WORDS) ?? []
  return words.length < 5 ? [words.join(' ')] : words.slice(4).map((_, index) => words.slice(index, index + 5).join(' '))
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}
