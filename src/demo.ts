import { run } from './run.ts'
import { addSite, article, createWorld } from './world.ts'

const CONFIG = `
me: { name: Dana }
my_sites:
  - url: https://harborlamp.example
    about: Harborlamp makes status pages for small software teams. Developers read its blog.
    link_targets: [https://harborlamp.example/blog/status-page-examples]
    cms: { type: wordpress, username: dana }
autopilot: { send_replies: true, edit_my_site: true }
`

const ON_CALL = 'https://harborlamp.example/blog/on-call-rotation'
const OWENS_PAGE = 'https://opsnotes.example/blog/incident-communication'

/** One swap from the first email to the day the partner's link disappears, with everything on autopilot. */
export async function runDemo(say: (line?: string) => void): Promise<void> {
  const world = await createWorld(CONFIG)
  const { tools, web, posts, publish, claude, written, lines } = world

  addSite(web, 'harborlamp.example', 'Harborlamp, status pages for small teams', {
    '/blog/status-page-examples': article('Twelve status page examples'),
    '/blog/on-call-rotation': article('On-call rotation for small teams'),
  })
  publish(ON_CALL, '<p>When something breaks at night, the person on call needs a written plan. Without one, everybody improvises, and the same mistakes come back a month later.</p>', 'On-call rotation for small teams')
  addSite(web, 'opsnotes.example', 'Ops Notes, a blog about running servers', {
    '/blog/incident-communication': article('How to talk to customers during an incident'),
    '/incident-runbook-template': article('An incident runbook template'),
  })
  addSite(web, 'buzzdaily.example', 'Buzz Daily News', { '/best-dog-food-2026': article('Best dog food 2026'), '/forex-for-beginners': article('Forex for beginners') })
  addSite(web, 'sportswire.example', 'Sportswire, sports news', { '/transfer-news': article('Transfer news') })
  web.set('https://luckyreels.example/bonus', article('The best online casino bonus'))
  claude.judge = {
    'opsnotes.example': { what_it_is: 'A blog about running servers, written by a team of three named engineers.' },
    'buzzdaily.example': { run_by: 'link_seller', evidence: 'dog food, forex and casino articles side by side, and no named authors' },
  }
  // Owen's readers get the status page examples, and his runbook template goes into the on-call article.
  claude.match = (articles, targets) => {
    const from = articles.findIndex(({ url }) => url === OWENS_PAGE || url === ON_CALL) + 1
    return from && targets.length ? { from, to: 1, anchor: 'status page examples' } : null
  }
  claude.place = (paragraphs) => ({ kind: 'link_words', paragraph: paragraphs[0]!.id, words: 'a written plan' })

  world.theyWrite('owen', 'Owen Brandt <owen@opsnotes.example>', 'Swap links?',
    'Hi Dana, would you like to swap links? You get one from https://opsnotes.example/blog/incident-communication, and we would like one to https://opsnotes.example/incident-runbook-template.',
    { partner_name: 'Owen', offered_sites: ['opsnotes.example'], link_to_owner: { page: OWENS_PAGE }, link_to_them: { target: 'https://opsnotes.example/incident-runbook-template', any_page_is_fine: true } })
  world.theyWrite('marta', 'Marta <marta@linkpals.example>', 'Link exchange opportunity', 'Hi there, would you be open to a link exchange? We work with several sites.', { partner_name: 'Marta' })
  world.theyWrite('kim', 'Kim <kim@outreach.example>', 'DR 71 link for you', 'We can give you a link from buzzdaily.example.', { partner_name: 'Kim', offered_sites: ['buzzdaily.example'] })
  world.theyWrite('claire', 'Claire <claire@orbit.example>', 'Partnership', 'You get a link from sportswire.example and we only need one to https://luckyreels.example/bonus.',
    { partner_name: 'Claire', offered_sites: ['sportswire.example'], link_to_them: { target: 'https://luckyreels.example/bonus', anchor: 'best casino bonus' } })
  world.theyWrite('renee', 'Renee <renee@clinic.example>', 'Link in alert emails broken since we moved to Exchange', 'The link in your alert emails opens a blank page.', { kind: 'other', summary: 'A customer reports a broken link in alert emails.' })

  const day = async (title: string) => {
    const before = written.length
    say(`\n── ${title} ${'─'.repeat(Math.max(0, 74 - title.length))}\n`)
    lines.length = 0
    await run(tools)
    say(lines.map((line) => `• ${line}`).join('\n'))
    for (const { to, text } of written.slice(before)) say(`\n  To: ${to}\n${text.split('\n').map((line) => `  │ ${line}`).join('\n')}`)
  }

  say('Everything here is invented: the emails, the websites and what Claude says about them. Nothing leaves\nyour computer. The rules, the letters and the edit are the ones a real run uses.\n\nThe autopilot is on here. In a real run it\'s off until you switch it on, and answers wait in your drafts.')
  await day('Day 1: five new emails')

  world.passDays(1)
  web.set(OWENS_PAGE, article('How to talk to customers during an incident', ['Look at <a href="https://harborlamp.example/blog/status-page-examples">good status pages</a> first.']))
  world.theyWrite('owen', 'Owen Brandt <owen@opsnotes.example>', 'Re: Swap links?', 'Hi Dana, done, your link is live!', { partner_name: 'Owen', answer: 'agrees', link_to_owner: { page: OWENS_PAGE, placed: true }, link_to_them: { target: 'https://opsnotes.example/incident-runbook-template' } })
  await day('Day 2: Owen says his link is up')
  say(`\n  Your post now reads:\n  │ ${posts.get(ON_CALL)}`)

  world.passDays(30)
  web.set(OWENS_PAGE, article('How to talk to customers during an incident'))
  await day("Day 32: the weekly check doesn't find Owen's link")
  world.passDays(2)
  await day('Day 34: it is still gone')
  say('\nTo try it on your own email: haystack init')
}
