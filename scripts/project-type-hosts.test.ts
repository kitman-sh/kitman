import { expect, test } from 'bun:test'
import { EnvironmentDefaultHosts } from '@kitman/core/agent-sandbox-policy'
import * as Effect from 'effect/Effect'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as FileSystem from 'effect/FileSystem'
import { findHosts, type StepRun } from './project-type-hosts'
import { projectTypes, usageDataAddresses } from './project-types'
import {
  type AddressFacts,
  projectTypesDirectory,
  readResults,
  type StepName,
  writePage,
  writeResult
} from './project-type-table'

/** Whether each step passes in an Environment, which are counted from 1. */
type Needs = Partial<Record<StepName, (reaches: (host: string) => boolean, environment: number) => boolean>>

const addresses = new Map<string, AddressFacts>([
  ['registry.test', { class: 'registries and their file hosts' }],
  ['unused.test', { class: 'registries and their file hosts' }],
  ['tools.test', { class: 'toolchain downloads' }],
  ['mirror.test', { class: 'toolchain downloads', uploads: { how: 'anyone may push', source: 'https://mirror.test' } }],
  ['*.data.test', { class: 'Docker Hub and other public image registries', wildcard: 'one per region' }],
  ['usage.test', { class: 'usage data' }]
])

/** Finds the hosts of a project whose steps pass when `needs` says so, and counts its Environments. */
const find = (
  needs: Needs,
  options: {
    readonly breaks?: (environment: number, step: StepName) => boolean
    readonly says?: (refused: readonly string[]) => string
    /** Takes the last list of each Environment. */
    readonly lists?: (readonly string[])[]
  } = {}
) => {
  const lists = options.lists ?? []

  const fresh = Effect.sync(() => {
    const environment = lists.push([])

    return {
      run: (step: StepName, hosts: readonly string[]) =>
        Effect.sync((): StepRun => {
          lists[environment - 1] = hosts
          const contacted: string[] = []
          const refused: string[] = []

          const reaches = (host: string) => {
            const listed = hosts.some(
              entry => entry === host || (entry.startsWith('*.') && host.endsWith(entry.slice(1)))
            )

            const names = listed ? contacted : refused
            names.push(host)

            return listed
          }

          const passed = needs[step]?.(reaches, environment) === true && options.breaks?.(environment, step) !== true

          return {
            exitCode: passed ? 0 : 1,
            seconds: 1,
            contacted,
            refused,
            closed: [],
            output: passed ? 'ok' : (options.says?.(refused) ?? 'failed: reset')
          }
        })
    }
  })

  return findHosts({
    steps: (['install', 'test', 'build'] as const).filter(step => needs[step] !== undefined),
    startWith: ['registry.test', 'unused.test'],
    addresses,
    fresh
  }).pipe(
    Effect.scoped,
    Effect.map(found => ({ ...found, lists }))
  )
}

test('keeps an address only with the step that fails without it, and runs last with those alone', () =>
  Effect.runPromise(
    find({
      install: reaches => reaches('registry.test') && reaches('tools.test'),
      test: () => true,
      build: reaches => reaches('eu.data.test')
    })
  ).then(({ needed, steps, lists }) => {
    expect(needed.map(({ address, step }) => [address, step])).toEqual([
      ['registry.test', 'install'],
      ['tools.test', 'install'],
      ['*.data.test', 'build']
    ])
    expect(steps.map(({ step, exitCode }) => [step, exitCode])).toEqual([
      ['install', 0],
      ['test', 0],
      ['build', 0]
    ])
    expect(lists.at(-1)).toEqual(['registry.test', 'tools.test', '*.data.test'])
  }))

test('of two addresses that each will do, drops the one that takes uploads', () =>
  Effect.runPromise(
    find({
      install: reaches => {
        const mirror = reaches('mirror.test')
        const tools = reaches('tools.test')

        return mirror || tools
      }
    })
  ).then(({ needed, steps }) => {
    expect(needed.map(({ address }) => address)).toEqual(['tools.test'])
    expect(steps[0]?.refused).toEqual(['mirror.test'])
  }))

