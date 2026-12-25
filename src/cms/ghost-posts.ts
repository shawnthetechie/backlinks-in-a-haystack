import type { Change, Edit, Paragraph } from './insert.ts'
import { CannotInsert, endsSentence, findWords, gapAfter, hasTemplateCode, type Range, SHORTEST_PARAGRAPH } from './spots.ts'

/** Posts in Lexical, the JSON format of the Ghost editor. */

type Node = { type: string; text?: string; format?: number | string; url?: string; children?: Node[]; [key: string]: unknown }

/** What an edit added to a paragraph. The editor may join texts and reorder keys later, so an undo looks for this and not for the JSON. */
type Added = { lead: string; words: string; tail: string; url: string }

const CODE = 16
const PLAIN: Node = { detail: 0, format: 0, mode: 'normal', style: '', text: '', type: 'extended-text', version: 1 }

type GhostParagraph = Paragraph & { node: Node }

export function ghostParagraphs(raw: string): Paragraph[] {
  return paragraphsIn(readDoc(raw).root).map(({ id, text, canAdd }) => ({ id, text, canAdd }))
}

const readDoc = (raw: string) => JSON.parse(raw) as { root: Node }

function paragraphsIn(root: Node): GhostParagraph[] {
  return (root.children ?? [])
    .filter((node) => node.type === 'paragraph')
    .map((node) => ({ node, text: textOf(node).replace(/\s+/g, ' ').trim() }))
    .filter(({ text }) => text.length >= SHORTEST_PARAGRAPH && !hasTemplateCode(text))
    .map(({ node, text }, index) => ({ node, text, id: index + 1, canAdd: endsSentence(text) }))
}

function textOf(node: Node): string {
  if (node.type === 'linebreak') return ' '
  return node.text ?? (node.children ?? []).map(textOf).join('')
}

const isText = (node: Node | undefined): node is Node & { text: string } => typeof node?.text === 'string'

export function insertIntoGhost(raw: string, edit: Edit, href: string, rel: string): { raw: string; change: Change } {
  const doc = readDoc(raw)
  const paragraph = paragraphsIn(doc.root).find(({ id }) => id === edit.paragraph)
  if (!paragraph) throw new CannotInsert(`There is no paragraph ${edit.paragraph}`)
  const { node, canAdd, text } = paragraph
  const children = node.children!
  const piece = (text: string, like = PLAIN): Node => ({ ...like, text })
  const link = (child: Node): Node => ({
    children: [child], direction: node.direction ?? null, format: '', indent: 0, type: 'link', version: 1, rel: rel || null, target: null, title: null, url: href,
  })
  let added: Added
  if (edit.kind === 'link_words') {
    // The texts laid end to end, so that the same search for words works here too.
    const texts = children.filter(isText).filter(({ format }) => !(Number(format) & CODE))
    const linkable: Range[] = []
    let joined = ''
    for (const { text } of texts) {
      linkable.push({ start: joined.length, end: joined.length + text.length })
      joined += `${text}\n\n`
    }
    const { start, end } = findWords(joined, linkable, edit.words)
    const index = linkable.findIndex((range) => start >= range.start && end <= range.end)
    const split = texts[index]!
    const from = start - linkable[index]!.start
    const words = joined.slice(start, end)
    const pieces = [piece(split.text.slice(0, from), split), link(piece(words, split)), piece(split.text.slice(from + words.length), split)]
    children.splice(children.indexOf(split), 1, ...pieces.filter(({ text }) => text !== ''))
    added = { lead: '', words, tail: '', url: href }
  } else {
    if (!canAdd) throw new CannotInsert(`Paragraph ${edit.paragraph} does not end with a full sentence`)
    added = { lead: gapAfter(text) + edit.before, words: edit.anchor, tail: edit.after, url: href }
    children.push(...[piece(added.lead), link(piece(added.words)), piece(added.tail)].filter(({ text }) => text !== ''))
  }
  return { raw: JSON.stringify(doc), change: { before: edit.kind === 'link_words' ? added.words : '', after: JSON.stringify(added) } }
}

export function undoInGhost(raw: string, change: Change): string {
  const doc = readDoc(raw)
  const { lead, words, tail, url } = JSON.parse(change.after) as Added
  const places = (doc.root.children ?? []).flatMap(({ children = [] }) => children.map((link, index) => ({ children, link, index })))
    .filter(({ children, link, index }) => link.type === 'link' && link.url === url && textOf(link) === words
      && (children[index - 1]?.text ?? '').endsWith(lead) && (children[index + 1]?.text ?? '').startsWith(tail))
  if (places.length !== 1) throw new CannotInsert('The link is no longer in the post the way it was added')
  const { children, link, index } = places[0]!
  const [left, right] = [children[index - 1], children[index + 1]]
  const pieces = [
    ...(isText(left) ? [{ ...left, text: left.text.slice(0, left.text.length - lead.length) }] : []),
    ...(change.before ? link.children! : []),
    ...(isText(right) ? [{ ...right, text: right.text.slice(tail.length) }] : []),
  ]
  children.splice(isText(left) ? index - 1 : index, 1 + Number(isText(left)) + Number(isText(right)), ...rejoined(pieces))
  return JSON.stringify(doc)
}

/** Puts the texts together again that the link had split. */
function rejoined(pieces: Node[]): Node[] {
  const styleOf = ({ type, format, mode, style, detail }: Node) => JSON.stringify([type, format, mode, style, detail])
  const nodes: Node[] = []
  for (const piece of pieces.filter(({ text }) => text !== '')) {
    const last = nodes.at(-1)
    if (isText(last) && isText(piece) && styleOf(last) === styleOf(piece)) last.text += piece.text
    else nodes.push({ ...piece })
  }
  return nodes
}
