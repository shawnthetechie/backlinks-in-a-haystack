/** Calls to services the owner chose and trusts. Pages picked by strangers go through web/fetch.ts instead. */

const PATIENCE_SECONDS = 30

export class ServiceError extends Error {
  /** As answered by the service. 0 when there is no connection to it, and 408 when it took too long. */
  readonly status: number
  readonly body: string

  constructor(message: string, status: number, body = '') {
    super(message)
    this.status = status
    this.body = body
  }
}

/** Something that every deal needs can't be reached or used at all, so there is no point in going on with the next email. */
export class ServiceDown extends Error {}

/** For services that every deal needs. Without a connection, a valid key or money, the next call would fail as well. */
export async function needed<T>(answer: Promise<T>): Promise<T> {
  try {
    return await answer
  } catch (error) {
    if (error instanceof ServiceError && [0, 401, 402, 403, 429].includes(error.status)) throw new ServiceDown(error.message)
    throw error
  }
}

type Options = {
  method?: string
  headers?: Record<string, string>
  json?: unknown
  form?: Record<string, string>
  /** For a call that sends data but changes nothing, so it can be tried again. */
  repeatable?: boolean
}

/** Like `fetch`, but its errors say who didn't answer, and why. */
export async function reach(service: string, url: string, init: RequestInit): Promise<{ status: number; headers: Headers; text: string }> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(PATIENCE_SECONDS * 1000) })
    return { status: response.status, headers: response.headers, text: await response.text() }
  } catch (error) {
    const { name, message, cause } = error as Error & { cause?: Error & { code?: string } }
    if (name === 'TimeoutError') throw new ServiceError(`${service} took longer than ${PATIENCE_SECONDS} seconds`, 408)
    // Node itself only says "fetch failed".
    throw new ServiceError(`${service} could not be reached: ${cause?.message || cause?.code || message}`, 0)
  }
}

export async function callText(service: string, url: string, { method, headers, json, form, repeatable }: Options = {}): Promise<string> {
  const body = json !== undefined ? JSON.stringify(json) : form && new URLSearchParams(form)
  // Only reads are repeated. Sending an email or saving a post twice would be worse than failing once.
  const attempts = body && !repeatable ? 1 : 4
  for (let attempt = 1; ; attempt++) {
    let wait = 2 * attempt
    try {
      const answer = await reach(service, url, {
        method: method ?? (body ? 'POST' : 'GET'),
        headers: { accept: 'application/json', 'user-agent': 'backlinks-in-a-haystack', ...(json !== undefined && { 'content-type': 'application/json' }), ...headers },
        ...(body && { body }),
      })
      if (answer.status < 300) return answer.text
      wait = Number(answer.headers.get('retry-after')) || (answer.status === 429 ? 15 : 2) * attempt
      throw new ServiceError(`${service} answered ${answer.status}: ${reasonIn(answer.text)}`, answer.status, answer.text)
    } catch (error) {
      const { status } = error as ServiceError
      const isTemporary = status === 0 || status === 429 || status >= 500
      if (!isTemporary || attempt === attempts) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 60) * 1000))
  }
}

/** Most services put one plain sentence somewhere into their JSON. */
function reasonIn(body: string): string {
  const sentence = /"(?:message|error_description|detail)"\s*:\s*("(?:[^"\\]|\\.)+")/.exec(body)?.[1]
  return (sentence ? JSON.parse(sentence) as string : body).replace(/\s+/g, ' ').slice(0, 300)
}

export async function callJson<T>(service: string, url: string, options?: Options): Promise<T> {
  const text = await callText(service, url, options)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`${service} did not answer with JSON: ${text.slice(0, 200)}`)
  }
}