test('never opens an address for usage data, and lists that it was refused', () =>
  Effect.runPromise(find({ install: reaches => reaches('registry.test') && (reaches('usage.test') || true) })).then(
    ({ steps, lists }) => {
      expect(steps[0]?.refused).toEqual(['usage.test'])
      expect(lists.flat()).not.toContain('usage.test')
    }
  ))

test('keeps what a step says that fails with nothing left to open, and still runs the next', () =>
  Effect.runPromise(
    find({ install: reaches => reaches('registry.test'), test: () => false, build: reaches => reaches('tools.test') })
  ).then(({ needed, steps }) => {
    expect(needed.map(({ address, step }) => [address, step])).toEqual([
      ['registry.test', 'install'],
      ['tools.test', 'build']
    ])
    expect(steps.map(({ exitCode }) => exitCode)).toEqual([0, 1, 0])
  }))

test.each([
  [
    'the last failure that names the address, without the query of its URL',
    'ERROR: Get "https://tools.test/a?Signature=abc&Id=1": reset\nretrying tools.test\nERROR: gave up\nbye',
    'ERROR: Get "https://tools.test/a": reset'
  ],
  [
    'no failure of another address that ends the same',
    'GET https://tools.test/a failed\nGET https://api.tools.test/a failed',
    'GET https://tools.test/a failed'
  ],
  [
    'no failure of another address that a line names first',
    'ERROR: Get "https://tools.test/a": reset\ncould not confirm https://api.test/1 is https://tools.test/a: reset',
    'ERROR: Get "https://tools.test/a": reset'
  ],
  [
    'the closed connection when no failure names the address, and no URL alone',
    'error: failed to download a: ConnectionClosed\nhttps://tools.test/assertion-error.tgz\nerror: see the log',
    'error: failed to download a: ConnectionClosed'
  ],
  [
    'the first failure when none is of a connection',
    'npm error Exit\nnpm error A complete log is elsewhere',
    'npm error Exit'
  ],
  [
    'the request that Gradle could not make, and not the reset below it',
    "> Could not GET 'https://tools.test/a.pom'.\n> Connection reset\nBUILD FAILED in 32s",
    "> Could not GET 'https://tools.test/a.pom'."
  ],
  [
    'what follows the heading Gradle puts above every failure',
    "FAILURE: Build failed with an exception.\n- Plugin Repositories (could not resolve plugin artifact 'a')\nBUILD FAILED in 15s",
    "- Plugin Repositories (could not resolve plugin artifact 'a')"
  ],
  [
    'an exception, and not the end of its stack trace',
    'Exception in thread "main" javax.net.ssl.SSLHandshakeException: Remote host terminated the handshake\nat a.b(C.java:1)\n... 11 more',
    'Exception in thread "main" javax.net.ssl.SSLHandshakeException: Remote host terminated the handshake'
  ]
])('quotes %s', (_, says, failure) =>
  Effect.runPromise(find({ install: reaches => reaches('tools.test') }, { says: () => says })).then(({ needed }) => {
    expect(needed[0]?.failure).toBe(failure)
  })
)

test('keeps what a step that cannot pass reached, so that it says why it cannot', () =>
  Effect.runPromise(
    find(
      {
        install: reaches => reaches('registry.test'),
        test: reaches => {
          reaches('tools.test')

          return false
        }
      },
      {
        says: refused =>
          [...refused.map(host => `connection refused ${host}`), 'error: libglib-2.0.so.0 is missing'].join('\n')
      }
    )
  ).then(({ needed, steps }) => {
    expect(needed).toEqual([
      { address: 'registry.test', step: 'install', failure: 'connection refused registry.test' },
      { address: 'tools.test', step: 'test', failure: 'connection refused tools.test' }
    ])
    expect(steps.map(({ step, cannot }) => [step, cannot])).toEqual([
      ['install', undefined],
      ['test', 'error: libglib-2.0.so.0 is missing']
    ])
  }))

