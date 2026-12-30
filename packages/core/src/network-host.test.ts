import * as Schema from 'effect/Schema'
import { describe, expect, it } from 'vitest'
import {
  networkHostsOverlap,
  NetworkHost,
  PrivateNetworkHost,
  unblockableReason,
  withoutBlockedHosts
} from './network-host'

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

describe('PrivateNetworkHost', () => {
  const validPrivate = Schema.is(PrivateNetworkHost)

  it.each(['db.internal', 'db.internal:5432', '3com.example', '10.0.0.4:5432', '[fd12::4]:5432', '[FD12:0:0::4]:5432'])(
    'takes %s',
    host => expect(validPrivate(host)).toBe(true)
  )

  it.each([
    '10.0.0.0/8',
    '10.0.0.0/8:5432',
    '10.0.0.1-10.0.0.9:5432',
    '10.0.0.4:5000-6000',
    '[fd12::]/64:5432',
    '*.internal.example',
    '*.internal.example:5432',
    '*',
    '*:5432',
    '10.0.0.*:5432',
    '10.0.0.4',
    'fd12::4',
    '[fd12::4]',
    'fd12::4:5432',
    '10.0.0.4:0',
    '10.0.0.256:5432',
    // Other spellings of an address, which no name can be.
    '10.4:5432',
    '10.0.0.0x4',
    '[fd12::4::1]:5432',
    '[fe80::1%eth0]:5432',
    'localhost',
    'intranet',
    'http://db.internal',
    ''
  ])('refuses %s', host => expect(validPrivate(host)).toBe(false))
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

describe('networkHostsOverlap', () => {
  it.each([
    ['one host in two cases', 'evil.example', 'EVIL.example', true],
    ['a host and one of its ports', 'evil.example', 'evil.example:8443', true],
    ['two ports of one host', 'evil.example:22', 'evil.example:443', false],
    ['a wildcard and a name under it', '*.example.com', 'a.b.example.com', true],
    ['a wildcard and the domain itself', '*.example.com', 'example.com', false],
    ['a wildcard on one port and a name on every port', '*.example.com:443', 'a.example.com', true],
    ['two hosts', 'a.example.com', 'b.example.com', false]
  ])('says whether %s share an address', (_what, one, other, shared) => {
    expect(networkHostsOverlap(one, other)).toBe(shared)
    expect(networkHostsOverlap(other, one)).toBe(shared)
  })
})

describe('unblockableReason', () => {
  const never = { kitman: ['api.kitman.dev', 's3.kitman.dev:9000'], models: ['api.anthropic.com', '*.copilot.example'] }

  it.each([
    [
      "Kitman's own host",
      'API.kitman.dev',
      "API.kitman.dev cannot be blocked: it is Kitman's own, which every Step and check has to reach"
    ],
    [
      'a wildcard over it',
      '*.kitman.dev',
      "*.kitman.dev cannot be blocked, as api.kitman.dev is needed: it is Kitman's own, which every Step and check has to reach"
    ],
    ["a model's host", 'api.anthropic.com', 'api.anthropic.com cannot be blocked: agents reach their models there'],
    [
      "one name under a model's wildcard",
      'eu.copilot.example',
      'eu.copilot.example cannot be blocked, as *.copilot.example is needed: agents reach their models there'
    ]
  ])('says why %s cannot be blocked', (_what, host, reason) => expect(unblockableReason(host, never)).toBe(reason))

  it.each(['registry.npmjs.org', 'kitman.dev', 's3.kitman.dev:22', 'anthropic.com'])('lets %s be blocked', host =>
    expect(unblockableReason(host, never)).toBeUndefined()
  )
})
