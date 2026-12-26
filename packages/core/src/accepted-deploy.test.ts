import { describe, expect, test } from 'vitest'
import * as Schema from 'effect/Schema'
import { acceptDeployCommand, AcceptedDeploy, isCloneAddressOf, namedRepository } from './accepted-deploy'

const platform = { host: 'github.com', path: 'acme/platform' }

describe('namedRepository', () => {
  test.each([
    'github.com/acme/platform',
    'GitHub.com/acme/platform.git',
    'https://github.com/acme/platform',
    'https://github.com:443/acme/platform.git/',
    'ssh://git@github.com/acme/platform.git',
    'ssh://git@github.com:22/acme/platform.git',
    'git@github.com:acme/platform.git'
  ])('reads %s', named => {
    expect(namedRepository(named)).toEqual(platform)
  })

  test('keeps a forge’s own port and nested groups', () => {
    expect(namedRepository('gitlab.acme.test:8443/group/sub/app')).toEqual({
      host: 'gitlab.acme.test:8443',
      path: 'group/sub/app'
    })
  })

  test.each([
    'acme/platform',
    'group/sub/app',
    'github.com/platform',
    'github.com/acme/../platform',
    'github.com/acme/%2e%2e',
    'http://github.com/acme/platform',
    'https://token@github.com/acme/platform',
    '/srv/git/platform.git',
    ''
  ])('refuses %j', named => {
    expect(namedRepository(named)).toBeUndefined()
  })
})

describe('acceptDeployCommand', () => {
  test('names every variable with --allow, and leaves it out where there is none', () => {
    const app = { repository: 'github.com/acme/app', target: 'production' }

    expect(acceptDeployCommand({ ...app, variables: ['NPM_TOKEN', 'REGION'] })).toBe(
      'kitman runner deploys accept github.com/acme/app production --allow NPM_TOKEN,REGION'
    )
    expect(acceptDeployCommand({ ...app, variables: [] })).toBe(
      'kitman runner deploys accept github.com/acme/app production'
    )
  })
})

describe('AcceptedDeploy', () => {
  const isAcceptable = Schema.is(AcceptedDeploy)
  const production = { ...platform, target: 'production' }
  const random = '16C7e42F292c6912E7710c838347Ae178B4a'

  test.each(['acme/task-scheduler', 'acme/sk-learn-contrib-models', 'sk-hynix/platform', 'acme/sk-admin-dashboard'])(
    'accepts %s',
    path => {
      expect(isAcceptable({ ...production, path })).toBe(true)
    }
  )

  test.each([
    `ghp_${random}`,
    `glpat-${random}`,
    `github_pat_${random}`,
    `sk-proj-${random}`,
    `sk-svcacct-${random}`,
    `sk-admin-${random}`,
    'eyJhbGci.eyJzdWIi.c2ln'
  ])('refuses a credential in place of a name: %s', token => {
    expect(isAcceptable({ ...production, path: `acme/${token}` })).toBe(false)
    expect(isAcceptable({ ...production, target: `eu/${token}` })).toBe(false)
    expect(isAcceptable({ ...production, variables: [token] })).toBe(false)
  })
})

describe('isCloneAddressOf', () => {
  test.each([
    'https://github.com/acme/platform.git',
    'https://github.com/acme/platform',
    'git@github.com:acme/platform.git',
    'ssh://git@github.com:2222/acme/platform.git'
  ])('accepts %s', address => {
    expect(isCloneAddressOf(platform, address)).toBe(true)
  })

  test.each([
    'https://github.com.evil.test/acme/platform.git',
    'https://github.com@evil.test/acme/platform.git',
    'https://evil.test\\@github.com/acme/platform.git',
    'https://github.com:8443/acme/platform.git',
    'https://github.com/evil/platform.git',
    'https://github.com/evil/../acme/platform.git',
    'https://github.com/acme/platform.git?x=1',
    'http://github.com/acme/platform.git',
    'git@evil.test:acme/platform.git',
    'github.com/acme/platform',
    'ext::sh -c whoami',
    'file://github.com/acme/platform.git',
    '/srv/github.com/acme/platform.git'
  ])('refuses %s', address => {
    expect(isCloneAddressOf(platform, address)).toBe(false)
  })

  test('matches SSH on the name of a forge with its own HTTPS port', () => {
    const app = { host: 'gitlab.acme.test:8443', path: 'group/app' }

    expect(isCloneAddressOf(app, 'https://gitlab.acme.test:8443/group/app.git')).toBe(true)
    expect(isCloneAddressOf(app, 'https://gitlab.acme.test/group/app.git')).toBe(false)
    expect(isCloneAddressOf(app, 'ssh://git@gitlab.acme.test:2222/group/app.git')).toBe(true)
  })
})
