import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import { NetworkHost, withoutBlockedHosts } from './network-host'

const valid = Schema.is(NetworkHost)

describe('NetworkHost', () => {
  it.each([
    'github.com',
    'GitHub.com',
    'localhost',
    'registry.example.com:8443',
    '*.rune.dev',
    '*.co.uk',
    '10.0.0.4:5432',
    'a.com:1',
    'a.com:65535',
    'localhost:5432'
  ])('takes %s', host => expect(valid(host)).toBe(true))

  it.each([
    'open',
    '*',
    '*.',
    'https://github.com',
    'github.com/rune',
    'git@github.com',
    '-a.com',
    'a..com',
    'a.com:',
    '*.com',
    '*.*.com',
    'OPEN',
    'Open:443',
    'intranet',
    'a.com:0',
    'a.com:080',
    'a.com:65536',
    'a.com:99999'
  ])('refuses %s', host => expect(valid(host)).toBe(false))
})

describe('withoutBlockedHosts', () => {
  it.each([
    ['the host itself, on every port', ['evil.example'], ['evil.example', 'EVIL.example', 'evil.example:8443'], []],
    ['only the port it names', ['evil.example:22'], ['evil.example:22', 'evil.example'], ['evil.example']],
    [
      'every name under a wildcard, but not the domain itself',
      ['*.example.com'],
      ['a.example.com', 'a.b.example.com:443', '*.example.com', '*.b.example.com', 'example.com', 'notexample.com'],
      ['example.com', 'notexample.com']
    ],
    ['nothing of a wildcard it covers in part', ['evil.example.com'], ['*.example.com'], ['*.example.com']],
    ['an address with a port', ['10.0.0.4'], ['10.0.0.4:5432', '10.0.0.40'], ['10.0.0.40']]
  ])('takes away %s', (_what, blocked, hosts, left) => expect(withoutBlockedHosts(hosts, blocked)).toEqual(left))
})
