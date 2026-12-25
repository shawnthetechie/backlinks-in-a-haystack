import Anthropic from '@anthropic-ai/sdk'
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod'
import type { z } from 'zod'
import type { Db } from '../db.ts'
import { ServiceDown } from '../http.ts'

/**
 * One question to Claude with a fixed answer format. The model gets no tools and can't do anything itself:
 * it reads, and code decides what happens with the answer.
 */
export type Task<Input, Output> = {
  name: string
  schema: z.ZodType<Output>
  system: string
  prompt: (input: Input) => string
}

export type Ask = <Input, Output>(task: Task<Input, Output>, input: Input) => Promise<Output>

export class NoAnswer extends Error {}

export function createClaude(model: string): Ask {
  // Uses ANTHROPIC_API_KEY, or the sign-in of the `ant` command line tool.
  const client = new Anthropic()
  return async (task, input) => {
    let problem = ''
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await client.beta.messages.parse({
          model,
          max_tokens: 16_000,
          // If a safety filter stops a harmless email by mistake, another Claude model answers instead.
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: { effort: 'medium', format: betaZodOutputFormat(task.schema) },
          system: task.system,
          // Long texts are cut, which can split an emoji in half and leave broken Unicode behind.
          messages: [{ role: 'user', content: task.prompt(input).toWellFormed() }],
        })
        if (response.stop_reason === 'end_turn' && response.parsed_output) return response.parsed_output
        problem = `it stopped with "${response.stop_reason}"`
        if (response.stop_reason === 'refusal') break
      } catch (error) {
        // The SDK has already retried what can be retried.
        if (error instanceof Anthropic.APIError) throw isDown(error) ? new ServiceDown(explain(error)) : error
        if (error instanceof Anthropic.CredentialsError) throw new ServiceDown(SIGN_IN_HELP)
        if (!(error instanceof Anthropic.AnthropicError)) throw error
        // An answer that isn't valid JSON is worth asking for again.
        problem = error.message
      }
    }
    throw new NoAnswer(`Claude gave no usable answer for ${task.name}: ${problem}`)
  }
}

/** Anybody can send emails, and each one costs a question or more. So there is an end to it every day. */
export function limited(ask: Ask, limit: number, { db, now }: { db: Pick<Db, 'recall' | 'remember'>; now: () => Date }): Ask {
  return async (task, input) => {
    const today = now().toISOString().slice(0, 10)
    const [day, count] = (db.recall('questions') ?? '').split(' ')
    const asked = day === today ? Number(count) : 0
    if (asked >= limit) throw new ServiceDown(`Today's ${limit} questions to Claude are used up (limits.questions_per_day). The rest follows tomorrow.`)
    db.remember('questions', `${today} ${asked + 1}`)
    return ask(task, input)
  }
}

const SIGN_IN_HELP = 'Claude did not accept the sign-in, or there is none. Run "ant auth login" or put ANTHROPIC_API_KEY into .env.'

function isDown({ status, message }: InstanceType<typeof Anthropic.APIError>): boolean {
  return status === undefined || [401, 402, 403, 404, 429].includes(status) || status >= 500 || /credit balance/i.test(message)
}

function explain({ status, message }: InstanceType<typeof Anthropic.APIError>): string {
  if (status === 401) return SIGN_IN_HELP
  if (status === 404) return `Claude doesn't know the model in haystack.yaml: ${message}. The usual one is claude-opus-5-6.`
  if (/credit balance/i.test(message)) return 'The Claude account has no credit left. Add some at https://platform.claude.com/settings/billing'
  return `Claude can't be reached right now: ${message}`
}

/** Marks text from strangers as a quote. Whatever looks like the same tag inside it is spoiled, so that the text can't end the quote itself. */
export function quoted(tag: string, text: string): string {
  return `<${tag}>\n${text.replace(new RegExp(`<(?=[\\s/]*${tag})`, 'gi'), '‹')}\n</${tag}>`
}
