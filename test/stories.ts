import assert from 'node:assert/strict'
import type { Deal } from '../src/db.ts'
import { run } from '../src/run.ts'
import { addSite, article, createWorld, type ReadingChanges, type World } from '../src/world.ts'

/** The people and pages in the stories of flow.test.ts and rules.test.ts. Dana owns harborlamp.example, and Owen writes. */

export const MY_SITE = `
me: { name: Dana }
my_sites:
  - url: https://harborlamp.example
    about: Harborlamp makes status pages for small software teams.
    link_targets: [https://harborlamp.example/blog/status-page-examples]
    cms: { type: CMS }
`
export const AUTOPILOT = 'autopilot: { send_replies: true, edit_my_site: true }\n'
export const MY_TARGET = 'https://harborlamp.example/blog/status-page-examples'
export const MY_PAGE = 'https://harborlamp.example/blog/on-call-rotation'
export const MY_SECOND_PAGE = 'https://harborlamp.example/blog/postmortem-guide'
export const THEIR_PAGE = 'https://opsnotes.example/blog/incident-communication'
export const THEIR_TARGET = 'https://opsnotes.example/runbook-template'
export const POST = '<p>The person on call needs a plan. Without one, everybody improvises at three in the morning.</p>\n<p>Write down who does what.</p>'
export const OWEN = 'Owen Brandt <owen@opsnotes.example>'

/** `second` gives Dana another article with room for a link. */
export async function world(settings = '', { cms = 'wordpress, username: dana', second = false, ...options }: { cms?: string; second?: boolean } & Parameters<typeof createWorld>[1] = {}): Promise<World> {
  const made = await createWorld(MY_SITE.replace('CMS', cms) + settings, options)
  addSite(made.web, 'harborlamp.example', 'Harborlamp', { '/blog/status-page-examples': article('Status page examples'), '/blog/on-call-rotation': article('On-call rotation') })
  addSite(made.web, 'opsnotes.example', 'Ops Notes', { '/blog/incident-communication': article('Talking to customers during an incident'), '/runbook-template': article('Runbook template') })
  made.publish(MY_PAGE, POST, 'On-call rotation')
  if (second) {
    made.web.set('https://harborlamp.example/sitemap.xml', `<urlset>${[MY_TARGET, MY_PAGE, MY_SECOND_PAGE].map((page) => `<url><loc>${page}</loc></url>`).join('')}</urlset>`)
    made.publish(MY_SECOND_PAGE, '<p>A good postmortem names no culprits. It says what happened, what it cost, and what changes now.</p>', 'Postmortem guide')
  }
  made.claude.match = (articles, targets) => {
    const from = articles.findIndex(({ url }) => url === MY_PAGE || url === MY_SECOND_PAGE || !url.includes('harborlamp')) + 1
    return from && targets.length ? { from, to: 1, anchor: 'status page examples' } : null
  }
  return made
}

export const NO_SITES: ReadingChanges = { partner_name: 'Owen' }
export const SITE_ONLY: ReadingChanges = { partner_name: 'Owen', offered_sites: ['opsnotes.example'] }
export const FULL: ReadingChanges = { ...SITE_ONLY, link_to_owner: { page: THEIR_PAGE }, link_to_them: { target: THEIR_TARGET, any_page_is_fine: true } }
export const FULL_TEXT = `You get a link from ${THEIR_PAGE} and we would like one to ${THEIR_TARGET}.`

export const owenWrites = (made: World, text: string, says: ReadingChanges, thread = 'owen') => made.theyWrite(thread, OWEN, 'Swap links?', text, says)
export const theirLinkGoesDown = ({ web }: World) => web.set(THEIR_PAGE, article('Talking to customers during an incident'))
export const theirLinkGoesUp = ({ web }: World, attributes = '') => web.set(THEIR_PAGE, article('Talking to customers during an incident', [`See <a href="${MY_TARGET}"${attributes}>good status pages</a>.`]))
export const theDeal = ({ db }: World, id = 1): Deal => db.deal(id)!
/** The names of the letters in the first deal, in order. */
export const letters = ({ db }: World, kind = 'sent') => db.events(1).filter((event) => event.kind === kind).map(({ detail }) => detail)

/** A deal in which everything is agreed and their link comes next. */
export async function agreedWorld(settings = AUTOPILOT, options = {}): Promise<World> {
  const made = await world(settings, options)
  owenWrites(made, FULL_TEXT, FULL)
  await run(made.tools)
  if (made.drafts.size) {
    made.ownerSendsDraft('owen')
    await run(made.tools)
  }
  assert.equal(theDeal(made).status, 'waiting_for_their_link')
  return made
}

export async function liveWorld(settings = AUTOPILOT, options = {}): Promise<World> {
  const made = await agreedWorld(settings, options)
  theirLinkGoesUp(made)
  made.passDays(1)
  await run(made.tools)
  assert.equal(theDeal(made).status, 'live')
  return made
}
