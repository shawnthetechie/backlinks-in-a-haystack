import { CannotEdit, type PostSource, type StillToDo } from '../cms/index.ts'
import { CannotInsert, type Change, type Edit, insertLink, linksTo, paragraphsOf, shownOn, undoChange } from '../cms/insert.ts'
import type { Deal, DealChanges, SiteEdit } from '../db.ts'
import { type Placement, placeLink } from '../llm/tasks.ts'
import type { Thread } from '../mail/index.ts'
import type { Tools } from '../tools.ts'
import { openTarget, type Target, vetTargetSite } from '../vet/index.ts'
import { topicOf } from '../vet/topics.ts'
import { checkLink } from '../web/linkcheck.ts'
import { openPage } from '../web/posts.ts'
import { siteOf } from '../web/url.ts'
import { openQuestions } from './consent.ts'
import { allDoubts, ifThatsFine, myLinkStands, sentences } from './notes.ts'
import { flawsOf, inDays, isMyLinkUp, myLink, mySiteOf, theirLink } from './state.ts'
import { file, tell } from './tell.ts'

/** Puts the owner's link up and takes it down again. Every change to the owner's site goes through this file. */

/** Asks the owner a yes or no question. */
export type Confirm = (question: string) => Promise<boolean>

/** Puts the owner's link up, or finds that it already is, and tells the partner. `confirm` is null when nobody is there to ask. */
export async function place(tools: Tools, deal: Deal, thread: Thread, confirm: Confirm | null): Promise<Deal> {
  const { config, db } = tools
  const mine = await myLink(tools, deal)
  // Blogs mark what readers leave under a post as "ugc", and that can be a comment of the partner's. The post itself tells.
  const isReaders = mine.problems.includes('marked ugc') && !!tools.cmsFor(mySiteOf(tools, deal))
  const isUp = (mine.state === 'live' && !isReaders) || (mine.state === 'unknown' && !!(await confirm?.(`${mine.detail}. Is your link already there?`)))

  const theirs = await theirLink(tools, deal)
  const flaws = flawsOf(tools, theirs)
  let theirsIsUp = theirs.state === 'live'
  if (theirs.state === 'unknown') {
    // A page that can't be opened right now doesn't undo what was seen there before.
    theirsIsUp = !!deal.theirLinkSeen || !!(await confirm?.(`${theirs.detail}. Can you see their link there?`))
  } else if (theirs.other && confirm) {
    if (!(await confirm(`Their page links to ${theirs.other} instead of ${deal.myTarget}. Is that fine with you?`))) return deal
    deal = db.updateDeal(deal.id, { myTarget: theirs.other })
    theirsIsUp = true
  } else if (!isUp && deal.theirLinkSeen && theirs.state === 'missing') {
    const news = `Their link was up and is gone again: ${theirs.detail}.`
    if (!confirm) return file(tools, deal, { status: 'waiting_for_their_link', note: sentences(news, myLinkStands(tools, deal)), checkAfter: inDays(tools, 0.5) })
    if (!(await confirm(`${news}\n\nGo on anyway?`))) return deal
  } else if (!isUp && confirm && theirs.state === 'missing' && config.swap.who_goes_first === 'them') {
    if (!(await confirm(`Their link isn't there yet: ${theirs.detail}.\n\nPut yours up first?`))) return deal
  } else if (!isUp && flaws.length) {
    const news = `Their link is up, but: ${flaws.join(', ')}.`
    if (!confirm) return file(tools, deal, { status: 'needs_you', note: sentences(news, ifThatsFine(deal)) })
    // Whoever read that in the note has decided with it in mind.
    if (!deal.note.includes(news) && !(await confirm(`${news}\n\nIs that fine with you?`))) return deal
  }
  if (theirsIsUp && !deal.theirLinkSeen) deal = db.updateDeal(deal.id, { theirLinkSeen: tools.now().toISOString() })

  if (!isUp) {
    const left = await putLinkUp(tools, deal, thread, confirm)
    if (left) return file(tools, deal, { ...left, checkAfter: inDays(tools, 0) })
  }
  db.addAgreement(deal.id)
  if (!isMyLinkUp(tools, deal)) db.addEvent(deal.id, 'placed', deal.myPage!)
  if (confirm) {
    // Whoever runs "approve" has looked at everything that was open.
    db.addEvent(deal.id, 'approved', '')
    deal = db.updateDeal(deal.id, { doubt: null })
  }
  const letter = theirsIsUp ? 'placed' : 'your_turn'
  const isTold = db.happened(deal.id, 'sent', letter) + db.happened(deal.id, 'drafted', letter) > 0
  const { draft, where, sent } = isTold ? { draft: {}, where: '' } : await tell(tools, deal, thread, letter)
  return file(tools, deal, {
    ...draft,
    status: theirsIsUp ? 'live' : 'waiting_for_their_link',
    note: sentences(`Your link is up on ${deal.myPage}.`, theirsIsUp ? 'Theirs is up as well.' : 'Now it is their turn.', where),
    misses: 0,
    outages: 0,
    checkAfter: inDays(tools, theirsIsUp ? 7 : 0.5),
  }, sent)
}

