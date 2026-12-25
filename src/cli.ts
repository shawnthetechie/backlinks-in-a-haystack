#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspect, parseArgs, parseEnv } from 'node:util'
import type { Cms } from './cms/index.ts'
import { ghost } from './cms/ghost.ts'
import { github } from './cms/github.ts'
import { wordpress } from './cms/wordpress.ts'
import { approve, dealWithHistory, findDeal, listOfDeals, oneRun, recommend, showScan, skip, undo } from './commands.ts'
import { type Config, EXAMPLE, loadConfig, type MySite, secret } from './config.ts'
import { type Db, type Deal, openDb, takeLock } from './db.ts'
import type { Confirm } from './deal/place.ts'
import { createScreen } from './finder.ts'
import { createClaude, limited } from './llm/client.ts'
import { gmail } from './mail/gmail.ts'
import type { Mailbox } from './mail/index.ts'
import { accessTokens, signIn, SignInNeeded, signOut } from './mail/login.ts'
import { gmailTools } from './mail/mcp.ts'
import { type Outcome, run } from './run.ts'
import { createChannel } from './social.ts'
import { ask, askOwner, closeTerminal, printable, say, yes } from './terminal.ts'
import type { Tools } from './tools.ts'
import { describeReport, vetSites } from './vet/index.ts'
import { publicLookups } from './vet/lookups.ts'
import { createMetrics } from './vet/metrics.ts'
import { createFetcher } from './web/fetch.ts'
import { siteOf, toUrl } from './web/url.ts'

const HELP = `haystack finds the good link swap offers in your Gmail and does the work.

Set up
  init                  write haystack.yaml and .env into this folder
  login <client.json>   connect your Gmail. With --read-only it can only look
  logout                disconnect Gmail and delete everything stored here
  demo                  watch it work on invented emails, without any account

Every day
  scan                  show what a run would do with new emails, without doing it
  run                   read new offers and move every deal forward
  watch                 do a run every hour until you stop it
  deals [id]            list your deals, or show one with its history

Decide
  approve <id>          put your link up now
  skip <id>             leave this thread alone for good
  undo <id>             take your link down again, and leave the thread alone
  share <id>            recommend the partner's page in your channels
  check <site> ...      look at websites without any email`

const CONFIG = 'haystack.yaml'
const FOLDER = '.haystack'
const SIGN_IN = join(FOLDER, 'google.json')

/** The folder keeps the sign-in and what was in the emails, so it's for the owner only and git never sees it. */
function openFolder(): string {
  if (!existsSync(FOLDER)) {
    // It belongs next to the settings. Without any, this is the wrong place, and the error says so.
    loadConfig(CONFIG)
    mkdirSync(FOLDER, { mode: 0o700 })
    writeFileSync(join(FOLDER, '.gitignore'), '*\n')
  }
  return FOLDER
}

const openDeals = () => openDb(join(openFolder(), 'deals.db'))

/** Keeps other commands in this folder out while it works. Two at once could answer the same email twice. */
async function alone<T>(work: () => Promise<T>): Promise<T> {
  const lock = await takeLock(join(openFolder(), 'lock.db'))
  if (!lock) throw new Error('Another haystack is at work in this folder. Try again when it is done.')
  try {
    return await work()
  } finally {
    lock.release()
  }
}

/** A command that changes one deal. */
const onDeal = (work: (tools: Tools, deal: Deal, confirm: Confirm) => Promise<void>) => ([id]: string[]) => alone(async () => {
  const tools = await openTools()
  await work(tools, findDeal(tools.db, id), yes)
})

const commands: Record<string, (args: string[], options: { readOnly: boolean }) => Promise<void>> = {
  init, login, logout, demo, watch, check,
  scan: async () => showScan(await openTools({ readOnlyIsFine: true })),
  run: () => alone(async () => oneRun(await openTools())),
  deals: async ([id]) => {
    const db = await openDeals()
    say(id ? dealWithHistory(db, findDeal(db, id)) : listOfDeals(db))
  },
  approve: onDeal(approve),
  skip: onDeal(skip),
  undo: onDeal(undo),
  share: onDeal(recommend),
}

