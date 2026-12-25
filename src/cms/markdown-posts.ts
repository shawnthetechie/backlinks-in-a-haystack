import { htmlLink } from './html-posts.ts'
import { CannotInsert, type Range, type Spot } from './spots.ts'

/**
 * Posts in Markdown or MDX. This is no full parser. It only offers what is plain prose beyond doubt, and everything
 * else, such as code, comments, templates and components, is blanked out first without moving a single character.
 */

const FRONTMATTER = /(?<![\s\S])\uFEFF?(?<mark>---|\+\+\+)[ \t]*\r?\n[\s\S]*?\r?\n\k<mark>[ \t]*$/
const FENCED_CODE = /^ {0,3}(?:(?<ticks>`{3,})(?=[^`\n]*$)[\s\S]*?(?:^ {0,3}\k<ticks>`*[ \t]*$|(?![\s\S]))|(?<tildes>~{3,})[\s\S]*?(?:^ {0,3}\k<tildes>~*[ \t]*$|(?![\s\S])))/
/** The same, starting on the line of a list item. */
const LISTED_CODE = /^ *(?:[-*+]|\d{1,9}[.)])[ \t]+(?<fence>`{3,}|~{3,})[^`\n]*$[\s\S]*?(?:^[ \t]*\k<fence>[`~]*[ \t]*$|(?![\s\S]))/
const DIRECTIVE = /^ {0,3}(?<colons>:{3,})[ \t]*\S[\s\S]*?^ {0,3}\k<colons>[ \t]*$/
const COMMENT = /<!--[\s\S]*?(?:-->|(?![\s\S]))|\{\/\*[\s\S]*?\*\/\}/
const CODE = /(?<!`)(?<tick>`+)(?!`)(?:(?!\n[ \t\r]*\n)[\s\S])*?(?<!`)\k<tick>(?!`)/
/** {% raw %}…{% endraw %} and {{< tabs >}}…{{< /tabs >}} */
const TEMPLATE = /\{%-?\s*(?<tag>\w+)\b[^%]*%\}[\s\S]*?\{%-?\s*(?:end|\/\s*)\k<tag>\s*-?%\}|\{\{[<%]\s*(?<shortcode>[\w./-]+)[\s\S]*?\{\{[<%]\s*\/\s*\k<shortcode>\s*[>%]\}\}/

const joined = (...patterns: RegExp[]) => patterns.map(({ source }) => source).join('|')
/** One pattern, so that whatever comes first in the text wins: a "<!--" inside code starts no comment. */
const NOT_PROSE = new RegExp(`(?<block>${joined(FRONTMATTER, FENCED_CODE, LISTED_CODE, DIRECTIVE)})|${joined(COMMENT, CODE, TEMPLATE)}`, 'gm')
const TAG = /<(\/?)([a-z][\w.:-]*)(?:"[^"]*"|'[^']*'|\{[^{}]*\}|[^'">{}])*>/gi
/** Links and pictures, bare addresses, and {expressions}. */
const LINK = /!?\[(?:[^[\]]|\[[^[\]]*\])*\](?:\((?:[^()]|\([^()]*\))*\)|\[[^\]]*\])?|(?:https?:\/\/|www\.)\S+|\{[^{}]*\}/gi
/** Lines that start something other than a paragraph: headings, lists, quotes, tables, HTML, imports, definitions. */
const NOT_A_PARAGRAPH = /^(?:\s{4}|\t|\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|[>|<{]|!\[|!!!|\?\?\?|:\s|\[[^\]]+\]:|import\s.*\sfrom\s|import\s+['"]|export\s+(?:default|const|let|function|async|class|\{)|[^\p{L}\p{N}]*$))/u

export function markdownSpots(raw: string): Spot[] {
  const text = proseOf(raw)
  const blocks: (Range & { isProse: boolean })[] = []
  let isOpen = false
  let next = 0
  for (const line of text.split('\n')) {
    const start = next
    next += line.length + 1
    if (!line.trim()) {
      isOpen = false
      continue
    }
    const end = start + line.trimEnd().length
    // A line of === or --- under a text turns it into a heading, so one such line speaks for the whole block.
    const isProse = !NOT_A_PARAGRAPH.test(raw.slice(start, end))
    const block = isOpen ? blocks.at(-1)! : { start, end, isProse }
    if (!isOpen) blocks.push(block)
    block.end = end
    block.isProse &&= isProse
    isOpen = true
  }
  return blocks.filter(({ isProse }) => isProse).map(({ start, end }) => {
    const pieces = text.slice(start, end).replace(LINK, (piece) => '\0'.repeat(piece.length)).matchAll(/[^\0]+/g)
    const linkable = [...pieces].map(({ 0: piece, index }) => ({ start: start + index, end: start + index + piece.length }))
    return { start, end, linkable, text: raw.slice(start, end).replace(/\s+/g, ' ').trim() }
  })
}

/** The text with everything blanked out that isn't prose: \0 within a paragraph, line breaks for what stands on its own. */
function proseOf(raw: string): string {
  const cover = (piece: string, isBlock = false) => (isBlock || /\n[ \t\r]*\n/.test(piece) ? '\n' : '\0').repeat(piece.length)
  let text = raw.replace(NOT_PROSE, (piece, ...rest) => cover(piece, (rest.at(-1) as { block?: string }).block !== undefined))
  for (const { start, end } of elementsIn(text)) text = text.slice(0, start) + cover(text.slice(start, end)).replace(/\n$/, '\0') + text.slice(end)
  return text
}

/** HTML elements and components from their first to their last tag. A tag without a partner counts by itself. */
function elementsIn(text: string): Range[] {
  const found: Range[] = []
  const open: { name: string; start: number }[] = []
  for (const { 0: tag, 1: closes, 2: name, index: start } of text.matchAll(TAG)) {
    const end = start + tag.length
    found.push({ start, end })
    if (!closes) {
      if (!tag.endsWith('/>')) open.push({ name: name!, start })
      continue
    }
    const partner = open.findLastIndex((element) => element.name === name)
    if (partner < 0) continue
    found.push({ start: open[partner]!.start, end })
    open.length = partner
  }
  return found
}

export function markdownLink(words: string, href: string, rel: string): string {
  // Markdown has no way to write rel, but it lets HTML through.
  return rel ? htmlLink(words, href, rel) : `[${words}](${href.replaceAll('(', '%28').replaceAll(')', '%29')})`
}

/** Signs that can open or close bold or italic text. The ones in "max_retries" or "2 * 3" can't. */
const EMPHASIS = /(?<![\p{L}\p{N}*_~])[*_~]+(?=[^\s*_~])|(?<=[^\s*_~])[*_~]+(?![\p{L}\p{N}*_~])/gu

/** Refuses places where Markdown would read the new brackets, or the stars around them, as something else. */
export function checkSurroundings(before: string, words: string, after: string): void {
  const isPicture = /[!\\\]]$/.test(before)
  const breaksEmphasis = /[\p{L}\p{N}][*_~]+$/u.test(before) || /^[*_~]+[\p{L}\p{N}]/u.test(after)
  const isHalf = [...words.matchAll(EMPHASIS)].map(([sign]) => sign).some((sign, _, signs) => signs.filter((other) => other === sign).length % 2)
  if (isPicture || breaksEmphasis || isHalf || /[[\]<>\\`]/.test(words)) throw new CannotInsert(`"${words}" can't become a link there, because of the signs around it`)
}
