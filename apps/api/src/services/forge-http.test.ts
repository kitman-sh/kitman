import { describe, expect, test } from 'vitest'
import { forgeRequest } from './forge-http'

describe('forgeRequest', () => {
  test('keeps the content type its caller set on a body', () => {
    const request = forgeRequest('POST', 'https://gitlab.test/api', {
      headers: new Headers({ 'content-type': 'application/json', authorization: 'Bearer t' }),
      body: '{}'
    })

    expect(request.headers['content-type']).toBe('application/json')
    expect(request.headers.authorization).toBe('Bearer t')
  })

  test('adds no content type to a read', () => {
    expect(forgeRequest('GET', 'https://gitlab.test/api', undefined).headers['content-type']).toBeUndefined()
  })
})
