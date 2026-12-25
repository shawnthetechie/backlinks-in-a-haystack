import * as dns from 'node:dns'
import * as http from 'node:http'
import * as https from 'node:https'
import * as net from 'node:net'
import * as os from 'node:os'
import type { Readable } from 'node:stream'
import * as zlib from 'node:zlib'
import { readHtml } from './html.ts'

/** Strangers choose most of the addresses this file opens, so it only ever connects to the public internet. */

export type Page = {
  /** The final address, after redirects. */
  url: string
  status: number
  headers: Record<string, string>
  body: string
  /** True when the page was larger than the limit and only its start was read. */
  truncated: boolean
}

type FetchOptions = { maxBytes?: number; accept?: string }
export type FetchPage = (url: string, options?: FetchOptions) => Promise<Page>

export class RefusedAddress extends Error {}

const USER_AGENT = 'Mozilla/5.0 (compatible; BacklinksInAHaystack/0.1)'
const TIMEOUT_MS = 20_000
const MAX_BYTES = 4_000_000
const MAX_REDIRECTS = 5
const PAUSE_PER_HOST_MS = 400

const notPublic = new net.BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) notPublic.addSubnet(address, bits, 'ipv4')
for (const [address, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) notPublic.addSubnet(address, bits, 'ipv6')
const globalIpv6 = new net.BlockList()
globalIpv6.addSubnet('2000::', 3, 'ipv6')

export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !notPublic.check(address, 'ipv4') && !isAtHome(address, 'ipv4')
  if (net.isIPv6(address)) return globalIpv6.check(address, 'ipv6') && !notPublic.check(address, 'ipv6') && !isAtHome(address, 'ipv6')
  return false
}

/** With IPv6, the router and the printer have public addresses as well, in the same network as this computer. Networks change, so it asks each time. */
function isAtHome(address: string, family: net.IPVersion): boolean {
  const home = new net.BlockList()
  for (const own of Object.values(os.networkInterfaces()).flatMap((addresses) => addresses ?? [])) {
    // One list for both kinds would go wrong, for "::/64" also covers every IPv4 address.
    if (own.family.toLowerCase() !== family) continue
    if (own.family === 'IPv6') home.addSubnet(own.address, 64, 'ipv6')
    else home.addAddress(own.address, 'ipv4')
  }
  return home.check(address, family)
}

/**
 * Resolves a name and hands the socket only public addresses. The check happens on the address that is
 * really connected to, so a name that changes its answer between check and use gains nothing.
 */
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return callback(error, '', 0)
    // Networks without IPv4 add addresses of this kind to every name.
    const real = found.filter(({ address }) => !address.startsWith('64:ff9b:'))
    const [first] = real
    // A router or a printer can have a public address besides its private one.
    if (!first || !real.every(({ address }) => isPublicAddress(address))) return callback(new RefusedAddress(`${hostname} is not on the public internet`), '', 0)
    if (options.all) callback(null, real)
    else callback(null, first.address, first.family)
  })
}

/** `allowPrivate` exists for the tests, which run against a server on this machine. */
export function createFetcher({ allowPrivate = false } = {}): FetchPage {
  const nextTurn = new Map<string, number>()

  async function waitForTurn(host: string): Promise<void> {
    const now = Date.now()
    const turn = Math.max(now, nextTurn.get(host) ?? 0)
    nextTurn.set(host, turn + PAUSE_PER_HOST_MS)
    if (turn > now) await new Promise((resolve) => setTimeout(resolve, turn - now))
  }

  return async function fetchPage(address, options = {}) {
    let url = new URL(address)
    const deadline = AbortSignal.timeout(TIMEOUT_MS)
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!allowPrivate) refuseUnsafe(url)
      await waitForTurn(url.host)
      const page = await get(url, options, deadline, allowPrivate)
      const next = nextAddress(page)
      if (!next) return page
      url = next
    }
    throw new Error(`${address} redirects too many times`)
  }
}

/** Where an answer sends its reader. Instead of a proper redirect, some sites move a page with a note inside it. */
function nextAddress({ url, status, headers, body }: Page): URL | null {
  if (status >= 300 && status <= 399) return headers.location ? new URL(headers.location, url) : null
  if (status !== 200) return null
  const refresh = headers.refresh ?? (/http-equiv\s*=\s*["']?\s*refresh/i.test(body) ? readHtml(body, url).refresh : '')
  const [, seconds, address = ''] = /^\s*(\d{1,4})[\d.]*\s*[;,\s]\s*(?:url\s*=\s*)?["']?([^"']+)/i.exec(refresh) ?? []
  // Whoever is sent on that quickly is not meant to read this page. A page that only reloads itself stays where it is.
  const next = Number(seconds) <= 10 ? URL.parse(address.trim(), url) : null
  return next && next.href !== url ? next : null
}

function refuseUnsafe(url: URL): void {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RefusedAddress(`${url.protocol} is not a web address`)
  if (url.port && url.port !== '80' && url.port !== '443') throw new RefusedAddress(`Port ${url.port} is not a normal web port`)
  // A literal IP address never goes through the lookup above, so it is checked here.
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host) && !isPublicAddress(host)) throw new RefusedAddress(`${host} is not on the public internet`)
}

function get(url: URL, options: FetchOptions, signal: AbortSignal, allowPrivate: boolean): Promise<Page> {
  const maxBytes = options.maxBytes ?? MAX_BYTES
  return new Promise((resolve, reject) => {
    let isAnswered = false
    const client = url.protocol === 'https:' ? https : http
    const request = client.get(url, {
      signal,
      ...(allowPrivate ? {} : { lookup: publicLookup }),
      headers: {
        'user-agent': USER_AGENT,
        accept: options.accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5',
        'accept-language': 'en,*;q=0.5',
        'accept-encoding': 'gzip, deflate, br',
      },
    }, (response) => {
      isAnswered = true
      const headers = Object.fromEntries(Object.entries(response.headers)
        .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value ?? '']))
      const chunks: Buffer[] = []
      let size = 0
      const finish = (truncated: boolean) => {
        const bytes = Buffer.concat(chunks).subarray(0, maxBytes)
        resolve({ url: url.href, status: response.statusCode ?? 0, headers, body: decode(bytes, headers['content-type']), truncated })
      }
      const body = unpack(response, headers['content-encoding'])
      body.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        size += chunk.length
        // Counted after unpacking, so a small download can't unfold into a huge page.
        if (size > maxBytes) {
          finish(true)
          body.destroy()
          request.destroy()
        }
      })
      body.on('end', () => finish(false))
      body.on('error', reject)
      response.on('error', reject)
    })
    request.on('error', reject)
    // After "101 Switching Protocols", for example, Node closes the connection and reports neither an answer nor an error.
    request.on('close', () => isAnswered || reject(new Error('it closed the connection without an answer')))
  })
}

function unpack(response: http.IncomingMessage, encoding: string | undefined): Readable {
  // Like browsers, accept a compressed page whose last bytes went missing.
  const lenient = { finishFlush: zlib.constants.Z_SYNC_FLUSH }
  switch (encoding?.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return response.pipe(zlib.createGunzip(lenient))
    case 'deflate':
      return response.pipe(zlib.createInflate(lenient))
    case 'br':
      return response.pipe(zlib.createBrotliDecompress())
    default:
      return response
  }
}

function decode(bytes: Buffer, contentType = ''): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1]
    ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}
