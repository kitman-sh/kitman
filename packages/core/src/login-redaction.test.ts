import { describe, expect, it } from 'vitest'
import { loginBytesRedaction, loginRedaction, loginTextsIn } from './login-redaction'

const login = 'sk-ant-oat01-Planted_Login-0123456789+/=AA'

/** `login` as coreutils' `base64` and Python's `urllib.parse.quote` print it. */
const base64 = 'c2stYW50LW9hdDAxLVBsYW50ZWRfTG9naW4tMDEyMzQ1Njc4OSsvPUFB'

const urlEncoded = 'sk-ant-oat01-Planted_Login-0123456789%2B%2F%3DAA'

describe('a login in text', () => {
  const { text, json, holds } = loginRedaction([login])

  it.each([
    ['as it is', `token ${login}.`, 'token [login removed].'],
    ['in base64', `token ${base64}.`, 'token [login removed].'],
    ['URL-encoded', `?t=${urlEncoded}&n=1`, '?t=[login removed]&n=1'],
    [
      'URL-encoded in lower case',
      `?t=${urlEncoded.toLowerCase().replace('sk-ant-oat01-planted_login', 'sk-ant-oat01-Planted_Login').replace('%3daa', '%3dAA')}`,
      '?t=[login removed]'
    ],
    ['more than once', `${login}${base64}`, '[login removed][login removed]']
  ])('is replaced %s', (_name, given, expected) => {
    expect(holds(given)).toBe(true)
    expect(text(given)).toBe(expected)
  })

  it.each(['', 'a', 'ab', 'abc'])('is replaced in the base64 of a file that has it after %j', before => {
    const encoded = Buffer.from(`{"token":"${before}${login}","expiresAt":1}`).toString('base64')
    const redacted = text(encoded)

    expect(redacted).toContain('[login removed]')
    expect(Buffer.from(redacted.replace('[login removed]', '\n'), 'base64').toString('latin1')).not.toContain('Planted')
  })

  it.each(['\n', '\r\n', '\\n'])('is replaced in base64 that is wrapped with %j', wrap => {
    const wrapped = base64.replaceAll(/.{19}/gu, line => `${line}${wrap}`)

    expect(text(`<${wrapped}>`)).toBe('<[login removed]>')
  })

  it('is replaced in the keys and strings of JSON, which keeps its shape', () => {
    expect(json({ [login]: [1, base64, null], other: 'kept' })).toEqual({
      '[login removed]': [1, '[login removed]', null],
      other: 'kept'
    })
  })

  it('leaves other text alone, and all text without a login', () => {
    expect(text('sk-ant-oat01-another')).toBe('sk-ant-oat01-another')
    expect(holds('sk-ant-oat01-another')).toBe(false)
    expect(loginRedaction([]).text(login)).toBe(login)
  })
})

describe('a login in bytes', () => {
  it('is replaced however they are cut, and no other byte changes', () => {
    const before = Uint8Array.from({ length: 256 }, (_, at) => at)
    const given = Buffer.concat([before, Buffer.from(login), before, Buffer.from(base64), before])

    const expected = Buffer.concat([
      before,
      Buffer.from('[login removed]'),
      before,
      Buffer.from('[login removed]'),
      before
    ])

    for (const size of [1, 7, 64, given.length]) {
      const redaction = loginBytesRedaction(loginRedaction([login]))
      const parts: Uint8Array[] = []

      for (let at = 0; at < given.length; at += size) parts.push(redaction.next(given.subarray(at, at + size)))
      parts.push(redaction.end())

      expect(Buffer.concat(parts).equals(expected)).toBe(true)
      expect(redaction.found()).toBe(true)
    }
  })
})

describe('the texts of a kept login', () => {
  it('are its tokens, and nothing that is no secret', () => {
    const kept = JSON.stringify({
      kind: 'normal',
      claudeAiOauth: {
        accessToken: 'sk-ant-oat01-access-0123456789',
        refreshToken: 'sk-ant-ort01-refresh-0123456789',
        expiresAt: 1,
        tokenType: 'bearer',
        scopes: ['user:sessions:claude_code'],
        subscriptionType: 'max'
      }
    })

    expect(loginTextsIn(kept)).toEqual(['sk-ant-oat01-access-0123456789', 'sk-ant-ort01-refresh-0123456789'])
    expect(loginTextsIn(JSON.stringify({ kind: 'setup_token', token: login }))).toEqual([login])
  })

  it('are none known in a file that is no login', () => {
    expect(loginTextsIn('{"token":')).toBeUndefined()
    expect(loginTextsIn('{"kind":"setup_token"}')).toBeUndefined()
  })
})
