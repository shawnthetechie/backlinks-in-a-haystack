type Rule = { allow: boolean; path: string }

/** Google doesn't read more of a robots.txt either. */
const LONGEST = 500 * 1024
const MOST_RULES = 5000
/** Letters compared with rules that have a star. Beyond that, a site only wants to keep this computer busy. */
const MOST_WORK = 200_000_000

/** Answers "may this crawler open this address?" the way RFC 9309 describes: the longest matching rule wins. */
export function crawlRules(robotsTxt: string, crawler: string): (address: string) => boolean {
  const rules = rulesFor(robotsTxt.slice(0, LONGEST), crawler.toLowerCase())
  let work = 0
  return (address) => {
    const url = new URL(address)
    const path = url.pathname + url.search
    let best: Rule = { allow: true, path: '' }
    for (const rule of rules) {
      if (rule.path.includes('*')) work += path.length
      if (work > MOST_WORK) return false
      const longer = rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)
      if (longer && matches(rule.path, path)) best = rule
    }
    return best.allow
  }
}

export function sitemapsIn(robotsTxt: string): string[] {
  return [...robotsTxt.slice(0, LONGEST).matchAll(/^[ \t]*sitemap[ \t]*:[ \t]*(\S+)/gim)].map((match) => match[1]!)
}

function rulesFor(robotsTxt: string, crawler: string): Rule[] {
  const own: Rule[] = []
  const everyone: Rule[] = []
  let agents: string[] = []
  let readingAgents = false
  let named = false
  for (const line of robotsTxt.split(/\r?\n/)) {
    const match = /^\s*(user-agent|allow|disallow)\s*:\s*([^#]*)/i.exec(line)
    if (!match) continue
    const field = match[1]!.toLowerCase()
    const value = match[2]!.trim()
    if (field === 'user-agent') {
      if (!readingAgents) agents = []
      readingAgents = true
      agents.push(value.toLowerCase())
      if (value.toLowerCase() === crawler) named = true
      continue
    }
    readingAgents = false
    if (!value) continue
    const rule = { allow: field === 'allow', path: value }
    if (agents.includes(crawler)) own.push(rule)
    if (agents.includes('*')) everyone.push(rule)
  }
  return (named ? own : everyone).slice(0, MOST_RULES)
}

function matches(rule: string, path: string): boolean {
  const anchored = rule.endsWith('$')
  const parts = (anchored ? rule.slice(0, -1) : rule).split('*')
  // Matched piece by piece instead of with a RegExp, which a rule full of stars could make very slow.
  let position = 0
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      if (!path.startsWith(part)) return false
      position = part.length
    } else if (anchored && index === parts.length - 1) {
      return path.length - part.length >= position && path.endsWith(part)
    } else {
      const found = path.indexOf(part, position)
      if (found < 0) return false
      position = found + part.length
    }
  }
  return !anchored || position === path.length
}
