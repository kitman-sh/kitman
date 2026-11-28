import { describe, expect, it } from '@effect/vitest'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { ProgramJournal } from './engine'
import { networkGuard, programSecrets } from './host'

// SAFETY: a lease the test double never reads.
const lease = { workUnitId: 'wu-1', leaseId: 'lease-1', fencingToken: '1', runnerReplicaId: 'replica-1' } as never

const rpc = (secrets: Effect.Effect<Record<string, string>, RunnerRpcError>) => {
  const finished: unknown[] = []

  return {
    finished,
    // SAFETY: a test double; programSecrets calls only these two.
    rpc: {
      programSecrets: () => secrets,
      finishProgram: (input: { readonly outcome: unknown }) => Effect.sync(() => void finished.push(input.outcome))
    } as never
  }
}

describe('programSecrets', () => {
  it.effect('fails the Run, saying why, when Kitman refuses its Secrets', () =>
    Effect.gen(function* () {
      const refused = rpc(
        Effect.fail(
          new RunnerRpcError({ code: 'secret_missing', message: 'No value for the Secrets TOKEN', status: 400 })
        )
      )

      expect(yield* programSecrets(refused.rpc, lease)).toEqual(Option.none())
      expect(refused.finished).toEqual([
        { status: 'failed', failureSummary: 'Kitman refused the Loop its Secrets: No value for the Secrets TOKEN' }
      ])
    })
  )

  it.effect('leaves the Run alone when the lease is gone, and hands over the Secrets it reads', () =>
    Effect.gen(function* () {
      const gone = rpc(
        Effect.fail(
          new RunnerRpcError({ code: 'stale_lease', message: 'Orchestration lease does not match', status: 409 })
        )
      )

      expect(yield* Effect.flip(programSecrets(gone.rpc, lease))).toMatchObject({ code: 'stale_lease' })
      expect(gone.finished).toEqual([])
      expect(yield* programSecrets(rpc(Effect.succeed({ TOKEN: 't' })).rpc, lease)).toEqual(Option.some({ TOKEN: 't' }))
    })
  )
})

