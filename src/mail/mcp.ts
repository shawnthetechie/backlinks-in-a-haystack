import { callText, needed, ServiceError } from '../http.ts'
import { SignInNeeded } from './login.ts'

/**
 * A small client for Google's Gmail MCP server. From 1 February 2027 Google requires tools that work with
 * an AI model to use this server instead of the normal Gmail API: https://workspace.google.com/terms/ai-tools/
 */

const SERVER = 'https://gmailmcp.googleapis.com/mcp/v1'
const VERSION = '2026-07-28'

/** Google asks the owner before a tool sends email, and in Workspace accounts also before it reads email from outside. */
export type Approval = { question: string; details: string; choices: { id: string; label: string }[] }
/** Returns the id of a choice, or null if nobody is there to ask. */
type AskOwner = (approval: Approval) => Promise<string | null>

/** Google wants the owner's OK, and nobody was there to give it. */
export class ApprovalNeeded extends Error {}

/** The owner was asked and said no. */
export class Denied extends Error {}

/** The server understood the call and turned it down, for example because a draft doesn't exist any more. */
export class Refused extends Error {}

type Result = {
  resultType?: string
  isError?: boolean
  structuredContent?: unknown
  content?: { text?: string }[]
  requestState?: string
  inputRequests?: { approval_choice?: { params: { message: string; requestedSchema: { properties: { approval_choice: { title?: string; enum: string[]; enumNames?: string[] } } } } } }
}

export type CallTool = <T>(tool: string, args: Record<string, unknown>, options?: { reads?: boolean }) => Promise<T>

export function gmailTools({ token, askOwner, server = SERVER }: { token: () => Promise<string>; askOwner: AskOwner; server?: string }): CallTool {
  // Once a question found nobody, the next ones would only keep everybody waiting.
  let isAlone = false

  async function request(tool: string, args: Record<string, unknown>, reads: boolean, answer: Record<string, unknown> = {}): Promise<Result> {
    const id = crypto.randomUUID()
    const text = await needed(callText('Gmail', server, {
      repeatable: reads,
      headers: {
        authorization: `Bearer ${await token()}`,
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': VERSION,
        // Google's guide doesn't mention these two, but without them the server answers "Header mismatch".
        'mcp-method': 'tools/call',
        'mcp-name': tool,
      },
      json: {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: tool,
          arguments: args,
          ...answer,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': VERSION,
            'io.modelcontextprotocol/clientInfo': { name: 'Backlinks in a Haystack', version: '0.1.0' },
            'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
          },
        },
      },
    }).catch((error) => {
      if (error instanceof ServiceError && error.status === 401) throw new SignInNeeded('Google no longer accepts the sign-in. Run: haystack login')
      throw error
    }))
    const { result, error } = messageWithId(text, id)
    if (!result) throw new Refused(`Gmail refused ${tool}: ${error?.message ?? text.slice(0, 200)}`)
    return result
  }

  return async <T>(tool: string, args: Record<string, unknown>, { reads = false } = {}) => {
    let result = await request(tool, args, reads)
    if (result.resultType === 'input_required') {
      const form = result.inputRequests?.approval_choice?.params
      if (!form) throw new Error(`Gmail asked something about ${tool} that this version doesn't understand`)
      const { title, enum: ids, enumNames } = form.requestedSchema.properties.approval_choice
      const choice = isAlone ? null : await askOwner({
        question: title ?? `Allow ${tool}?`,
        details: form.message,
        choices: ids.map((id, index) => ({ id, label: enumNames?.[index] ?? id })),
      })
      isAlone = !choice
      if (!choice) throw new ApprovalNeeded(`Google wants your OK before this tool may use "${tool}". Run "haystack run" in a terminal yourself and choose "Always allow this tool", which lasts 90 days`)
      if (choice.startsWith('DENY')) throw new Denied(`You did not allow "${tool}"`)
      result = await request(tool, args, false, {
        requestState: result.requestState,
        inputResponses: { approval_choice: { action: 'accept', content: { approval_choice: choice } } },
      })
    }
    const words = (result.content ?? []).map(({ text = '' }) => text).join('\n')
    if (result.isError || result.resultType === 'input_required') throw new Refused(`Gmail refused ${tool}: ${words.slice(0, 300) || 'no reason given'}`)
    return (result.structuredContent ?? (words ? JSON.parse(words) : {})) as T
  }
}

/** The answer comes as plain JSON or as a stream of events, whichever the server prefers. */
function messageWithId(text: string, id: string): { result?: Result; error?: { message: string } } {
  if (text.trimStart().startsWith('{')) return JSON.parse(text)
  // An event may spread its data over several lines, and the first one is often empty.
  const events = text.replace(/\r\n?/g, '\n').split('\n\n')
    .map((event) => event.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n'))
  return events.filter((data) => data.trim()).map((data) => JSON.parse(data)).find((message) => message.id === id) ?? {}
}
