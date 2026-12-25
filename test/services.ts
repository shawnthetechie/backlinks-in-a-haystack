import type { TestContext } from 'node:test'

export type ServiceCall = { method: string; url: string; body: unknown; headers: Headers }

/**
 * Answers calls to outside services from a table of "METHOD address" or just the start of an address, and
 * remembers what was asked. A Response is passed on as it is, a function is called each time, and anything else becomes
 * a normal JSON answer.
 */
export function fakeServices(context: TestContext, answers: Record<string, unknown>): ServiceCall[] {
  const calls: ServiceCall[] = []
  context.mock.method(globalThis, 'fetch', async (address: string | URL, { method = 'GET', body, headers }: RequestInit = {}) => {
    const url = String(address)
    calls.push({ method, url, body: typeof body === 'string' ? JSON.parse(body) : null, headers: new Headers(headers) })
    const found = Object.entries(answers).find(([start]) => `${method} ${url}`.startsWith(start) || url.startsWith(start))?.[1]
    const answer: unknown = typeof found === 'function' ? found() : found
    if (answer === undefined) return new Response('not found', { status: 404 })
    if (answer instanceof Response) return answer.clone()
    return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer))
  })
  return calls
}