describe('networkGuard', () => {
  const fetched: string[] = []

  const fetch = (resource: string | URL | Request) => {
    const url = resource instanceof Request ? resource.url : resource instanceof URL ? resource.href : resource

    return Promise.resolve(void fetched.push(url)).then(() =>
      url.endsWith('/moved')
        ? new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/landed' } })
        : new Response('ok')
    )
  }

  const journal = () => {
    const finished: Array<'suspended' | Parameters<ProgramJournal['finish']>[0]> = []

    const value = {
      suspend: Effect.sync(() => void finished.push('suspended')),
      finish: (outcome: Parameters<ProgramJournal['finish']>[0]) => Effect.sync(() => void finished.push(outcome))
    }

    return { finished, value }
  }

  it.effect('fails the Run on a call to an undeclared host, naming it, and lets a declared host through', () =>
    Effect.gen(function* () {
      const guard = networkGuard({
        hosts: ['kitman.test', 'api.example.com'],
        undeclared: 'fail',
        fetch,
        warn: () => {}
      })

      const { finished, value } = journal()

      expect(
        yield* Effect.promise(() => guard.fetch('https://api.example.com/v1').then(response => response.text()))
      ).toBe('ok')

      const refused = yield* Effect.promise(() => guard.fetch(new URL('https://evil.test/steal')).then(String, String))

      expect(refused).toContain('evil.test')
      expect(fetched).toEqual(['https://api.example.com/v1'])

      yield* guard.journal(value).finish({ status: 'completed', output: {} })

      expect(finished).toEqual([
        {
          status: 'failed',
          failureSummary:
            'The program called evil.test, a host its Loop does not declare. Add it to `network` in defineLoop.'
        }
      ])
    })
  )

  it.effect('on a personal Runner, warns once per undeclared host and does not block it', () =>
    Effect.gen(function* () {
      const warned: string[] = []

      const guard = networkGuard({
        hosts: ['kitman.test'],
        undeclared: 'warn',
        fetch,
        warn: line => void warned.push(line)
      })

      const { finished, value } = journal()

      yield* Effect.promise(() => guard.fetch('https://other.test/a'))
      yield* Effect.promise(() => guard.fetch('https://other.test/b'))
      yield* guard.journal(value).suspend

      expect(fetched).toContain('https://other.test/b')
      expect(warned).toEqual([
        'The program called other.test, a host its Loop does not declare. Add it to `network` in defineLoop; a shared Runner refuses it.'
      ])
      expect(finished).toEqual(['suspended'])
    })
  )

  it.effect(
    'checks each redirect hop, failing the Run on an undeclared one and warning about it on a personal Runner',
    () =>
      Effect.gen(function* () {
        fetched.length = 0

        const warned: string[] = []
        const strict = networkGuard({ hosts: ['kitman.test'], undeclared: 'fail', fetch, warn: () => {} })
        const { finished, value } = journal()

        const refused = yield* Effect.promise(() => strict.fetch('https://kitman.test/moved').then(String, String))

        expect(refused).toContain('elsewhere.test')
        expect(fetched).toEqual(['https://kitman.test/moved'])

        yield* strict.journal(value).finish({ status: 'completed', output: {} })

        expect(finished).toMatchObject([
          { status: 'failed', failureSummary: expect.stringContaining('elsewhere.test') }
        ])

        const lenient = networkGuard({
          hosts: ['kitman.test'],
          undeclared: 'warn',
          fetch,
          warn: line => void warned.push(line)
        })

        const landed = yield* Effect.promise(() =>
          lenient.fetch('https://kitman.test/moved').then(response => response.text())
        )

        expect(landed).toBe('ok')
        expect(fetched.at(-1)).toBe('https://elsewhere.test/landed')
        expect(warned).toEqual([expect.stringContaining('elsewhere.test')])
      })
  )

  describe('following a redirect as fetch does', () => {
    const recording = (onFirstHop: () => void = () => {}) => {
      const sent: Array<{ method: string; url: string; headers: Record<string, string> }> = []

      const routes = new Map([
        ['/to-other', { status: 307, location: 'https://other.test/end' }],
        ['/see-other', { status: 303, location: '/end' }],
        ['/found', { status: 302, location: '/end' }]
      ])

      const fetch = (resource: string | URL | Request) => {
        // SAFETY: the guard passes every hop as a Request.
        const request = resource as Request
        const { pathname } = new URL(request.url)

        sent.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers) })

        if (request.signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
        const redirect = routes.get(pathname)

        if (redirect === undefined) return Promise.resolve(new Response(request.method === 'HEAD' ? null : 'ok'))
        onFirstHop()

        return Promise.resolve(
          new Response(null, { status: redirect.status, headers: { location: redirect.location } })
        )
      }

      const guard = networkGuard({ hosts: ['kitman.test', 'other.test'], undeclared: 'fail', fetch, warn: () => {} })

      return { sent, guard }
    }

    it.effect('drops credentials on a hop to another origin, declared or not', () =>
      Effect.gen(function* () {
        const { sent, guard } = recording()

        yield* Effect.promise(() =>
          guard.fetch('https://kitman.test/to-other', {
            headers: { authorization: 'a', cookie: 'c', 'proxy-authorization': 'p', 'x-trace': 't' }
          })
        )

        expect(sent.at(-1)).toEqual({ method: 'GET', url: 'https://other.test/end', headers: { 'x-trace': 't' } })
      })
    )

    it.effect('keeps HEAD across a 303, and turns a POST into a GET without its body headers', () =>
      Effect.gen(function* () {
        const { sent, guard } = recording()

        yield* Effect.promise(() => guard.fetch('https://kitman.test/see-other', { method: 'HEAD' }))

        expect(sent.at(-1)?.method).toBe('HEAD')

        for (const path of ['/see-other', '/found']) {
          yield* Effect.promise(() =>
            guard.fetch(`https://kitman.test${path}`, {
              method: 'POST',
              body: '{}',
              headers: { 'content-type': 'application/json', 'x-trace': 't' }
            })
          )

          expect(sent.at(-1)).toEqual({ method: 'GET', url: 'https://kitman.test/end', headers: { 'x-trace': 't' } })
        }
      })
    )

    it.effect('stops at the next hop once the caller aborts', () => {
      const controller = new AbortController()
      const { guard } = recording(() => controller.abort())

      return Effect.gen(function* () {
        const settled = yield* Effect.promise(() =>
          guard.fetch('https://kitman.test/see-other', { signal: controller.signal }).then(
            () => 'completed',
            (error: Error) => error.name
          )
        )

        expect(settled).toBe('AbortError')
      })
    })
  })
})
