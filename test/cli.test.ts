import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { newDeal, openDb, takeLock } from '../src/db.ts'
import { printable } from '../src/terminal.ts'

const CLI = join(import.meta.dirname, '../src/cli.ts')

describe('the command line', () => {
  let folder: string
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'haystack-'))
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  /** Runs a command in an empty folder of its own and types the given lines. */
  function haystack(args: string[], input = ''): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: folder, env: { PATH: process.env.PATH } })
      let output = ''
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk))
      child.on('close', (code) => resolve({ code, output }))
      child.stdin.end(input)
    })
  }

  const settledDeal = (partnerName: string, threadId = 't1') => ({
    ...newDeal({ threadId, threadUrl: 'https://mail.example/t1', partnerEmail: 'owen@opsnotes.example', subject: 'Swap?', mySite: 'https://acme.example' }, new Date()),
    partnerName, status: 'needs_you' as const, note: 'They ask something.',
  })

  test('init asks three questions and writes settings that are valid', async () => {
    const { code, output } = await haystack(['init'], 'Dana "D" Whitlock\nacme.example\nAcme makes invoices for small teams.\n')
    assert.equal(code, 0, output)
    assert.match(readFileSync(join(folder, 'haystack.yaml'), 'utf8'), /name: "Dana \\"D\\" Whitlock"\n[\s\S]*- url: "https:\/\/acme\.example"\n {4}about: "Acme makes invoices for small teams\."/)
    if (process.platform !== 'win32') assert.equal(statSync(join(folder, '.env')).mode & 0o777, 0o600)
    assert.equal((await haystack(['deals'])).output, 'No deals yet.\n', 'without the warnings of Node')
    assert.match((await haystack(['init'])).output, /already here/)
  })

  test('in a folder without settings it says so and leaves nothing behind', async () => {
    for (const command of [['deals'], ['run'], ['login', 'client.json'], ['check', 'acme.example']]) {
      const { code, output } = await haystack(command)
      assert.deepEqual([code, /There is no haystack\.yaml in .*, go to the folder with that file first\. If not, run: haystack init/.test(output)], [1, true], output)
    }
    assert.match((await haystack(['logout'])).output, /Nothing is stored here/)
    assert.deepEqual(readdirSync(folder), [])
  })

  test('nothing starts with the words of the example', async () => {
    assert.match((await haystack(['init'], '\n\n\n')).output, /1\. Fill in what you left out in haystack\.yaml\. Then put your keys into \.env/)
    const { code, output } = await haystack(['run'])
    assert.deepEqual([code, /still has the example in it/.test(output)], [1, true], output)
  })

  test('an option that promises not to write works or is refused', async () => {
    for (const command of [['run'], ['approve', '1'], ['scan']]) {
      const { code, output } = await haystack([...command, '--read-only'])
      assert.deepEqual([code, /--read-only belongs to "haystack login"/.test(output)], [1, true], output)
    }
    const { code, output } = await haystack(['--version'])
    assert.deepEqual([code, /There is no option "--version"\.\n\nhaystack finds/.test(output)], [1, true], output)
  })

  test('what it stores is for the owner only, and git never sees it', async () => {
    await haystack(['init'], 'Dana\nacme.example\nAcme makes invoices for small teams.\n')
    await haystack(['deals'])
    assert.equal(readFileSync(join(folder, '.haystack/.gitignore'), 'utf8'), '*\n')
    if (process.platform !== 'win32') assert.equal(statSync(join(folder, '.haystack')).mode & 0o777, 0o700)
  })

  test('a sign-in that may only read stops everything that writes', async () => {
    await haystack(['init'], 'Dana\nacme.example\nAcme makes invoices for small teams.\n')
    await haystack(['deals'])
    writeFileSync(join(folder, '.haystack/google.json'), JSON.stringify({ clientId: 'id', clientSecret: 'x', refreshToken: 'x', readOnly: true }))
    for (const command of [['run'], ['approve', '1'], ['skip', '1'], ['undo', '1'], ['share', '1'], ['watch']]) {
      const { code, output } = await haystack(command)
      assert.deepEqual([code, /You connected Gmail read only, so nothing can be written/.test(output)], [1, true], output)
    }
  })

  test('the demo plays a whole swap without an account', async () => {
    const { code, output } = await haystack(['demo'])
    assert.equal(code, 0, output)
    for (const moment of ['about gambling', 'made for selling links', 'Which sites can you place a link on?', 'Your link is up, thank you', '<a href="https://opsnotes.example/incident-runbook-template">a written plan</a>', 'seems to be gone']) assert.ok(output.includes(moment), moment)
    assert.deepEqual(readdirSync(folder), [])
  })

  test('two commands that change something never run at the same time', async () => {
    await haystack(['init'], 'Dana\nacme.example\nAcme makes invoices for small teams.\n')
    await haystack(['deals'])
    const lock = await takeLock(join(folder, '.haystack/lock.db'))
    for (const command of ['run', 'approve', 'skip', 'undo', 'share', 'logout']) assert.match((await haystack([command, '1'])).output, /Another haystack is at work in this folder/, command)
    assert.match((await haystack(['deals'])).output, /No deals yet/, 'looking is always fine')
    lock!.release()
    assert.match((await haystack(['skip', '1'])).output, /Not connected to Gmail yet/)
  })

  test('logout deletes everything after a yes, even when the settings are gone', async () => {
    await haystack(['init'], 'Dana\nacme.example\nAcme makes invoices for small teams.\n')
    await haystack(['deals'])
    rmSync(join(folder, 'haystack.yaml'))
    await haystack(['logout'], 'n\n')
    assert.ok(existsSync(join(folder, '.haystack')))
    assert.match((await haystack(['logout'], 'y\n')).output, /Done\./)
    assert.ok(!existsSync(join(folder, '.haystack')))
  })

  test('deals are listed by who has to act, and what strangers wrote cannot reach the terminal\'s controls', async () => {
    await haystack(['init'], 'Dana\nacme.example\nAcme makes invoices for small teams.\n')
    await haystack(['deals'])
    const db = await openDb(join(folder, '.haystack/deals.db'))
    db.addDeal(settledDeal('Owen\x1b]52;c;ZXZpbA==\x07\x1b[2K'))
    db.updateDeal(db.addDeal(settledDeal('Mia', 't2')).id, { status: 'closed', note: 'They said no.', draftId: 'd1' })
    db.updateDeal(db.addDeal(settledDeal('Kim', 't3')).id, { status: 'offered', note: 'Waiting in your drafts.', draftId: 'd2' })
    db.close()
    const { output } = await haystack(['deals'])
    assert.match(output, /Needs you\n {2}1 {2}Owen/)
    assert.match(output, /3 {2}Kim \(offered\)[\s\S]*Drafts waiting in Gmail: 1\. Filed: 0 junk, 0 not about swaps, 1 closed/)
    assert.doesNotMatch(output, /Mia/)
    assert.doesNotMatch(output, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/)
  })
})

test('printable keeps text in any language and drops what controls a terminal or turns text around', () => {
  assert.equal(printable('Zoë\tschrieb:\n„Schöne Grüße“ 相互リンク 👩‍💻'), 'Zoë\tschrieb:\n„Schöne Grüße“ 相互リンク 👩‍💻')
  assert.equal(printable('a\x1b[31mb\r\x07c\u009b2Jd\u202Emoc.elpmaxe\u2066e\u200F'), 'a[31mbc2Jdmoc.elpmaxee')
})
