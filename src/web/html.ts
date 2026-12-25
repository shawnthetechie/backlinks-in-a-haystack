import { defaultTreeAdapter, type DefaultTreeAdapterTypes as Tree, parse } from 'parse5'

export type Link = {
  /** Absolute address. */
  href: string
  /** The words that readers see. */
  text: string
  hasPicture: boolean
  rel: string[]
  /** Hidden from readers with inline styles, the hidden attribute or a class that is known for it. */
  hidden: boolean
  /** In the menu, header, footer or sidebar, not in the text itself. */
  boilerplate: boolean
}

export type PageFacts = {
  title: string
  description: string
  heading: string
  /** The readable text, without menus and footers. */
  text: string
  /** Text that is there but hidden from readers. */
  hidden: string
  links: Link[]
  /** Values of the robots meta tags: noindex, nofollow and so on. */
  robots: string[]
  canonical: string | null
  /** A note that sends the reader on, such as "0; url=/new". */
  refresh: string
  /** False if the page was too much to read to its end. */
  isWhole: boolean
}

const IGNORED = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'select', 'textarea', 'video', 'audio', 'canvas'])
const PICTURES = new Set(['img', 'svg', 'video'])
const BOILERPLATE = new Set(['nav', 'header', 'footer', 'aside', 'form'])
const BLOCKS = new Set([
  'address', 'article', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'table', 'td', 'th', 'tr', 'ul',
])
const LONGEST_HREF = 2000
/** All addresses on a page together, in characters. A <base> with a long path makes each of 200,000 short links long. */
const MOST_HREFS = 5_000_000

type Place = { hidden: boolean; boilerplate: boolean; link: Link | null; heading: boolean }

/** Reads a web page. Text that fades in when the page opens starts out transparent, so readers do see it if it's most of the page. */
export function readPage(html: string, url: string): PageFacts {
  const facts = readHtml(html, url)
  if (facts.hidden.length <= facts.text.length) return facts
  const faded = readHtml(html, url, true)
  return faded.text.length > facts.text.length ? faded : facts
}

export function readHtml(html: string, url: string, showsTransparent = false): PageFacts {
  const { document, isWhole } = parseSafely(html)
  const facts: PageFacts = { title: '', description: '', heading: '', text: '', hidden: '', links: [], robots: [], canonical: null, refresh: '', isWhole }
  const body: string[] = []
  const boilerplate: string[] = []
  let room = MOST_HREFS
  let base = url

  // A plain stack, not recursion: a hostile page can nest far deeper than the call stack allows.
  const stack: { node: Tree.Node; place: Place }[] = [{ node: document, place: { hidden: false, boilerplate: false, link: null, heading: false } }]
  while (stack.length) {
    const { node, place } = stack.pop()!
    if (node.nodeName === '#text') {
      const { value } = node as Tree.TextNode
      if (place.hidden) {
        facts.hidden += value
        continue
      }
      if (place.link) place.link.text += value
      if (place.heading) facts.heading += value
      const texts = place.boilerplate ? boilerplate : body
      texts.push(value)
      continue
    }
    if (!('childNodes' in node)) continue
    let inside = place
    if ('tagName' in node) {
      const tag = node.tagName
      const attributes = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]))
      if (place.link && !place.hidden && PICTURES.has(tag) && !hides(tag, attributes, false)) place.link.hasPicture = true
      if (tag === 'title' && !facts.title) facts.title = tidy(node.childNodes.map((child) => ('value' in child ? child.value : '')).join(''))
      if (IGNORED.has(tag) || tag === 'title') continue
      if (tag === 'base' && attributes.href) base = resolve(attributes.href, url) ?? url
      else if (tag === 'meta') readMeta(facts, attributes)
      else if (tag === 'link' && attributes.rel?.toLowerCase() === 'canonical' && attributes.href) facts.canonical = resolve(attributes.href, url)
      if (BLOCKS.has(tag)) (place.boilerplate ? boilerplate : body).push('\n')

      inside = {
        hidden: place.hidden || hides(tag, attributes, showsTransparent),
        boilerplate: place.boilerplate || (BOILERPLATE.has(tag) && !insideArticle(node)),
        heading: place.heading || (tag === 'h1' && !facts.heading),
        link: place.link,
      }
      if (tag === 'a' && attributes.href) {
        const href = resolve(attributes.href, base)
        room -= href?.length ?? 0
        if (room < 0) facts.isWhole = false
        else if (href) {
          inside.link = {
            href, text: '', hasPicture: false, hidden: inside.hidden, boilerplate: inside.boilerplate,
            rel: (attributes.rel ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean),
          }
          facts.links.push(inside.link)
        }
      }
    }
    for (let index = node.childNodes.length - 1; index >= 0; index--) stack.push({ node: node.childNodes[index]!, place: inside })
  }

  for (const link of facts.links) link.text = tidy(link.text)
  facts.heading = tidy(facts.heading)
  facts.hidden = tidy(facts.hidden)
  // Some themes put the whole page inside a <header> or <aside>. Then the boilerplate is the text.
  const main = tidyLines(body.join(''))
  facts.text = main.length > 200 ? main : tidyLines(body.concat('\n', boilerplate).join(''))
  return facts
}

