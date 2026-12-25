/** Email programs repeat the older emails of a thread in every answer, and each does it in its own way. */

const LONGEST_MAIL = 50_000
const LONGEST_HISTORY = 200_000

/** Labels of the lines that Outlook puts above an older email. */
const FROM = /^\W*(from|von|de|da|van|od|差出人)\W*[:：]/i
const LABEL = /^\W*[\p{L} .-]{1,25}[:：]/u
/** "-----Original Message-----" or a plain line. */
const SEPARATOR = /^\s*[-_]{5,}[^-_]{0,60}[-_]*\s*$/
const DATE_OR_ADDRESS = /\d[:.h]\d\d|\d{1,4}[./-]\d{1,2}[./-]\d{1,4}|\b20\d\d\b|\S@\S/

/** Text without what email programs change when they quote it: spaces, line ends and marks. */
const squeeze = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const isMarked = (line: string) => /^\s*>/.test(line)
const clean = (text: string) => text.slice(0, LONGEST_MAIL).replaceAll('\r\n', '\n').split('\n')

/** Cuts off the older emails below an answer. If anything there isn't in `earlier`, the whole email stays, because somebody wrote it just now. */
export function withoutQuote(text: string, earlier: string[]): string {
  const lines = clean(text)
  const headings = headingsIn(lines)
  const history = earlier.join('\n').slice(-LONGEST_HISTORY)
  const known = squeeze(history)
  const knownLines = new Set(history.split('\n').map(squeeze))
  const hasMarks = lines.some(isMarked)

  let cut = lines.length
  let hasOld = false
  for (let end = lines.length; end > 0;) {
    // One step up: a heading, an empty line, or a paragraph in which all lines are marked or none is.
    let start = end - 1
    const last = lines[start]!
    const isParagraph = (index: number) => index >= 0 && !headings.has(index) && squeeze(lines[index]!) !== '' && isMarked(lines[index]!) === isMarked(last)
    if (isParagraph(start)) {
      while (isParagraph(start - 1)) start--
      const words = squeeze(lines.slice(start, end).join('\n'))
      // Among marked lines, everything without a mark is an answer. A short one could stand in the older emails by chance.
      const isOld = isMarked(last) || (!hasMarks && words.length >= 20) ? known.includes(words) : !hasMarks && knownLines.has(words)
      if (!isOld) break
      hasOld = true
      if (isMarked(last)) cut = start
    } else if (headings.has(start) && hasOld) cut = start
    end = start
  }
  const own = lines.slice(0, cut).join('\n').trim()
  return own || lines.join('\n').trim()
}

/** A draft without the quote that Gmail puts below it when the owner opens it. What the owner writes under the quote stays. */
export function aboveQuote(draft: string): string {
  const lines = clean(draft)
  const headings = headingsIn(lines)
  const end = lines.findLastIndex((line, index) => line.trim() !== '' && !isMarked(line) && !headings.has(index)) + 1
  return lines.slice(0, end).join('\n').trim()
}

/** Lines that announce an older email, such as "On 1 Dec 2026 at 09:00, Dana wrote:", in any language. */
function headingsIn(lines: string[]): Set<number> {
  const headings = new Set<number>()
  for (const [index, line] of lines.entries()) {
    const text = line.slice(0, 300)
    if (SEPARATOR.test(text)) headings.add(index)
    else if (FROM.test(text) && lines.slice(index, index + 4).some((next) => DATE_OR_ADDRESS.test(next.slice(0, 300)) && LABEL.test(next.slice(0, 300)))) {
      for (let next = index; LABEL.test(lines[next]?.slice(0, 300) ?? ''); next++) headings.add(next)
    } else if (/[:：]\s*$/.test(text) && line.length <= 300) {
      // It can run over two lines.
      const before = lines[index - 1]?.slice(0, 300) ?? ''
      if (DATE_OR_ADDRESS.test(text)) headings.add(index)
      else if (DATE_OR_ADDRESS.test(before) && text.length < 80) headings.add(index).add(index - 1)
    }
  }
  return headings
}
