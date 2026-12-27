import {
  buildRoutingPreview,
  providerAcceptance,
  WorkspaceModelRouting,
  type WorkspaceModelRoutingPolicy
} from '@kitman/core'
import { describe, expect, it, test } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { formatWorkspaceModelRouting, parseRoutingArgs } from './routing-command'
import { cliTest, failureMessage, fakeFetch, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const sampleRouting: WorkspaceModelRouting = {
  policy: {
    posture: 'balanced',
    disabledHarnesses: ['opencode'],
    disabledModels: [],
    customModels: [],
    overrides: {},
    crossVendorReview: true
  },
  catalogue: [],
  fleet: {
    onlineRunnerCount: 2,
    harnesses: ['antigravity', 'claude'],
    runners: [
      {
        id: 'runner-1',
        name: 'host-box',
        harnesses: ['antigravity', 'claude'],
        disabledHarnesses: [],
        disabledModels: [],
        holds: []
      },
      {
        id: 'runner-2',
        name: 'docker-box',
        harnesses: ['claude'],
        disabledHarnesses: ['antigravity'],
        disabledModels: [],
        holds: []
      }
    ]
  },
  preview: {
    posture: 'balanced',
    roles: ['implementer', 'reviewer'],
    domains: ['backend'],
    cells: [
      {
        role: 'implementer',
        domain: 'backend',
        primary: { harness: 'antigravity', model: 'gemini-4-neon' },
        choices: [
          { harness: 'antigravity', model: 'gemini-4-neon' },
          { harness: 'claude', model: 'opus' }
        ],
        provenance: {
          role: 'implementer',
          domain: 'backend',
          domainSource: 'explicit',
          posture: 'balanced',
          source: 'auto'
        },
        availability: 'available',
        activeChoice: { harness: 'antigravity', model: 'gemini-4-neon' },
        activeChoiceIndex: 0
      },
      {
        role: 'reviewer',
        domain: 'backend',
        primary: { harness: 'codex', model: 'gpt-6.3-astra' },
        choices: [
          { harness: 'codex', model: 'gpt-6.3-astra' },
          { harness: 'antigravity', model: 'gemini-4-neon' }
        ],
        provenance: {
          role: 'reviewer',
          domain: 'backend',
          domainSource: 'explicit',
          posture: 'balanced',
          source: 'auto'
        },
        availability: 'available',
        activeChoice: { harness: 'antigravity', model: 'gemini-4-neon' },
        activeChoiceIndex: 1
      }
    ]
  }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

describe('parseRoutingArgs and formatWorkspaceModelRouting', () => {
  test('parses --domain and --json flags and rejects unknown domains', () => {
    expect(parseRoutingArgs(['--domain', 'backend', '--json'])).toEqual({
      ok: true,
      options: { domain: 'backend', json: true }
    })

    const invalid = parseRoutingArgs(['--domain', 'mobile'])

    expect(invalid).toEqual({ ok: false, message: expect.stringContaining('Unknown domain mobile') })
  })

  test('formats fleet supply summary and routing table cleanly', () => {
    const output = formatWorkspaceModelRouting(sampleRouting)

    expect(output).toContain('Posture: balanced · Cross-vendor review: on')
    expect(output).toContain('Fleet: 2 online runners · harnesses: antigravity, claude')
    expect(output).toContain('host-box: antigravity, claude')
    expect(output).toContain('docker-box: claude (disabled: antigravity)')
    expect(output).toContain('ROLE')
    expect(output).toContain('implementer')
    expect(output).toContain('antigravity/gemini-4-neon')
    expect(output).toContain('claude/opus')
    expect(output).toContain('available')
  })
})

test('lists each provider that needs acceptance, and why a choice is left out', () => {
  const overrides = { implementer: [{ harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }] }

  const outputFor = (policy: WorkspaceModelRoutingPolicy) =>
    formatWorkspaceModelRouting({
      ...sampleRouting,
      policy,
      providerAcceptance: providerAcceptance(policy),
      preview: buildRoutingPreview({ policy, roles: ['implementer', 'judge'], domain: 'backend' })
    }).split('\n')

  const refused = outputFor({ overrides })

  expect(refused).toContainEqual(
    expect.stringMatching(
      /^ {2}- opencode\/google-ai-plan: not accepted · Google AI Ultra plan in OpenCode\. Google logs /
    )
  )
  expect(refused.find(line => line.startsWith('ROLE '))).toMatch(/AVAILABILITY +LEFT OUT$/)
  expect(refused.find(line => line.startsWith('implementer '))).toMatch(
    /available +opencode\/google-ai-plan\/gemini-4-neon \(not accepted\)$/
  )
  expect(refused.find(line => line.startsWith('judge '))).toMatch(/available +-$/)

  const accepted = outputFor({ overrides, acceptedProviders: ['opencode/google-ai-plan'] })

  expect(accepted).toContainEqual(expect.stringMatching(/^ {2}- opencode\/google-ai-plan: accepted · /))
  expect(accepted.join('\n')).not.toContain('LEFT OUT')
})

test('prints every choice of a role, in order', () => {
  const output = formatWorkspaceModelRouting({
    ...sampleRouting,
    preview: buildRoutingPreview({ roles: ['implementer', 'plan-reviewer'], domain: 'backend' })
  })

  const row = (role: string) => output.split('\n').find(line => line.startsWith(`${role} `))

  expect(row('implementer')).toMatch(
    /backend +claude\/opus +antigravity\/claude-opus-5-5 -> codex\/gpt-6\.3-astra -> pi\/openai-codex\/gpt-6\.3-astra -> claude\/sonnet -> opencode\/deepseek-v4\.1-flash -> claude\/haiku -> antigravity\/gemini-4-neon +available/
  )
  expect(row('plan-reviewer')).toMatch(
    /backend +claude\/opus +antigravity\/claude-opus-5-5 -> codex\/gpt-6\.3-astra -> pi\/openai-codex\/gpt-6\.3-astra -> claude\/sonnet -> opencode\/deepseek-v4\.1-flash -> claude\/haiku +available/
  )
})

test('names the provider no online Runner is signed in to beside the availability', () => {
  const output = formatWorkspaceModelRouting({
    ...sampleRouting,
    preview: buildRoutingPreview({
      policy: {
        overrides: { implementer: [{ harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }] },
        acceptedProviders: ['opencode/google-ai-plan']
      },
      roles: ['implementer'],
      domain: 'backend',
      fleetRunners: [{ harnesses: ['opencode'] }]
    })
  })

  expect(output).toContain('unavailable (no online Runner is signed in to google-ai-plan on opencode)')
})

describe('kitman routing', () => {
  it.live('fetches live model routing with optional --domain and supports --json', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const requests: string[] = []

        const fetch = fakeFetch(url => {
          requests.push(url)

          return Response.json(sampleRouting)
        })

        yield* runEffect(['routing', '--domain', 'backend', '--api-url', apiUrl]).pipe(withFetch(fetch))
        const tableOutput = yield* logged

        expect(requests).toEqual([`${apiUrl}/v1/workspaces/workspace-1/model-routing?domain=backend`])
        expect(tableOutput).toContain('Posture: balanced · Cross-vendor review: on')
        expect(tableOutput).toContain('antigravity/gemini-4-neon')

        yield* runEffect(['routing', '--json', '--api-url', apiUrl]).pipe(withFetch(fetch))
        const allOutput = yield* logged
        const jsonPart = allOutput.slice(tableOutput.length).trim()

        expect(requests).toEqual([
          `${apiUrl}/v1/workspaces/workspace-1/model-routing?domain=backend`,
          `${apiUrl}/v1/workspaces/workspace-1/model-routing`
        ])
        const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(WorkspaceModelRouting))(jsonPart)

        expect(decoded).toEqual(sampleRouting)
      })
    )
  )

  it.live('fails with a clear message on an invalid --domain value', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const message = yield* failureMessage(runEffect(['routing', '--domain', 'invalid-domain', '--api-url', apiUrl]))

        expect(message).toContain('Unknown domain invalid-domain')
      })
    )
  )
})
