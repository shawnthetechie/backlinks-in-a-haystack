import { type Config, type FinderSettings, secret } from './config.ts'
import { callJson } from './http.ts'
import type { Preview } from './mail/index.ts'

/** Words that show up in link offers. Gmail finds an email that has any of them. */
const WORDS = [
  'backlink', 'backlinks', 'dofollow', 'do-follow', 'link exchange', 'exchange links', 'link swap', 'swap links', 'link building',
  'link collaboration', 'link partnership', 'link insertion', 'reciprocal link', '3-way link', 'three-way link', 'ABC exchange',
  'guest post', 'domain rating', 'domain authority', 'in return for a link', 'link back',
  'linktausch', 'intercambio de enlaces', 'échange de liens', 'troca de links', 'scambio link', 'linkruil', 'wymiana linków', '相互リンク',
]

/** Decides from the first lines whether an email is worth opening. */
export type Screen = (preview: Preview) => Promise<boolean>

/** Without a screen, Gmail's own search has to do the finding, and offers that avoid all the usual words are missed. */
export function searchFor({ search, finder }: Pick<Config, 'search' | 'finder'>, days: number): string {
  if (finder.type === 'jev') return `newer_than:${days}d -from:me -category:social -category:forums`
  return `newer_than:${days}d -from:me {${[...WORDS, ...search.extra_words].map((word) => `"${word.replaceAll('"', '')}"`).join(' ')}}`
}

const JEV = {
  typesafe: { url: 'https://api.typesafe.ai/v1/systemone', model: 'jev-1.16.0' },
  openrouter: { url: 'https://openrouter.ai/api/v1/decisions', model: 'typesafe/jev-1.16' },
}

/** Claude reads the whole email afterwards, so a wrong yes costs a cent and a wrong no costs a link. */
const WORTH_OPENING = 0.25

export function createScreen(settings: FinderSettings): Screen | null {
  if (settings.type !== 'jev') return null
  const { url, model } = JEV[settings.via]
  const key = secret(settings.key_env, 'Jev')
  return async ({ from, subject, snippet }) => {
    const { answers } = await callJson<{ answers: { link_offer?: { type: string; noul?: number } } }>('Jev', url, {
      repeatable: true,
      headers: { authorization: `Bearer ${key}` },
      json: {
        model,
        state: { from, subject, first_lines: snippet },
        questions: {
          link_offer: {
            type: 'noul',
            instructions: 'These are the first lines of an email to the owner of a website. Could the sender be after a link, a mention, an article or a collaboration between two websites?',
            criteria: {
              true: 'Someone writes about links, mentions, articles, partnerships or collaborations between websites, or praises an article of the owner before asking for something',
              false: 'Customers, newsletters, receipts, notifications, calendar mails and private mails',
            },
          },
        },
      },
    })
    // No clear answer counts as a yes, so that nothing is lost.
    return (answers.link_offer?.noul ?? 1) >= WORTH_OPENING
  }
}
