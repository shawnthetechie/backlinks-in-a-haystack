import assert from 'node:assert/strict'
import childProcess, { type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import * as http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, mock, test, type TestContext } from 'node:test'
import { EventEmitter } from 'node:events'
import { accessTokens, signIn, SignInNeeded, signOut } from '../src/mail/login.ts'

const EVERYTHING = 'https://www.googleapis.com/auth/gmail.modify'
const READING = 'https://www.googleapis.com/auth/gmail.readonly'
const TOKENS = 'https://oauth2.googleapis.com/token'

describe('the sign-in', () => {
  const folder = mkdtempSync(join(tmpdir(), 'haystack-login-'))
  const client = join(folder, 'client.json')
  const saved = join(folder, 'google.json')

  before(() => {
    writeFileSync(client, JSON.stringify({ installed: { client_id: 'id', client_secret: 'geheim' } }))
    // Nobody wants a browser to open while tests run.
    mock.method(childProcess, 'spawn', () => Object.assign(new EventEmitter(), { unref: () => {} }) as ChildProcess)
    syncBuiltinESMExports()
  })
  after(() => {
    mock.restoreAll()
    syncBuiltinESMExports()
    rmSync(folder, { recursive: true })
  })

  /** Answers in Google's place and writes down the forms it gets. */
  function google(context: TestContext, answer: object, status = 200): { url: string; form: Record<string, string> }[] {
    const calls: { url: string; form: Record<string, string> }[] = []
    context.mock.restoreAll()
    context.mock.method(globalThis, 'fetch', async (url: string, { body }: RequestInit) => {
      calls.push({ url, form: Object.fromEntries(new URLSearchParams(String(body))) })
      return new Response(JSON.stringify(answer), { status })
    })
    return calls
  }

  const open = (path: string, base: string) => new Promise<number>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: new URL(base).port, path }, (response) => resolve(response.resume().statusCode!)).on('error', reject)
  })

  /** Plays the browser that comes back from Google. */
  async function login({ readOnly = false, file = client as string | undefined, comesBackWith = { code: 'good' } as Record<string, string> } = {}): Promise<URL> {
    let asked: URL | undefined
    await signIn(file, saved, readOnly, (line) => {
      asked = new URL(/https:\S+/.exec(line)![0])
      const [back, state] = [asked.searchParams.get('redirect_uri')!, asked.searchParams.get('state')!]
      void (async () => {
        const strangers = [`/?${new URLSearchParams({ state: 'wrong', code: 'evil' })}`, `/?${new URLSearchParams({ state })}`, '//', '/favicon.ico']
        for (const path of strangers) assert.equal(await open(path, back), 404, path)
        await open(`/?${new URLSearchParams({ state, ...comesBackWith })}`, back)
      })()
    })
    return asked!
  }

  test('trades the code for a lasting access, and keeps it where only the owner can read it', async (context) => {
    const calls = google(context, { refresh_token: 'lasting', scope: `openid ${EVERYTHING}` })
    const { searchParams } = await login()
    const [{ url, form } = { url: '', form: {} as Record<string, string> }] = calls
    assert.deepEqual([calls.length, url, form.code, form.client_secret, form.grant_type, form.redirect_uri], [1, TOKENS, 'good', 'geheim', 'authorization_code', searchParams.get('redirect_uri')])
    assert.equal(createHash('sha256').update(form.code_verifier!).digest('base64url'), searchParams.get('code_challenge'))
    assert.deepEqual([searchParams.get('scope'), searchParams.get('access_type')], [EVERYTHING, 'offline'])
    assert.deepEqual(JSON.parse(readFileSync(saved, 'utf8')), { clientId: 'id', clientSecret: 'geheim', refreshToken: 'lasting', readOnly: false })
    if (process.platform !== 'win32') assert.equal(statSync(saved).mode & 0o777, 0o600)
  })

  test('asks for less with --read-only, and needs the file from Google only once', async (context) => {
    google(context, { refresh_token: 'r2', scope: READING })
    assert.equal((await login({ readOnly: true, file: undefined })).searchParams.get('scope'), READING)
    assert.equal(accessTokens(saved).readOnly, true)
  })

  test('explains what went wrong', async (context) => {
    for (const [answer, problem] of [
      [{ refresh_token: 'r', scope: 'openid' }, /not ticked/],
      [{ refresh_token: 'r', scope: READING }, /not ticked/],
      [{ scope: EVERYTHING }, /lasting sign-in/],
    ] as const) {
      google(context, answer)
      await assert.rejects(login(), problem)
    }
    google(context, { error: 'invalid_client' }, 401)
    await assert.rejects(login(), /Download its JSON file again/)
    await assert.rejects(login({ comesBackWith: { error: 'access_denied' } }), /access was not allowed/)
    await assert.rejects(login({ comesBackWith: { error: 'something_new' } }), /something_new/)

    writeFileSync(join(folder, 'web.json'), '{"web":{"client_id":"x"}}')
    await assert.rejects(login({ file: join(folder, 'web.json') }), /Desktop app/)
    writeFileSync(join(folder, 'other.json'), '{"name":"x"}')
    await assert.rejects(login({ file: join(folder, 'other.json') }), /not the JSON file/)
  })

  test('renews the access before it ends, and says so when Google has ended it', async (context) => {
    let count = 0
    context.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ access_token: `t${++count}`, expires_in: 3600 })))
    const { token } = accessTokens(saved)
    assert.deepEqual([await token(), await token()], ['t1', 't1'])
    const { now } = Date
    context.mock.method(Date, 'now', () => now() + 3_590_000)
    assert.equal(await token(), 't2')
    google(context, { error: 'invalid_grant' }, 400)
    await assert.rejects(accessTokens(saved).token(), SignInNeeded)
    google(context, { error: 'invalid_client' }, 401)
    await assert.rejects(accessTokens(saved).token(), (error) => !(error instanceof SignInNeeded) && /Download its JSON file again/.test(String(error)))

    // A bad moment at Google is no reason to stop a run.
    const answers = [new Response('', { status: 503, headers: { 'retry-after': '0.01' } }), new Response('{"access_token":"t9","expires_in":3600}')]
    context.mock.method(globalThis, 'fetch', async () => answers.shift())
    assert.equal(await accessTokens(saved).token(), 't9')
  })

  test('gives the access back at logout, also when Google has already ended it', async (context) => {
    const copy = readFileSync(saved)
    for (const status of [200, 400]) {
      writeFileSync(saved, copy)
      const calls = google(context, {}, status)
      await signOut(saved)
      assert.deepEqual(calls, [{ url: 'https://oauth2.googleapis.com/revoke', form: { token: 'r2' } }])
      assert.throws(() => accessTokens(saved), SignInNeeded)
    }
    writeFileSync(saved, copy)
    google(context, {}, 403)
    await assert.rejects(signOut(saved))
    assert.equal(accessTokens(saved).readOnly, true, 'nothing is forgotten before Google has heard of it')
  })
})
