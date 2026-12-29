import { describe, expect, it } from '@effect/vitest'
import { linkToRunFile, withRunFileAddresses } from './run-file-link'

describe('a link to a Run File', () => {
  it('points at the address its reader gives, and leaves every other link alone', () => {
    const before = linkToRunFile('before', { id: '0194-a_b' })
    const text = `| ${before} | [docs](https://kitman.test/docs) | run-file:0194 |`

    expect(before).toBe('[before](run-file:0194-a_b)')
    expect(withRunFileAddresses(text, id => `https://kitman.test/files/${id}`)).toBe(
      '| [before](https://kitman.test/files/0194-a_b) | [docs](https://kitman.test/docs) | run-file:0194 |'
    )
  })
})
