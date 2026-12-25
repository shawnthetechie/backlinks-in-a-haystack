import { type DefaultTreeAdapterTypes as Tree, parseFragment } from 'parse5'
import type { Range, Spot } from './spots.ts'

/** Posts in HTML, the way WordPress stores them. */

const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'del', 'dfn', 'em', 'i', 'ins', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr'])
const NOT_FOR_LINKS = new Set(['a', 'code', 'kbd', 'pre', 'script', 'style', 'button', 'var'])
const NOT_FOR_PARAGRAPHS = new Set(['a', 'aside', 'audio', 'blockquote', 'button', 'canvas', 'code', 'dialog', 'figure', 'footer', 'form', 'header', 'nav', 'pre', 'script', 'style', 'svg', 'table', 'template', 'iframe', 'noscript', 'object', 'video'])
/** [code]…[/code] and the like. Layout builders such as WPBakery, Divi and Avada are fine, because the text in theirs is plain text. */
const SHORTCODES = /\[(?!vc_|et_pb_|fusion_|av_|ux_)([a-z][\w-]*)\b[^\]]*\][\s\S]*?\[\/\1\]/gi

export function htmlSpots(raw: string): Spot[] {
  const root = parseFragment(raw, { sourceCodeLocationInfo: true })
  const spots: Spot[] = []
  const stack: Tree.ChildNode[] = root.childNodes.toReversed()
  while (stack.length) {
    const node = stack.pop()!
    if (!('tagName' in node) || NOT_FOR_PARAGRAPHS.has(node.tagName)) continue
    const place = node.sourceCodeLocation
    if (node.tagName !== 'p') {
      stack.push(...node.childNodes.toReversed())
    } else if (place?.startTag && place.endTag) {
      const spot = spotFrom(raw, node.childNodes, place.startTag.endOffset, place.endTag.startOffset)
      if (spot) spots.push(spot)
    }
  }
  // The classic editor stores normal paragraphs without <p>, with blank lines between them.
  const isPlugins = pluginBlocks(raw)
  const shortcodes = [...raw.matchAll(SHORTCODES)].map(({ 0: { length }, index }) => ({ start: index, end: index + length }))
  return [...spots, ...looseSpots(raw, root.childNodes)]
    .filter(({ start, end }) => !isPlugins(start) && !shortcodes.some((code) => code.start < end && start < code.end))
    .sort((a, b) => a.start - b.start)
}

/**
 * Tells whether a position is in a plugin's own block, such as Yoast's FAQ. Those keep their text a second time in the
 * block comment, and the editor calls the block broken when the two differ. WordPress's own blocks have no slash in their names.
 */
function pluginBlocks(raw: string): (position: number) => boolean {
  const open: boolean[] = []
  const changes: { at: number; isPlugins: boolean }[] = []
  for (const { 0: comment, 1: closes, 2: maker, index } of raw.matchAll(/<!--\s+(\/?)wp:([a-z][\w-]*\/)?[a-z][\w-]*\s[\s\S]*?-->/g)) {
    if (closes) open.pop()
    else if (!comment.endsWith('/-->')) open.push(!!maker && maker !== 'core/')
    changes.push({ at: index, isPlugins: open.at(-1) ?? false })
  }
  return (position) => changes.findLast(({ at }) => at < position)?.isPlugins ?? false
}

function spotFrom(raw: string, nodes: Tree.ChildNode[], start: number, end: number): Spot | null {
  const linkable: Range[] = []
  let text = ''
  const stack = nodes.toReversed().map((node) => ({ node, mayLink: true }))
  while (stack.length) {
    const { node, mayLink } = stack.pop()!
    if (node.nodeName === '#text') {
      const place = node.sourceCodeLocation
      if (!place) return null
      const from = Math.max(place.startOffset, start)
      const to = Math.min(place.endOffset, end)
      if (from >= to) continue
      text += from === place.startOffset && to === place.endOffset ? (node as Tree.TextNode).value : decoded(raw.slice(from, to))
      if (mayLink) linkable.push({ start: from, end: to })
    } else if ('tagName' in node) {
      if (!INLINE.has(node.tagName)) return null
      if (node.tagName === 'br') text += ' '
      const inside = mayLink && !NOT_FOR_LINKS.has(node.tagName)
      for (const child of node.childNodes.toReversed()) stack.push({ node: child, mayLink: inside })
    }
  }
  while (end > start && /\s/.test(raw[end - 1]!)) end--
  return { start, end, linkable, text: text.replace(/\s+/g, ' ').trim() }
}

const decoded = (piece: string) => parseFragment(piece).childNodes.map((node) => (node as Tree.TextNode).value ?? '').join('')

function looseSpots(raw: string, nodes: Tree.ChildNode[]): Spot[] {
  const spots: Spot[] = []
  let run: Tree.ChildNode[] = []
  let start = 0
  const close = (end: number) => {
    const spot = run.length && end > start ? spotFrom(raw, run, start, end) : null
    if (spot?.text) spots.push(spot)
    run = []
  }
  for (const node of nodes) {
    const place = node.sourceCodeLocation
    if (!place) return []
    if ('tagName' in node ? !INLINE.has(node.tagName) : node.nodeName !== '#text') {
      close(place.startOffset)
      continue
    }
    if (!run.length) start = place.startOffset
    run.push(node)
    if (node.nodeName !== '#text') continue
    for (const gap of raw.slice(place.startOffset, place.endOffset).matchAll(/\r?\n[ \t]*\r?\n\s*/g)) {
      close(place.startOffset + gap.index)
      start = place.startOffset + gap.index + gap[0].length
      run = [node]
    }
  }
  close(raw.length)
  return spots
}

export function htmlLink(innerHtml: string, href: string, rel: string): string {
  return `<a href="${escapeText(href).replaceAll('"', '&quot;')}"${rel ? ` rel="${rel}"` : ''}>${innerHtml}</a>`
}

/** Leaves quotation marks as they are, because the WordPress editor does the same. */
export function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
