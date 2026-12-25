import type { Cms } from './cms/index.ts'
import type { MySite } from './config.ts'
import type { Screen } from './finder.ts'
import type { Mailbox } from './mail/index.ts'
import type { Channel } from './social.ts'
import type { VetTools } from './vet/index.ts'
import type { Post } from './web/posts.ts'

/** Everything the bot can touch. The demo and the tests hand in invented versions of the same things. */
export type Tools = VetTools & {
  mailbox: Mailbox
  screen: Screen | null
  /** Null for a site that only its owner can edit. */
  cmsFor: (site: MySite) => Cms | null
  channels: Channel[]
  log: (line: string) => void
  pause: (milliseconds: number) => Promise<void>
  /** Whether somebody sits at the terminal who can answer a question from Google. */
  isAttended: boolean
  /** Articles that were already opened in this run, by site. */
  articles: Map<string, Post[]>
}
