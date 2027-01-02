import * as Schema from 'effect/Schema'
import { describe, expect, test } from 'vitest'
import { BuildDigests } from './build-digests'

const digest = `sha256:${'a'.repeat(64)}`

const accepts = Schema.is(BuildDigests)

describe('the digests a build names its images by', () => {
  test('are one for each image, by a name or a whole reference', () => {
    expect(accepts({ api: digest, 'registry.example.com:5000/acme/web': digest })).toBe(true)
  })

  test.each([
    ['no image at all', {}],
    ['a tag for a digest', { api: 'latest' }],
    ['a name with a digest of its own', { [`api@${digest}`]: digest }],
    ['a name of two words beside a good one', { api: digest, 'the web': digest }]
  ])('are not %s', (_, digests) => {
    expect(accepts(digests)).toBe(false)
  })
})