/** Where the deal stands when the link isn't public yet, and what is left to do. */
type Left = Pick<DealChanges, 'status' | 'note' | 'doubt'>

/** Null when the link is public. */
async function putLinkUp(tools: Tools, deal: Deal, thread: Thread, confirm: Confirm | null): Promise<Left | null> {
  const { config, db, now } = tools
  const { myPage, theirTarget, theirAnchor } = deal as Deal & { myPage: string; theirTarget: string }
  const mySite = mySiteOf(tools, deal)
  const cms = tools.cmsFor(mySite)
  const unchanged: Left = { status: deal.status, note: deal.note }
  const forOwner = (note: string): Left => ({ status: 'ready_to_place', note })
  const byHand = (...why: (string | null)[]): Left => forOwner(sentences(
    ...why,
    `Please add a link to ${theirTarget} on ${myPage} yourself.`,
    config.swap.link_rel && `Mark it with rel="${config.swap.link_rel}".`,
    theirAnchor && `They suggest the words "${theirAnchor}".`,
    "The tool notices when it's there.",
  ))
  /** What doesn't work once would fail again every hour, so it's only tried again when the owner says so. */
  const tried = `Link to ${theirTarget} on ${myPage}: `
  const giveUp = (why: string): Left => {
    db.addEvent(deal.id, 'not_placed', tried + why)
    return byHand(why)
  }

  const [earlier] = db.edits(deal.id)
  if (earlier?.stillToDo && !confirm) {
    if (earlier.stillToDo.needsOwner) return forOwner(earlier.stillToDo.note)
    const isLate = now().getTime() - new Date(earlier.createdAt).getTime() > 2 * 86_400_000
    return isLate ? forOwner(notBuilt(earlier)) : { status: 'waiting_for_my_link', note: earlier.stillToDo.note }
  }

  // Weeks can have passed since the page was looked at, and a harmless page can become a casino in a minute.
  const target = await openTarget(tools, theirTarget, theirAnchor)
  const no = target.no ?? (await vetTargetSite(tools, target, siteOf(theirTarget)!, mySite)).no
  if (no) return { status: 'needs_you', note: `Your link did not go up, because something is wrong with the page they want linked. ${no}.`, doubt: allDoubts(deal.doubt, no) }
  if (!target.opened && !(await confirm?.(`${theirTarget} can't be opened. Link to it anyway?`))) return forOwner(`${theirTarget} can't be opened right now, so your link has to wait.`)

  if (!cms) return byHand("It's time for your link.", deal.doubt)
  if (!confirm) {
    const isAutomatic = config.autopilot.edit_my_site
    const open = isAutomatic ? sentences(...openQuestions(tools, deal, thread)) : deal.doubt
    if (!isAutomatic || open) return forOwner(sentences(`It's time for your link on ${myPage}.`, open, `To see the change and put it up, run: haystack approve ${deal.id}`))
    const lastTry = db.lastOf(deal.id, 'not_placed')?.detail
    if (lastTry?.startsWith(tried)) return byHand(lastTry.slice(tried.length))
  }

  let source: PostSource
  try {
    source = await cms.load(myPage, earlier?.postId)
  } catch (error) {
    if (error instanceof CannotEdit) return byHand(error.message)
    throw error
  }
  if (linksTo(source, theirTarget)) {
    if (earlier?.state === 'saving') db.markSaved(earlier.id, null)
    if (await showsUp(tools, myPage, theirTarget)) return null
    return forOwner(earlier ? notBuilt(earlier) : `The link to ${theirTarget} is already in the post, but ${myPage} doesn't show it. Has the post been published?`)
  }
  if (earlier) {
    // A change that never arrived is simply made again. One that did arrive was taken out by somebody, or still waits.
    if (earlier.state === 'saved') {
      const what = earlier.stillToDo ? `The change from ${localDay(earlier.createdAt)} is not in the post yet. If it's sitting in a pull request, merge that instead.` : `Somebody took your link out of ${myPage}.`
      if (!confirm) return { status: 'needs_you', note: `${what} To put it back, run: haystack approve ${deal.id}`, doubt: allDoubts(deal.doubt, what) }
      if (!(await confirm(`${what}\n\nMake a new change?`))) return unchanged
    }
    db.dropEdit(earlier.id)
  }

  const plan = await planEdit(tools, deal, source, target)
  if ('problem' in plan) return giveUp(plan.problem)
  if (confirm && !(await confirm(`${plan.description}\n\nPut it up?`))) return unchanged
  const editId = db.addEdit({ dealId: deal.id, pageUrl: myPage, postId: source.id, format: source.format, change: plan.change, href: theirTarget })
  let stillToDo: StillToDo | null = null
  try {
    stillToDo = await cms.save(source, plan.raw, `Add a link to ${siteOf(theirTarget)}`)
  } catch (error) {
    // An answer can get lost after the change was saved, so the post itself has the last word.
    const isInPost = linksTo(await cms.load(myPage, source.id), theirTarget)
    if (!isInPost) db.dropEdit(editId)
    if (!isInPost && error instanceof CannotEdit) return giveUp(error.message)
    if (!isInPost) throw error
    db.markSaved(editId, null)
    if (error instanceof CannotEdit) return { status: 'needs_you', note: sentences(error.message, `If all is well, run: haystack approve ${deal.id}`), doubt: allDoubts(deal.doubt, error.message) }
  }
  db.markSaved(editId, stillToDo)
  if (stillToDo) return { status: stillToDo.needsOwner ? 'ready_to_place' : 'waiting_for_my_link', note: stillToDo.note }
  if (await showsUp(tools, myPage, theirTarget)) return null
  // Page builders keep their own copy of the text and ignore the one that was changed.
  await takeBack(tools, deal)
  return giveUp("The change was saved, but the page didn't show it, so it was taken back.")
}