async function main(): Promise<void> {
  checkNode()
  const unknown = process.argv.slice(2).find((word) => word.startsWith('-') && !['--read-only', '--help', '-h'].includes(word))
  if (unknown) throw new Error(`There is no option "${unknown}".\n\n${HELP}`)
  const { positionals: [command, ...args], values } = parseArgs({
    allowPositionals: true,
    options: { 'read-only': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } },
  })
  if (!command || values.help) return say(HELP)
  const action = Object.hasOwn(commands, command) ? commands[command] : undefined
  if (!action) throw new Error(`There is no command "${command}".\n\n${HELP}`)
  if (values['read-only'] && command !== 'login') throw new Error('--read-only belongs to "haystack login". To look at your emails and change nothing, run: haystack scan')
  readKeys()
  await action(args, { readOnly: values['read-only'] })
}

/** What was set before the start counts more than the file. */
const setBefore = new Set(Object.keys(process.env))

function readKeys(): void {
  if (!existsSync('.env')) return
  for (const [name, value] of Object.entries(parseEnv(readFileSync('.env', 'utf8')))) if (!setBefore.has(name)) process.env[name] = value
}

// Set up

async function init(): Promise<void> {
  if (existsSync(CONFIG)) throw new Error(`${CONFIG} is already here.`)
  const answer = async (question: string, fallback: string) => (await ask(`${question}: `)) || fallback
  const name = await answer('Your name, the way you sign your emails', EXAMPLE.name)
  const url = await answer('Your website, such as https://acme.com', EXAMPLE.url)
  const about = await answer('What is it and who reads it, in a sentence', EXAMPLE.about)
  const template = readFileSync(join(import.meta.dirname, '../haystack.example.yaml'), 'utf8')
  writeFileSync(CONFIG, template
    .replace(/^ {2}name: .*$/m, () => `  name: ${JSON.stringify(name)}`)
    .replace(/^ {2}- url: .*$/m, () => `  - url: ${JSON.stringify(/^https?:/i.test(url) ? url : `https://${url}`)}`)
    .replace(/^ {4}about: .*$/m, () => `    about: ${JSON.stringify(about)}`))
  if (!existsSync('.env')) writeFileSync('.env', readFileSync(join(import.meta.dirname, '../.env.example'), 'utf8'), { mode: 0o600 })
  const isOpen = [name, url, about].some((given) => Object.values(EXAMPLE).includes(given))
  say(`\nWrote ${CONFIG} and .env. Next:\n  1. ${isOpen ? `Fill in what you left out in ${CONFIG}. Then put` : 'Put'} your keys into .env, and never commit that file\n  2. haystack login <client.json>   (the README shows where to get that file)\n  3. haystack scan`)
}

async function login([clientFile]: string[], { readOnly }: { readOnly: boolean }): Promise<void> {
  openFolder()
  await signIn(clientFile, SIGN_IN, readOnly, say)
  say(readOnly ? 'Connected, read only. Try: haystack scan' : 'Connected. Try: haystack scan')
}

async function logout(): Promise<void> {
  if (!existsSync(FOLDER)) return say('Nothing is stored here.')
  if (!(await alone(disconnect))) return
  // Only now, because Windows doesn't delete a folder whose lock is still held.
  rmSync(FOLDER, { recursive: true })
  say('Done. Drafts and "Haystack" labels in Gmail are still there, and so are haystack.yaml and .env.')
}

/** Returns whether the owner really wanted it. */
async function disconnect(): Promise<boolean> {
  const db = await openDeals()
  const edits = db.edits()
  db.close()
  if (edits.length) {
    say(`These links stay on your site, and after this the tool can no longer take them down:\n${edits.map(({ pageUrl, href, stillToDo }) => `  ${pageUrl} links to ${href}${stillToDo?.needsOwner ? ` (${stillToDo.note})` : ''}`).join('\n')}\n`)
  }
  if (!(await yes('Disconnect Gmail and delete all deals, reports and history stored here?'))) return false
  if (existsSync(SIGN_IN)) await signOut(SIGN_IN)
  return true
}

async function demo(): Promise<void> {
  const { runDemo } = await import('./demo.ts')
  await runDemo(say)
}

// Every day

async function watch(): Promise<void> {
  // A mistake in the settings should show up now and not in an hour.
  const { db } = await openTools()
  db.close()
  say('Doing a run every hour. Stop with Ctrl+C.')
  for (;;) {
    const time = new Date().toLocaleTimeString()
    try {
      const { deals } = await alone(oneRound)
      say(`${time}  ${deals.length ? `deals looked at: ${deals.length}` : 'nothing new'}`)
    } catch (error) {
      if (error instanceof SignInNeeded) throw error
      say(`${time}  ${(error as Error).message}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 3_600_000))
  }
}

/** Opens everything afresh, so that a changed setting or key counts from the next round on. */
async function oneRound(): Promise<Outcome> {
  readKeys()
  const tools = await openTools()
  try {
    return await run(tools)
  } finally {
    tools.db.close()
  }
}

async function check(names: string[]): Promise<void> {
  if (!names.length) throw new Error('Name at least one website: haystack check opsnotes.com')
  const typed = new Map(names.map((name) => {
    const site = siteOf(name)
    if (!site) throw new Error(`"${name}" is not the address of a website.`)
    return [site, toUrl(name)]
  }))
  const config = loadConfig(CONFIG)
  const tools = await everythingButGmail(config, await openDeals())
  const reports = await vetSites(tools, [...typed.keys()], config.my_sites[0]!, (site) => typed.get(site)!)
  const [mySite, another] = config.my_sites
  if (another) say(`Compared with ${mySite!.url}, the first of your sites:`)
  for (const report of reports) say(`${report.verdict.toUpperCase().padEnd(5)}  ${describeReport(report)}`)
}

// Putting the parts together

async function openTools({ readOnlyIsFine = false } = {}): Promise<Tools> {
  const config = loadConfig(CONFIG)
  const { token, readOnly } = accessTokens(SIGN_IN)
  if (readOnly && !readOnlyIsFine) throw new SignInNeeded('You connected Gmail read only, so nothing can be written. To change that, run: haystack login')
  const mailbox: Mailbox = gmail(gmailTools({ token, askOwner }))
  return { ...await everythingButGmail(config, await openDeals()), mailbox }
}

async function everythingButGmail(config: Config, db: Db): Promise<Omit<Tools, 'mailbox'>> {
  // Everything that needs a key is made right away, so that a missing one shows up now and not in the middle of a run.
  const now = () => new Date()
  const editors = new Map(config.my_sites.map((site) => [site.url, editorFor(site)]))
  return {
    config,
    db,
    ask: limited(createClaude(config.model), config.limits.questions_per_day, { db, now }),
    fetchPage: createFetcher(),
    lookups: publicLookups(FOLDER, say),
    metrics: createMetrics(config.metrics),
    screen: createScreen(config.finder),
    channels: config.social.map(createChannel),
    cmsFor: ({ url }) => editors.get(url) ?? null,
    articles: new Map(),
    now,
    pause: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    isAttended: process.stdin.isTTY,
    log: say,
  }
}

function editorFor({ url, cms }: MySite): Cms | null {
  switch (cms.type) {
    case 'manual': return null
    case 'wordpress': return wordpress({ siteUrl: url, username: cms.username, password: secret(cms.password_env, `editing ${url}`) })
    case 'ghost': return ghost({ adminUrl: cms.admin_url ?? url, key: secret(cms.key_env, `editing ${url}`) })
    case 'github': return github({ repo: cms.repo, path: cms.path, branch: cms.branch, pullRequest: cms.pull_request, token: secret(cms.token_env, `editing ${url}`) })
  }
}

function checkNode(): void {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 18)) throw new Error(`haystack needs Node.js 22.18 or newer, and this is ${process.versions.node}. Get it at https://nodejs.org`)
}

// Node 22 says on every start that its SQLite is experimental.
const { emitWarning } = process
process.emitWarning = ((warning: string | Error, ...rest: never[]) => {
  if (!String(warning).includes('SQLite')) emitWarning.call(process, warning, ...rest)
}) as typeof emitWarning

main().catch((error: Error) => {
  console.error(printable(process.env.HAYSTACK_DEBUG ? inspect(error) : error.message))
  process.exitCode = 1
}).finally(closeTerminal)
