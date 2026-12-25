import type { TOPICS } from '../llm/tasks.ts'

export type Topic = (typeof TOPICS)[number]

/**
 * Words in a name, a title or a link text that give its topic away. Only whole words count, because "specialist"
 * has "cialis" in it and "Essex Campus" has "sex cam". A space also stands for a hyphen or for nothing, as in
 * "payday-loans" and "paydayloans", and a star stands for any letters.
 */
const PHRASES: Partial<Record<Topic, string[]>> = {
  gambling: [
    '*casino*', '*kasino*', '*kasyno*', '(non|not on) gamstop', '*sportsbook*', '(sports|live|online|football|free)?betting*', '*bookmaker*', '(online)?gambling*', 'roulette', 'blackjack', 'online poker*',
    'poker (sites?|rooms?|online)', 'online slots?', 'slots? (online|machines?|games?|gacor)', 'free spins?', 'igaming*', 'togel*', '*togel', 'judi (online|bola)*',
  ],
  adult: ['porn', 'porno*', 'porn(hub|tube|stars?|sites?|videos?|movies?)', '(free|live|hd)porn*', 'xxx', 'escorts', 'escort (services?|girls?|agency|agencies)', 'sex (cams?|toys?|chats?|dolls?)', 'hentai', 'onlyfans'],
  pharmacy: ['*viagra*', '(buy|cheap|generic|order)?cialis*', 'levitra*', 'kamagra*', '(buy|cheap|order) (tramadol|xanax|modafinil|adderall)', '(tramadol|xanax|modafinil|adderall) (online|for sale)', 'canadian pharmac(y|ies)'],
  loans: ['payday (loans?|lenders?|advances?)', 'title loans?', 'cash advance (loans?|online|apps?)', '(bad|no) credit loans?', 'instant loans?', '(quick|fast|online) loans', 'loans? (online|for bad credit|no credit check)'],
  crypto: ['crypto (casinos?|airdrops?|presales?|signals?)', 'meme coins?', 'buy (bitcoin|crypto|ethereum)*'],
  essay_writing: ['essay writers?', 'essay writing (services?|company|companies|help|sites?)', 'write my (essay|paper|thesis|dissertation)', 'buy (an? )?(essays?|research papers?|dissertations?)', '(paper|thesis|dissertation|assignment|homework) writing (services?|help)', 'do my homework'],
  piracy: ['(download|movie|free) torrents?', 'torrents? (sites?|downloads?|search|movies?|magnets?)', '(the)? pirate bay', 'nulled', 'cracked (software|apps?|apks?)', 'mod apks?', 'watch .{1,40} online free'],
}

const LONGEST_TEXT = 100_000

/** "We are betting on Postgres" has nothing to do with gambling. */
const IDIOMS = /\bbetting (on|that|it|big|the|against)\b/gi

const signs = new Map(Object.entries(PHRASES).map(([topic, phrases]) => {
  const words = phrases.map((phrase) => phrase.replaceAll('*', '\\p{L}*').replaceAll(' ', '[ -]?'))
  return [topic, new RegExp(`(?<!\\p{L})(${words.join('|')})(?!\\p{L})`, 'iu')]
}))

/** How often a longer text uses words of these topics. An article about something else may well use one of them once. */
export function mentionsOf(text: string, topics: readonly Topic[]): number {
  const plain = text.slice(0, LONGEST_TEXT).replace(IDIOMS, '')
  return topics.reduce((sum, topic) => sum + (plain.match(new RegExp(signs.get(topic) ?? /(?!)/, 'giu')) ?? []).length, 0)
}

/** The first of these topics that a text gives away. */
export function topicOf(text: string, topics: readonly Topic[]): Topic | null {
  const plain = text.replace(IDIOMS, '')
  return topics.find((topic) => signs.get(topic)?.test(plain)) ?? null
}
