import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { jsonSchemaOf } from './define'
import { BlockingCycle, PlanTicket, PlanTickets, planTicketsOf, planWaves } from './plan'

const ticket = (key: string, blockedBy: readonly string[] = [], repoBindingId?: string): PlanTicket => ({
  key,
  title: `Ticket ${key}`,
  body: `Build ${key}`,
  acceptanceCriteria: [`${key} works`],
  blockedBy,
  ...(repoBindingId === undefined ? undefined : { repoBindingId })
})

const keys = (waves: readonly (readonly PlanTicket[])[]) => waves.map(wave => wave.map(entry => entry.key))

const decoded = (tickets: readonly PlanTicket[]) => Schema.decodeEffect(PlanTickets)(tickets)

const refusal = (tickets: readonly PlanTicket[]) => Effect.map(Effect.flip(decoded(tickets)), error => error.message)

describe('PlanTickets', () => {
  it.effect('decodes tickets whose blockers are other tickets', () =>
    Effect.gen(function* () {
      expect(yield* decoded([ticket('api'), ticket('web', ['api'])])).toHaveLength(2)
    })
  )

  it.effect('decodes a ticket with a Promise and Out of scope list, and one without', () =>
    Effect.gen(function* () {
      const scoped = { ...ticket('api'), promise: 'Admins log in with SSO.', outOfScope: ['SAML'] }

      expect(yield* decoded([scoped, ticket('web')])).toEqual([scoped, ticket('web')])
    })
  )

  it.effect('decodes a ticket with literal planned paths and refuses invalid ones', () =>
    Effect.gen(function* () {
      const valid = {
        ...ticket('api'),
        paths: ['src/api.ts', 'packages/core/src/task.ts', 'README.md', 'src/a..b.ts', '.github/workflows/ci.yml']
      }

      expect(yield* decoded([valid, { ...ticket('empty'), paths: [] }, ticket('none')])).toEqual([
        valid,
        { ...ticket('empty'), paths: [] },
        ticket('none')
      ])

      const hundred = Array.from({ length: 100 }, (_, index) => `src/file-${index}.ts`)

      expect(yield* decoded([{ ...ticket('max'), paths: hundred }])).toHaveLength(1)

      const invalidCases = [
        ['empty path', ['']],
        ['absolute path', ['/etc/passwd']],
        ['dot-dot alone', ['..']],
        ['leading dot-dot', ['../secret.ts']],
        ['middle dot-dot', ['src/../secret.ts']],
        ['trailing dot-dot', ['src/..']],
        ['trailing slash', ['src/api/']],
        ['asterisk glob', ['src/*.ts']],
        ['question mark glob', ['src/a?.ts']],
        ['left bracket glob', ['src/[a].ts']],
        ['right bracket glob', ['src/a].ts']],
        ['left brace glob', ['src/{a,b}.ts']],
        ['right brace glob', ['src/a}.ts']],
        ['more than 100 paths', Array.from({ length: 101 }, (_, index) => `src/file-${index}.ts`)]
      ] as const

      for (const [label, paths] of invalidCases) {
        const message = yield* refusal([{ ...ticket('bad'), paths }])

        expect({ label, refused: message !== undefined }).toEqual({ label, refused: true })
      }
    })
  )

  it.effect('refuses a ticket blocked by a ticket that does not exist', () =>
    Effect.gen(function* () {
      expect(yield* refusal([ticket('web', ['api'])])).toContain(
        'Ticket "web" is blocked by "api", which is not a ticket'
      )
    })
  )

  it.effect('refuses two tickets with the same key', () =>
    Effect.gen(function* () {
      expect(yield* refusal([ticket('api'), ticket('api')])).toContain('Two tickets have the key "api"')
    })
  )

  it.effect('refuses tickets that block each other, or one that blocks itself', () =>
    Effect.gen(function* () {
      expect(yield* refusal([ticket('api'), ticket('web', ['cli']), ticket('cli', ['web'])])).toContain(
        'These tickets block each other in a cycle, so none can start: web, cli'
      )
      expect(yield* refusal([ticket('api', ['api'])])).toContain('so none can start: api')
    })
  )

  it.effect('of a ticket that asks more refuse one without it, and the same blockers', () =>
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(
        planTicketsOf(Schema.Struct({ ...PlanTicket.fields, promise: Schema.String }))
      )

      const promised = { ...ticket('web', ['api']), promise: 'Admins log in.' }

      expect((yield* Effect.flip(decode([ticket('api')]))).message).toContain('promise')
      expect((yield* Effect.flip(decode([promised]))).message).toContain('which is not a ticket')
      expect(yield* decode([{ ...promised, blockedBy: [] }])).toHaveLength(1)
    })
  )

  it.effect('has a JSON Schema an agent can be given', () =>
    Effect.gen(function* () {
      expect((yield* jsonSchemaOf('plan', PlanTickets)).type).toBe('array')
    })
  )
})

describe('planWaves', () => {
  it.effect('puts each ticket in the wave after its last blocker', () =>
    Effect.gen(function* () {
      const waves = yield* planWaves([
        ticket('docs', ['web']),
        ticket('web', ['api']),
        ticket('api'),
        ticket('cli', ['api']),
        ticket('schema')
      ])

      expect(keys(waves)).toEqual([['api', 'schema'], ['web', 'cli'], ['docs']])
    })
  )

  it.effect('groups a wave by RepoBinding', () =>
    Effect.gen(function* () {
      const waves = yield* planWaves([ticket('web', [], 'repo-b'), ticket('api', [], 'repo-a'), ticket('lib')])

      expect(keys(waves)).toEqual([['lib', 'api', 'web']])
    })
  )

  it.effect('fails with the tickets of a blocking cycle', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(planWaves([ticket('api'), ticket('web', ['cli']), ticket('cli', ['web'])]))

      expect(error).toBeInstanceOf(BlockingCycle)
      expect(error.message).toBe('These tickets block each other in a cycle, so none can start: web, cli')
    })
  )
})