const localDay = (at: string) => new Date(at).toLocaleDateString('sv-SE')

const notBuilt = ({ pageUrl, createdAt }: SiteEdit) => `The link was saved on ${localDay(createdAt)}, but ${pageUrl} still doesn't show it. Has your site been built and published since?`

type Plan = { raw: string; change: Change; description: string }

async function planEdit(tools: Tools, deal: Deal, source: PostSource, { page: target }: Target): Promise<Plan | { problem: string }> {
  const { ask, config, fetchPage } = tools
  const page = await openPage(fetchPage, deal.myPage!)
  const title = page?.post.title ?? ''
  const all = paragraphsOf(source.format, source.raw)
  // A page without text can't be compared. Otherwise readers have to see what is about to change.
  const paragraphs = page && page.facts.text.length > 200 ? shownOn(page.facts.text, all) : all
  if (!paragraphs.length) return { problem: all.length ? `${deal.myPage} shows a different text than its editor, so nothing was changed.` : 'The post has no plain paragraph that could take a link.' }
  for (let attempt = 1, problem: string | null = null; attempt <= 3; attempt++) {
    const { place }: Placement = await ask(placeLink, { title, paragraphs, target, wish: deal.theirAnchor, problem })
    if (place.kind === 'no_good_place') break
    const paragraph = paragraphs.find(({ id }) => id === place.paragraph)
    if (!paragraph) {
      problem = `There is no paragraph ${place.paragraph}`
      continue
    }
    // A stranger's page had a say in the new sentence.
    if (place.kind === 'add_sentence' && topicOf(place.before + place.anchor + place.after, config.standards.never)) {
      problem = 'The new sentence touches a topic that the owner wants nothing to do with'
      continue
    }
    try {
      const { raw, change } = insertLink(source.format, source.raw, place, deal.theirTarget!, config.swap.link_rel)
      return { raw, change, description: describeEdit(place, paragraph.text, deal) }
    } catch (error) {
      if (!(error instanceof CannotInsert)) throw error
      problem = error.message
    }
  }
  return { problem: 'No sentence on the page suits the link.' }
}