/** Few pages have more than 10,000 elements, but a few kilobytes of broken HTML can unfold into millions of them. */
const MOST_ELEMENTS = 200_000

/** Stops where a page gets too large for the memory. What was read up to there counts. */
function parseSafely(html: string): { document: Tree.Document; isWhole: boolean } {
  const document = defaultTreeAdapter.createDocument()
  const tooMany = new Error('The page has too many elements')
  let size = 0
  const treeAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    createDocument: () => document,
    createElement(tag, namespace, attributes) {
      // Long attributes count as well, because the parser can repeat an element with all it has.
      size += 1 + attributes.reduce((sum, { name, value }) => sum + name.length + value.length, 0) / 100
      if (size > MOST_ELEMENTS) throw tooMany
      return defaultTreeAdapter.createElement(tag, namespace, attributes)
    },
  }
  try {
    parse(html, { treeAdapter })
    return { document, isWhole: true }
  } catch (error) {
    if (error !== tooMany) throw error
    return { document, isWhole: false }
  }
}

/** Classes that hide text from everybody but screen readers in WordPress, Bootstrap and Tailwind. */
const HIDING_CLASS = /(^|\s)(sr-only|visually-hidden|screen-reader-text)(\s|$)/

/** Stylesheets aren't read, so a page can still hide something with a class of its own. */
function hides(tag: string, { hidden, popover, open, style, width, height, class: classes = '' }: Record<string, string | undefined>, showsTransparent: boolean): boolean {
  if (hidden !== undefined || popover !== undefined || (tag === 'dialog' && open === undefined) || HIDING_CLASS.test(classes)) return true
  if (tag === 'img' && [width, height].some((size) => Number.parseFloat(size ?? '') <= 1)) return true
  if (!style) return false
  const rules = new Map(style.toLowerCase().split(';').map((rule) => {
    const colon = rule.indexOf(':')
    return [rule.slice(0, colon).trim(), rule.slice(colon + 1).trim().slice(0, 200)]
  }))
  const is = (name: string, value: RegExp) => value.test(rules.get(name) ?? '')
  const number = (name: string) => Number.parseFloat(rules.get(name) ?? '')
  // A box without height that has padding is the usual frame around a video.
  const cutsOff = is('overflow', /hidden|clip/) && ![...rules].some(([name, value]) => name.startsWith('padding') && /[1-9]/.test(value))
  return is('display', /^none/) || is('visibility', /^(hidden|collapse)/)
    || (number('opacity') === 0 && !showsTransparent)
    || number('font-size') === 0 || is('font-size', /^[0-2](\.\d+)?(px|pt)/)
    || (cutsOff && ['width', 'height', 'max-width', 'max-height'].some((name) => number(name) <= 1))
    || is('clip', /^rect\([\s,]*([01](px)?[\s,]*){4}\)/) || is('clip-path', /^inset\(\s*(50|100)%/)
    || ['left', 'right', 'top', 'bottom', 'text-indent'].some((name) => number(name) <= -500 || is(name, /^-\d{3,}%/))
    || number('margin-left') <= -2000 || number('margin-top') <= -2000
    || is('transform', /translate.*-([5-9]\d\d|\d{4,})px|scale[xy]?\(\s*0(\.0*)?\s*[,)]/)
}

function readMeta(facts: PageFacts, attributes: Record<string, string>): void {
  const name = (attributes.name ?? attributes.property ?? '').toLowerCase()
  const content = attributes.content ?? ''
  if (attributes['http-equiv']?.trim().toLowerCase() === 'refresh') facts.refresh ||= content
  else if (name === 'description' || (name === 'og:description' && !facts.description)) facts.description = tidy(content)
  else if (name === 'og:title' && !facts.title) facts.title = tidy(content)
  else if (name === 'robots' || name === 'googlebot') facts.robots.push(...content.slice(0, 500).toLowerCase().split(/[\s,]+/).filter(Boolean))
}

/** A <header> inside an <article> holds the post's own title, so it counts as content. */
function insideArticle(node: Tree.Element): boolean {
  let parent = node.parentNode
  for (let steps = 0; parent && steps < 40; steps++) {
    if ('tagName' in parent) {
      if (parent.tagName === 'article' || parent.tagName === 'main') return true
      parent = parent.parentNode
    } else return false
  }
  return false
}

function resolve(href: string, base: string): string | null {
  if (href.length > LONGEST_HREF) return null
  try {
    const url = new URL(href.trim(), base)
    return /^https?:$/.test(url.protocol) && url.href.length <= LONGEST_HREF ? url.href : null
  } catch {
    return null
  }
}

function tidy(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function tidyLines(text: string): string {
  return text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim()
}
