import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ServiceDown } from '../src/http.ts'
import { createClaude } from '../src/llm/client.ts'
import { readThread } from '../src/llm/tasks.ts'
import { inParallel } from '../src/parallel.ts'
import { mistakes, OWNER, SAMPLES, threadOf } from '../test/samples/samples.ts'

/**
 * Asks the real Claude about the sample emails and shows what it gets wrong. Worth a run after changing a prompt
 * or the model: npm run try-prompts -- --model claude-haiku-5-5
 * The key for Claude can stand in a .env next to package.json.
 */
const { values: { model } } = parseArgs({ options: { model: { type: 'string', default: 'claude-opus-5-6' } } })
if (existsSync('.env')) process.loadEnvFile('.env')
const ask = createClaude(model)

let right = 0
await inParallel(SAMPLES, 4, async (sample) => {
  const { mails } = await threadOf(sample)
  const wrong = await ask(readThread, { ...OWNER, mails }).then((reading) => mistakes(sample.expect, reading), (error: Error) => {
    // That says nothing about how well the model reads.
    if (error instanceof ServiceDown) {
      console.error(error.message)
      process.exit(1)
    }
    return [error.message]
  })
  if (wrong.length) console.log(`✖ ${sample.id}: ${wrong.join(', ')}`)
  else right++
})
console.log(`${model} read ${right} of ${SAMPLES.length} emails right.`)