function describeEdit(edit: Edit, paragraph: string, { myPage, theirTarget }: Deal): string {
  return edit.kind === 'link_words'
    ? `On ${myPage}, the words "${edit.words}" become a link to ${theirTarget}:\n\n  ${paragraph}`
    : `On ${myPage}, this sentence is added:\n\n  ${`${edit.before}${edit.anchor}${edit.after}`.trim()}\n\nThe words "${edit.anchor}" link to ${theirTarget}. The sentence comes after:\n\n  ${paragraph}`
}

/** Looks at the public page. Caches may need a moment. */
async function showsUp({ fetchPage, pause }: Tools, page: string, target: string): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    for (const address of [page, pastCaches(page)]) {
      // A page that can't be opened proves nothing. The CMS has accepted the change, so that has to do.
      if ((await checkLink(fetchPage, address, target)).state !== 'missing') return true
    }
    await pause(3000)
  }
  return false
}

/** A made-up query gets around most caches. */
function pastCaches(page: string): string {
  const url = new URL(page)
  url.searchParams.set('haystack', crypto.randomUUID().slice(0, 8))
  return url.href
}

/** Takes the owner's link out again. Everything else in the post stays as it is now. Returns what else the owner should know. */
export async function takeBack(tools: Tools, deal: Deal): Promise<string[]> {
  const { db, fetchPage } = tools
  const left: string[] = []
  for (const edit of db.edits(deal.id)) {
    const cms = tools.cmsFor(mySiteOf(tools, deal))
    if (!cms) throw new CannotEdit(`The config has no way to edit ${deal.mySite} any more`)
    const source = await cms.load(edit.pageUrl, edit.postId).catch(async (error) => {
      if (!(error instanceof CannotEdit) || (await checkLink(fetchPage, pastCaches(edit.pageUrl), edit.href)).state !== 'missing') throw error
      left.push(`There is no post at ${edit.pageUrl} any more. If it has a new address, take the link out there.`)
      return null
    })
    if (!source) {
      // The link went away with its post.
    } else if (linksTo(source, edit.href)) {
      const stillToDo = await cms.save(source, withoutLink(source, edit), `Remove the link to ${siteOf(edit.href)}`)
      if (stillToDo) left.push(stillToDo.note)
    } else if ((await checkLink(fetchPage, pastCaches(edit.pageUrl), edit.href)).state === 'live') {
      throw new CannotEdit(`${edit.pageUrl} still shows the link to ${edit.href}, but it is no longer in the post the way it was added. Please take it out yourself and then run this again`)
    } else {
      left.push(`The link was not in ${edit.pageUrl} any more.${edit.stillToDo?.needsOwner ? ' If its pull request is still open, close it.' : ''}`)
    }
    db.markUndone(edit.id)
    db.addEvent(deal.id, 'undone', edit.pageUrl)
  }
  if (isMyLinkUp(tools, deal)) {
    if ((await checkLink(fetchPage, pastCaches(deal.myPage!), deal.theirTarget!)).state !== 'missing') {
      throw new CannotEdit(`You added the link on ${deal.myPage} yourself, so please take it out yourself and then run this again`)
    }
    db.addEvent(deal.id, 'undone', deal.myPage!)
  }
  return left
}

function withoutLink({ format, raw }: PostSource, { change, href, pageUrl }: SiteEdit): string {
  try {
    return undoChange(format, raw, change)
  } catch (error) {
    if (!(error instanceof CannotInsert)) throw error
    throw new CannotEdit(`The words around the link to ${href} have been edited since, so nothing was changed. Please take it out of ${pageUrl} yourself and then run this again`)
  }
}