test('does not give a refused address for usage data as why a step cannot pass', () =>
  Effect.runPromise(
    find(
      {
        install: reaches => {
          reaches('usage.test')

          return false
        }
      },
      { says: refused => [...refused.map(host => `connection refused ${host}`), 'error: no compiler'].join('\n') }
    )
  ).then(({ steps }) => {
    expect(steps[0]?.cannot).toBe('error: no compiler')
  }))

test('runs nothing after an install that cannot pass, and keeps what it reached', () =>
  Effect.runPromise(
    find(
      {
        install: reaches => {
          reaches('registry.test')

          return false
        },
        test: () => true
      },
      { says: refused => (refused.length === 0 ? 'error: no compiler' : 'connection refused') }
    )
  ).then(({ needed, steps }) => {
    expect(needed.map(({ address, step }) => [address, step])).toEqual([['registry.test', 'install']])
    expect(steps.map(({ step, cannot }) => [step, cannot])).toEqual([['install', 'error: no compiler']])
  }))

test('gives no reason for a step that cannot pass when its last run was refused what it had reached', () =>
  Effect.runPromise(
    Effect.flip(
      find({
        install: () => true,
        test: (reaches, environment) => {
          if (environment !== 2) reaches('tools.test')

          return false
        }
      })
    )
  ).then(({ message }) => {
    expect(message).toContain('test failed and was refused tools.test')
  }))

test('does not take a failure for a need when the address was not refused', () =>
  Effect.runPromise(
    Effect.flip(
      find(
        {
          install: reaches => reaches('registry.test'),
          test: () => true
        },
        { breaks: (environment, step) => environment > 1 && step === 'test' }
      )
    )
  ).then(({ message }) => {
    expect(message).toContain('test')
  }))

test('stops at the addresses without a class that a failing step was refused, and opens none', () => {
  const lists: (readonly string[])[] = []

  return Effect.runPromise(
    Effect.flip(
      find(
        {
          install: reaches => reaches('tools.test') && [reaches('new-a.test'), reaches('new-b.test')].every(Boolean)
        },
        { lists }
      )
    )
  ).then(({ message }) => {
    expect(message).toContain('new-a.test, new-b.test')
    expect(lists).toEqual([['registry.test', 'unused.test', 'tools.test']])
  })
})

