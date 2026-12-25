import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { newDeal } from '../src/db.ts'
import { nextStep, type Step } from '../src/deal/next.ts'
import { article, createWorld } from '../src/world.ts'
import { mistakes, OWNER, type Sample, SAMPLES, threadOf } from './samples/samples.ts'

const CONFIG = `
me: { name: Dana Whitlock }
my_sites:
  - url: ${OWNER.mySite}
    about: ${OWNER.about}
    link_targets: [${OWNER.mySite}/blog/status-page-examples]
`
const SHEET = '"#",Website,DR\n1,opsweekly.example,57\n2,luckycasino.example,70\n'

/** What the tool would do about a sample in a web where every page exists and every site is fine. */
async function decide(sample: Sample): Promise<Step> {
  const { tools } = await createWorld(CONFIG)
  const thread = await threadOf(sample)
  tools.fetchPage = async (address) => {
    const { hostname, origin, pathname } = new URL(address)
    const page = { url: address, status: 200, headers: {}, truncated: false }
    if (hostname === 'docs.google.com') return { ...page, headers: { 'content-type': 'text/csv' }, body: SHEET }
    if (pathname === '/robots.txt' || pathname.startsWith('/wp-json')) return { ...page, status: 404, body: '' }
    if (pathname === '/sitemap.xml') return { ...page, body: `<urlset><url><loc>${origin}/blog/a-first-article</loc></url><url><loc>${origin}/blog/a-second-article</loc></url></urlset>` }
    return { ...page, body: article(`About ${pathname.split(/[/-]/).filter(Boolean).join(' ') || hostname}`) }
  }
  const { ask } = tools
  tools.ask = async (task, input) => (task.name === 'read_thread' ? task.schema.parse(sample.reading) : ask(task, input))
  const { from, subject } = thread.mails[0]!
  const deal = newDeal({ threadId: sample.id, threadUrl: '', partnerEmail: from.email, subject, mySite: OWNER.mySite }, tools.now())
  return nextStep(tools, { id: 0, ...deal }, thread)
}

describe('sample emails', () => {
  for (const sample of SAMPLES) {
    test(`Claude's recorded report on ${sample.id} is right`, () => assert.deepEqual(mistakes(sample.expect, sample.reading!), []))
    if (!sample.then) continue
    test(`and the tool would ${sample.then.replaceAll('_', ' ')}`, async () => {
      const step = await decide(sample)
      const decision = step.do === 'write' ? `write ${step.letter}` : step.do === 'settle' ? `settle ${step.status}` : step.do
      assert.ok(decision.startsWith(sample.then!), `${decision}: ${'note' in step ? step.note : ''}`)
    })
  }
})
