import type { Config } from '../config.ts'
import type { Deal } from '../db.ts'
import type { Ask } from '../llm/client.ts'
import { translateLetter } from '../llm/tasks.ts'
import { findUrls, inWords, siteOf } from '../web/url.ts'

/**
 * Everything the tool ever writes to a partner. The texts are fixed, so an email from a stranger can't make
 * the tool say something else. Change the wording here if it doesn't sound like you.
 */
export type Letter = 'ask_for_sites' | 'offer' | 'agree' | 'your_turn' | 'not_there_yet' | 'placed' | 'nudge' | 'link_gone'

export function writeLetter(letter: Letter, deal: Deal, { me, swap }: Pick<Config, 'me' | 'swap'>, show = (value: string) => value): string {
  const mySite = show(nameOf(deal.mySite))
  const anchor = plain(deal.myAnchor ?? '', 80)
  const marked = (when: 'is' | 'will be') => (swap.link_rel ? ` It ${when} marked "${swap.link_rel}".` : '')
  const texts: Record<Letter, () => string[]> = {
    ask_for_sites: () => [
      'Thanks for writing. A link swap could work for me.',
      "Which sites can you place a link on? Please paste the addresses into your answer, because I can't open attachments or private sheets.",
    ],
    offer: () => [
      `Thanks for the details. ${show(nameOf(deal.theirSite!))} looks like a good fit.`,
      `Could you link to this page:\n${show(deal.myTarget!)}`,
      `from this article?\n${show(deal.theirPage!)}`,
      ...(anchor ? [`Something like "${show(anchor)}" would work as the link text, but use whatever reads best.`] : []),
      `And where would you like your link? Tell me which page of yours I should link to, and which page on ${mySite} it should go on if you have one in mind.`,
    ],
    agree: () => [
      'Sounds good. Just so we have it in one place:',
      `Your link to me\non ${show(deal.theirPage!)}\nto ${show(deal.myTarget!)}`,
      `My link to you\non ${show(deal.myPage!)}\nto ${show(deal.theirTarget!)}`,
      `Let me know when yours is up and I'll add mine.${marked('will be')}`,
    ],
    your_turn: () => [
      `My link to you is up:\n${show(deal.myPage!)}${marked('is')}`,
      `Now it's your turn. Please link\nfrom ${show(deal.theirPage!)}\nto ${show(deal.myTarget!)}`,
      "Let me know when it's there.",
    ],
    not_there_yet: () => [
      `I looked at\n${show(deal.theirPage!)}\nbut I can't see a link to\n${show(deal.myTarget!)}\nthere yet. Could you check?`,
    ],
    placed: () => [
      `Your link is up, thank you. Mine is here:\n${show(deal.myPage!)}${marked('is')}`,
      `If you use Google Search Console, asking it to index ${show(deal.theirPage!)} again helps us both.`,
    ],
    // They may have written since, so nothing here says that they didn't answer.
    nudge: () => (deal.status === 'asked_for_sites' ? ['Just coming back to this.', "If you're still interested, which sites can you place a link on?"]
      : deal.status === 'offered' ? ['Just coming back to this.', `If you're still interested, I'd like a link\nfrom ${show(deal.theirPage!)}\nto ${show(deal.myTarget!)}`, 'I also need to know which page of yours I should link to.']
        : [`A quick reminder: I can't see your link on\n${show(deal.theirPage!)}\nyet. Once it's there, I'll add mine.`]),
    link_gone: () => [
      `Your link on\n${show(deal.theirPage!)}\nto\n${show(deal.myTarget!)}\nseems to be gone. Did something change on your side?`,
    ],
  }
  const name = plain(deal.partnerName ?? '', 100)
  const isName = /^[\p{L}'’ .-]{1,30}$/u.test(name)
  const [first, ...rest] = texts[letter]()
  return [isName ? `Hi ${show(name)},` : 'Hi,', first, ...rest, show(me.signature ?? me.name)].join('\n\n')
}

const NOTICES: Record<string, string> = {
  en: 'This email was written by an AI assistant for',
  de: 'Diese E-Mail wurde von einem KI-Assistenten geschrieben, im Auftrag von',
  es: 'Este correo lo ha escrito un asistente de IA en nombre de',
  fr: 'Cet e-mail a été rédigé par un assistant IA pour',
  it: 'Questa email è stata scritta da un assistente IA per conto di',
  ja: 'このメールはAIアシスタントが代理で作成しました。依頼者：',
  nl: 'Deze e-mail is geschreven door een AI-assistent namens',
  pl: 'Tę wiadomość napisał asystent AI w imieniu',
  pt: 'Este e-mail foi escrito por um assistente de IA em nome de',
}

/**
 * Stands on top of every email that goes out by itself. EU law wants people to know when an AI writes to them, and
 * for whom. Claude never translates this line, so nothing can get lost in it.
 */
export function aiNotice(deal: Deal, { me }: Pick<Config, 'me'>): string {
  return `${NOTICES[deal.language] ?? NOTICES.en} ${me.name}, ${nameOf(deal.mySite)}.`
}

/** Whether an email begins with that line. */
export const hasNotice = (text: string) => Object.values(NOTICES).some((notice) => text.trimStart().startsWith(notice))

const nameOf = (address: string) => inWords(siteOf(address)!)

/**
 * Writes a letter in the partner's language. Claude translates only the fixed sentences: names, addresses and link texts
 * come from strangers, so it sees a number in their place. Falls back to English if a number got lost or anything was added.
 */
export async function inTheirLanguage(ask: Ask, letter: Letter, deal: Deal, config: Pick<Config, 'me' | 'swap'>): Promise<string> {
  const english = writeLetter(letter, deal, config)
  if (deal.language === 'en') return english
  const values: string[] = []
  const text = writeLetter(letter, deal, config, (value) => `[${values.includes(value) ? values.indexOf(value) + 1 : values.push(value)}]`)
  const { body } = await ask(translateLetter, { text, language: deal.language })
  const facts = (some: string) => String([...findUrls(some), ...(some.match(/\[\d+\]|\d+/g) ?? [])].sort())
  if (facts(body) !== facts(text) || body.length > text.length * 2.5 || body.length < text.length * 0.3) return english
  return body.replace(/\[(\d+)\]/g, (_, number) => values[Number(number) - 1]!)
}

/** Names and link texts come out of strangers' emails and pages, so nothing but a short line gets through. */
function plain(text: string, longest: number): string {
  return findUrls(text).length ? '' : text.replace(/\s+/g, ' ').trim().slice(0, longest)
}
