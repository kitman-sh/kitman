import { describe, expect, test } from 'vitest'
import { outputTailWithParallelFailures, parallelFailureOfLine, parallelFailuresHeader } from './parallel-output'

const failure = { command: 'bun run test:ci-job', ending: 'exited with code 1' }

describe('outputTailWithParallelFailures', () => {
  test('redacts a private key a failed command printed over several lines', () => {
    const key = ['-----BEGIN PRIVATE KEY-----', 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC', '-----END PRIVATE KEY-----']
    const tail = outputTailWithParallelFailures([{ ...failure, lines: [...key, 'Exited with code 1'] }], 'done')

    expect(tail).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC')
    expect(tail).not.toContain('END PRIVATE KEY')
  })

  test('keeps the end of a last line longer than its share of the tail', () => {
    const failures = Array.from({ length: 10 }, (_, index) => ({
      ...failure,
      command: `bun run c${index}`,
      lines: [`${'x'.repeat(900)} the end of c${index}`]
    }))

    const tail = outputTailWithParallelFailures(failures, 'done')

    for (let index = 0; index < 10; index += 1) expect(tail).toContain(`the end of c${index}`)
  })

  test('leads with a header parallelFailuresHeader finds', () => {
    const tail = outputTailWithParallelFailures([{ ...failure, lines: ['x'] }], 'done')

    expect(parallelFailuresHeader(tail)).toBe('Failed in parallel: `bun run test:ci-job` exited with code 1.')
    expect(parallelFailuresHeader('done')).toBeUndefined()
  })
})

describe('parallelFailureOfLine', () => {
  test('names the command before the first ` | `, not one another command printed', () => {
    expect(parallelFailureOfLine('bun run test:ci-job   | Exited with code 1')).toEqual(failure)
    expect(
      parallelFailureOfLine('bun run test:vitest   |     + bun run test:ci-job   | Exited with code 1')
    ).toBeUndefined()
  })
})
