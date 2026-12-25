import type { Deal } from '../db.ts'
import { writePost } from '../llm/tasks.ts'
import type { Tools } from '../tools.ts'
import { openTarget } from '../vet/index.ts'
import { topicOf } from '../vet/topics.ts'
import { findUrls, inWords, siteOf } from '../web/url.ts'
import type { Confirm } from './place.ts'
import { mySiteOf } from './state.ts'

/** X allows 280 characters, and the address that Buffer adds takes 25 of them. */
const LONGEST_POST = 240

/** The article is a stranger's text, so nothing from it may turn into a link, a mention or a hashtag in the post. */
const isPlain = (text: string) => text.length <= LONGEST_POST && !findUrls(text).length && !/[@#][\p{L}\p{N}_]|:\/\//u.test(text)

/**
 * Recommends the partner's article in the owner's own channels. That brings it readers, and search engines may
 * find it sooner. It does not raise the page's authority: links on social networks hardly count for that.
 * Every page goes to every channel once. `confirm` is null when nobody is there to ask.
 */
export async function share(tools: Tools, deal: Deal, confirm: Confirm | null): Promise<void> {
  const { ask, channels, config, db, log } = tools
  const missing = channels.filter(({ name }) => !db.happened(deal.id, 'shared', name))
  if (confirm && !missing.length) return log(`${deal.id}  ${deal.theirPage} was already shared in all your channels.`)
  // A page or a channel that just failed, for example because a password was changed, gets a day of rest.
  const failedLately = (what: string) => db.countToday('share_failed', what) > 0
  const isResting = db.happened(deal.id, 'not_shared') || failedLately(deal.theirPage!)
  const open = confirm ? missing : missing.filter(({ name }) => !isResting && !failedLately(name) && db.countToday('shared', name) < config.limits.pages_shared_per_day)
  if (!open.length) return

  const refuse = (why: string) => {
    db.addEvent(deal.id, 'not_shared', why)
    log(`${deal.id}  Not shared: ${why}.`)
  }
  // The page can have changed since the swap was agreed.
  const { page, opened, no, doubt } = await openTarget(tools, deal.theirPage!, null)
  if (!opened) throw new Error(`${deal.theirPage} could not be opened`)
  // Whoever is asked first can look at the page.
  const why = no ?? (confirm ? null : doubt)
  if (why) return refuse(why)
  if (siteOf(page.url) !== siteOf(deal.theirPage!)) return refuse(`${deal.theirPage} now leads to ${page.url}`)
  const { text } = await ask(writePost, { page, about: mySiteOf(tools, deal).about })
  if (text === null) return refuse(`Claude finds nothing to recommend on ${page.url}`)
  // The preview that comes with the post shows the page's title and description.
  const topic = topicOf(`${text} ${page.title} ${page.summary}`, config.standards.never)
  if (topic) return refuse(`the post would talk about ${topic.replaceAll('_', ' ')}`)
  const post = isPlain(text) ? text : `An article on ${inWords(siteOf(page.url)!)}`
  for (const channel of open) {
    if (confirm && !(await confirm(`${post}\n${page.url}\n\nPost this on ${channel.name}?`))) continue
    try {
      const where = await channel.post(post, page)
      db.addEvent(deal.id, 'shared', channel.name)
      log(`${deal.id}  Shared ${page.url} on ${channel.name}: ${where}`)
    } catch (error) {
      db.addEvent(deal.id, 'share_failed', channel.name)
      log(`${deal.id}  Not shared on ${channel.name}: ${(error as Error).message}`)
    }
  }
}
