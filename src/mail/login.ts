import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { callJson, callText, ServiceError } from '../http.ts'

/** Sign-in with the owner's own Google OAuth client, so no email ever passes through anybody else's app. */

type SignIn = { clientId: string; clientSecret: string; refreshToken: string; readOnly: boolean }

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth'
const EXCHANGE = 'https://oauth2.googleapis.com/token'
const SCOPES = {
  full: 'https://www.googleapis.com/auth/gmail.modify',
  readOnly: 'https://www.googleapis.com/auth/gmail.readonly',
}

const REASONS: Record<string, string> = {
  access_denied: 'The access was not allowed. If you did allow it, sign in with the same Google account that created the app.',
  admin_policy_enforced: 'Your Google Workspace admin blocks this. Ask them to allow the app.',
  org_internal: 'This app only works for people in the Workspace organization that created it.',
  invalid_client: 'Google does not know this client. Download its JSON file again.',
  client_user_mismatch: 'A "Personal" app only works for the Google account that created it. Sign in with that one.',
}

export class SignInNeeded extends Error {}

/** `clientFile` is the JSON file that Google offers when you create the OAuth client. Without it, the client of the last sign-in is used again. */
export async function signIn(clientFile: string | undefined, signInFile: string, readOnly: boolean, say: (line: string) => void): Promise<void> {
  const client = clientFile ? readClient(clientFile) : clientOf(readSignIn(signInFile))
  const verifier = randomBytes(48).toString('base64url')
  const state = randomBytes(16).toString('base64url')
  const scope = readOnly ? SCOPES.readOnly : SCOPES.full
  const { code, redirectUri } = await waitForBrowser(state, (redirect) => {
    const url = new URL(AUTHORIZE)
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: 'code',
      scope,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      access_type: 'offline',
      prompt: 'consent',
    }).toString()
    say(`Open this address in your browser and allow access to your Gmail:\n\n${url.href}\n`)
    openBrowser(url.href)
  })
  const answer = await callJson<{ refresh_token?: string; scope?: string }>('Google', EXCHANGE, {
    form: { client_id: client.id, client_secret: client.secret, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri },
  }).catch(explain)
  if (!answer.scope?.split(' ').includes(scope)) throw new Error('The box for Gmail was not ticked. Sign in again and tick it.')
  if (!answer.refresh_token) throw new Error('Google did not return a lasting sign-in. Remove the app at https://myaccount.google.com/connections and sign in again.')
  const saved: SignIn = { clientId: client.id, clientSecret: client.secret, refreshToken: answer.refresh_token, readOnly }
  writeFileSync(signInFile, JSON.stringify(saved), { mode: 0o600 })
}

const clientOf = ({ clientId, clientSecret }: SignIn) => ({ id: clientId, secret: clientSecret })

function readClient(file: string): { id: string; secret: string } {
  let json: { installed?: { client_id?: string; client_secret?: string }; web?: unknown }
  try {
    json = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`${file} could not be read: ${(error as Error).message}`)
  }
  if (json.web) throw new Error('This client is for a web app. Create one with the type "Desktop app" instead.')
  if (!json.installed?.client_id || !json.installed.client_secret) throw new Error(`${file} is not the JSON file of a Google OAuth client`)
  return { id: json.installed.client_id, secret: json.installed.client_secret }
}

function explain(error: unknown): never {
  const known = error instanceof ServiceError && Object.entries(REASONS).find(([code]) => error.body.includes(code))
  throw known ? new Error(known[1]) : error
}

function readSignIn(file: string): SignIn {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as SignIn
  } catch {
    throw new SignInNeeded('Not connected to Gmail yet. Run: haystack login client_secret_123.json\nThe README shows how to get that file from Google.')
  }
}

/** Hands out a valid access token, renewed when needed. */
export function accessTokens(signInFile: string): { token: () => Promise<string>; readOnly: boolean } {
  const saved = readSignIn(signInFile)
  let current: { value: string; expires: number } | null = null
  return {
    readOnly: saved.readOnly,
    async token() {
      if (current && current.expires > Date.now() + 60_000) return current.value
      const answer = await callJson<{ access_token: string; expires_in: number }>('Google', EXCHANGE, {
        repeatable: true,
        form: { client_id: saved.clientId, client_secret: saved.clientSecret, refresh_token: saved.refreshToken, grant_type: 'refresh_token' },
      }).catch((error) => {
        if (error instanceof ServiceError && error.body.includes('invalid_grant')) {
          throw new SignInNeeded('The Gmail sign-in has ended. Run: haystack login\nIf this happens every 7 days, your Google app is "External" and still in testing. Create it as "Personal" instead, as the README shows.')
        }
        return explain(error)
      })
      current = { value: answer.access_token, expires: Date.now() + answer.expires_in * 1000 }
      return current.value
    },
  }
}

export async function signOut(signInFile: string): Promise<void> {
  const { refreshToken } = readSignIn(signInFile)
  await callText('Google', 'https://oauth2.googleapis.com/revoke', { form: { token: refreshToken } }).catch((error) => {
    // Google answers 400 when the sign-in has already ended.
    if (!(error instanceof ServiceError && error.status === 400)) throw error
  })
  rmSync(signInFile)
}

/** Google sends the browser back to a page on this machine, which carries the code. */
function waitForBrowser(state: string, start: (redirectUri: string) => void): Promise<{ code: string; redirectUri: string }> {
  return new Promise((resolve, reject) => {
    let redirectUri = ''
    const server = http.createServer((request, response) => {
      const query = URL.parse(request.url ?? '/', 'http://127.0.0.1')?.searchParams
      const code = query?.get('code')
      const problem = query?.get('error')
      if (query?.get('state') !== state || (!code && !problem)) return void response.writeHead(404).end()
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
        .end(code ? 'Signed in. You can close this tab.' : 'Not signed in. The terminal says why.')
      clearTimeout(timer)
      server.close()
      if (code) resolve({ code, redirectUri })
      else reject(new Error(REASONS[problem!] ?? `Google stopped the sign-in: ${problem}`))
    })
    const timer = setTimeout(() => {
      server.close()
      reject(new Error('Nobody finished the sign-in within 5 minutes'))
    }, 300_000)
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      start(redirectUri)
    })
  })
}

function openBrowser(url: string): void {
  const [command, ...args] = process.platform === 'darwin' ? ['open', url]
    : process.platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url]
      : ['xdg-open', url]
  // The address is on screen as well, so it doesn't matter when there is no browser to open.
  spawn(command!, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}
