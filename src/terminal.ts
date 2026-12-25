import { createInterface, type Interface } from 'node:readline'
import type { Confirm } from './deal/place.ts'
import type { Approval } from './mail/mcp.ts'

/** Everything the owner sees and answers in the terminal goes through this file. */

export const say = (line = ''): void => console.log(printable(line))

/**
 * Much of what is printed was written by strangers. Control codes could hide or fake lines on the screen, and
 * marks that turn the direction of writing can make an address look like another one, so both are taken out.
 */
export function printable(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]|\p{Bidi_Control}/gu, '')
}

// One reader for the whole session, because a second one would miss lines that were typed or piped in early.
let terminal: Interface | undefined
let lines: AsyncIterator<string> | undefined
let nextLine: Promise<IteratorResult<string>> | undefined

/** Null when the input has ended, or when nobody has answered after `minutes`. */
export async function ask(question: string, minutes?: number): Promise<string | null> {
  terminal ??= createInterface({ input: process.stdin, output: process.stdout })
    // Ctrl+C at a question has to stop the command. Without this it only closes the question.
    .on('SIGINT', () => process.exit(130))
  lines ??= terminal[Symbol.asyncIterator]()
  nextLine ??= lines.next()
  terminal.setPrompt(printable(question))
  terminal.prompt()
  const silence = new Promise<null>((resolve) => minutes && setTimeout(resolve, minutes * 60_000, null).unref())
  const line = await Promise.race([nextLine, silence])
  if (!line) return null
  nextLine = undefined
  return line.done ? null : line.value.trim()
}

export const yes: Confirm = async (question) => /^y(es)?$/i.test(await ask(`\n${question} [y/N] `) ?? '')

/** Passes on a question from Google. After five minutes without an answer nobody seems to be there. */
export async function askOwner({ question, details, choices }: Approval): Promise<string | null> {
  if (!process.stdin.isTTY) return null
  const list = choices.map(({ label }, index) => `  ${index + 1}  ${label}`).join('\n')
  const choice = await ask(`\nGoogle asks: ${question}\n${details}\n${list}\nNumber: `, 5)
  return choices[Number(choice) - 1]?.id ?? null
}

/** An open reader keeps the program running. */
export const closeTerminal = (): void => terminal?.close()