test('the page is the one its files give, and has every type', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const page = yield* fs.readFileString(`${projectTypesDirectory}/project-types.md`)
    yield* fs.copy(`${projectTypesDirectory}/project-types`, `${directory}/project-types`)
    yield* writePage(directory, usageDataAddresses)

    expect(yield* fs.readFileString(`${directory}/project-types.md`)).toBe(page)

    for (const { title } of projectTypes.values()) expect(page).toContain(`## ${title}\n`)
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

/** Hosts that serve only the image layers of a registry, by that registry: of no use without it. */
const layerHosts = new Map([['pkg-containers.githubusercontent.com', 'ghcr.io']])

/**
 * Hosts that a download names in place of another, by that other, depending on where it is asked. The types ran in one
 * place and never met them: Docker Hub sent GitHub's runners to this one for some layers.
 */
const standIns = new Map([
  ['docker-images-prod.s3.dualstack.us-east-1.amazonaws.com', 'production.cloudfront.docker.com']
])

test('EnvironmentDefaultHosts has what the types need, in the groups of the page, and nothing else', () =>
  Effect.gen(function* () {
    const results = yield* readResults(projectTypesDirectory)
    const needed = results.flatMap(({ addresses }) => addresses)
    const listed = EnvironmentDefaultHosts.flatMap(({ group, hosts }) => hosts.map(entry => ({ group, ...entry })))
    const names = listed.map(({ host }) => host)

    const installsWith = (host: string) =>
      needed.some(({ address, neededBy }) => address === host && neededBy === 'install')

    const isOfNoUse = (host: string) => {
      const registry = layerHosts.get(host)

      return registry !== undefined && !names.includes(registry)
    }

    // The types only install what they have locked; a note that starts with a host says when a change to that needs it.
    const neededByChanges = results
      .flatMap(({ notes }) => notes)
      .flatMap(note => /^`([^`]+)`.*\badds or updates\b/su.exec(note)?.[1] ?? [])

    const required = [
      ...needed
        .filter(({ address, uploads }) => !isOfNoUse(address) && (uploads === undefined || installsWith(address)))
        .map(({ address }) => address),
      ...neededByChanges
    ]

    expect(neededByChanges).not.toEqual([])
    expect(required.filter(host => !names.includes(host))).toEqual([])
    expect(names.filter(isOfNoUse)).toEqual([])
    expect([...standIns.keys()].filter(host => !names.includes(host))).toEqual([])
    expect(names).toEqual([...new Set(names)])

    for (const { host, group, takesUploads } of listed) {
      const facts = needed.find(({ address }) => address === (standIns.get(host) ?? host))

      if (facts === undefined) expect(neededByChanges).toContain(host)
      else expect({ host, group }).toEqual({ host, group: facts.class })

      expect({ host, hasReason: takesUploads !== undefined }).toEqual({ host, hasReason: facts?.uploads !== undefined })

      if (takesUploads !== undefined) expect({ host, installs: installsWith(host) }).toEqual({ host, installs: true })
      expect(usageDataAddresses).not.toContain(host)
    }
  }).pipe(Effect.provide(BunServices.layer), Effect.runPromise))

test('a page marks uploads, wildcards and usage data, and says why a step cannot pass', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    yield* writeResult(directory, 'example', {
      title: 'Example',
      repository: 'https://github.com/example/example',
      commit: 'c0ffee',
      date: '2026-12-26',
      image: 'sha256:1',
      engine: 'smolvm 1.0.0',
      architecture: 'x64',
      cpus: 2,
      memoryMib: 4096,
      steps: [
        { step: 'install', command: 'install', exitCode: 0, seconds: 3, refused: ['usage.test'] },
        {
          step: 'test',
          command: 'a | b',
          exitCode: 1,
          seconds: 2,
          cannot: 'no browser',
          refused: [],
          closed: ['a (no_name)']
        }
      ],
      addresses: [
        {
          address: '*.push.test',
          class: 'registries and their file hosts',
          wildcard: 'one per region',
          uploads: { how: 'anyone may push', source: 'https://push.test/docs' },
          neededBy: 'install',
          failure: 'reset'
        },
        {
          address: 'versions.test',
          class: 'toolchain downloads',
          countsUse: { how: 'it counts users', source: 'https://versions.test/docs' },
          neededBy: 'install',
          failure: 'reset'
        }
      ],
      notes: ['A note.']
    })
    yield* writePage(directory, ['usage.test'])
    const page = yield* fs.readFileString(`${directory}/project-types.md`)

    expect(yield* readResults(directory)).toHaveLength(1)
    expect(page).toContain(
      '| Example | passes, 3 s | cannot pass | not run | `*.push.test` (uploads), `versions.test` (counts use) |'
    )
    expect(page).toContain(
      '| `*.push.test` | registries and their file hosts | install | `reset` | **takes uploads**: [anyone may push](https://push.test/docs); wildcard: one per region |'
    )
    expect(page).toContain('**counts use**: [it counts users](https://versions.test/docs)')
    expect(page).toContain('The test step cannot pass. It says: `no browser`')
    expect(page).toContain('`usage.test` in install (**usage data**)')
    expect(page).toContain('closed these in test, for the reason given: a (no_name).')
    expect(page).toContain('- A note.')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
