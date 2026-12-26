import { describe, expect, it } from '@effect/vitest'
import * as Cause from 'effect/Cause'
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core/errors'
import { SqlError, UnknownError } from 'effect/sql/SqlError'
import { toApiError } from './http-error'
import { loggedFailure } from './logged-failure'

const postgresError = (fields: Record<string, string>) =>
  Object.assign(new Error(fields.message), { severity: 'ERROR', ...fields })

describe('loggedFailure', () => {
  it('keeps the query and why it failed, and leaves out the params however the error is wrapped', () => {
    const failure = new EffectDrizzleQueryError({
      query: 'insert into "transcript_entries" ("event_json") values ($1)',
      params: ['line one\nline two of the token'],
      cause: postgresError({ code: '22P05', message: 'unsupported Unicode escape sequence', routine: 'report_json' })
    })

    for (const wrapped of [failure, toApiError(failure), Cause.fail(failure), Cause.die(toApiError(failure))]) {
      const text = loggedFailure(wrapped)

      expect(text).toContain('insert into "transcript_entries"')
      expect(text).toContain('Postgres 22P05: unsupported Unicode escape sequence routine=report_json')
      expect(text).not.toContain('line one')
      expect(text).not.toContain('of the token')
    }

    expect(toApiError(failure).message).toContain('insert into "transcript_entries"')
    expect(toApiError(failure).message).not.toContain('line one')
  })

  it("leaves out Postgres's own quotes of a value, and keeps where a constraint failed", () => {
    const refused = postgresError({
      code: '22P02',
      message: 'invalid input syntax for type uuid: "the token"',
      detail: 'the token',
      where: 'the token'
    })

    expect(loggedFailure(refused)).toBe('Postgres 22P02: invalid input syntax for type uuid: "…"')

    const clash = postgresError({
      code: '23505',
      message: 'duplicate key value violates unique constraint "runs_pkey"',
      detail: 'Key (id)=(the token) already exists.',
      constraint: 'runs_pkey',
      table: 'runs'
    })

    expect(loggedFailure(clash)).toBe(
      'Postgres 23505: duplicate key value violates unique constraint "runs_pkey" table=runs constraint=runs_pkey'
    )
  })

  it('keeps a plain error and where it was thrown', () => {
    const text = loggedFailure(new Error('Claimed agent Step has no lease'))

    expect(text).toContain('Error: Claimed agent Step has no lease')
    expect(text).toMatch(/\n\s+at /)
  })

  it('leaves out a param whose lines look like stack frames, and keeps the real frames', () => {
    const params = ['first line\n    at second (line.ts:1:1)\n    at the token (line.ts:2:2)']

    const failure = new EffectDrizzleQueryError({
      query: 'update "step_attempts" set "failure_summary" = $1',
      params,
      cause: new Error('the connection dropped')
    })

    const carrier = new Error(failure.message)

    for (const wrapped of [failure, toApiError(carrier), toApiError(failure), Cause.fail(failure)]) {
      const text = loggedFailure(wrapped)

      expect(text).toContain('params: left out')
      expect(text).not.toContain('line.ts')
      expect(text).not.toContain('the token')
      expect(text).toMatch(/\n\s+at /)
    }
  })

  it('leaves the params out of a failure that is only text', () => {
    const text = 'Failed query: insert into x\nparams: the token'

    for (const wrapped of [text, Cause.die(text), new Error('wrap', { cause: text }), toApiError(text)]) {
      expect(loggedFailure(wrapped)).toContain('insert into x')
      expect(loggedFailure(wrapped)).not.toContain('the token')
    }
  })

  it('keeps where a wrapped failure was thrown, as well as where it was wrapped', () => {
    const thrownInTheStore = () => new Error('The row is gone')
    const wrappedAtTheEdge = () => toApiError(thrownInTheStore())

    for (const wrapped of [wrappedAtTheEdge(), Cause.fail(wrappedAtTheEdge()), Cause.die(wrappedAtTheEdge())]) {
      const text = loggedFailure(wrapped)

      expect(text).toMatch(/at thrownInTheStore/)
      expect(text).toMatch(/at wrappedAtTheEdge/)
    }
  })

  it('logs each line of a database failure once, however it is wrapped', () => {
    const failure = new EffectDrizzleQueryError({
      query: 'insert into "transcript_entries" ("event_json") values ($1)',
      params: ['the token'],
      cause: new SqlError({
        reason: new UnknownError({
          cause: postgresError({
            code: '23514',
            message: 'check constraint failed',
            constraint: 'entry_shape'
          }),
          message: 'Failed to execute statement'
        })
      })
    })

    for (const wrapped of [failure, toApiError(failure), Cause.fail(toApiError(failure))]) {
      const logged = loggedFailure(wrapped).split('\n')

      expect(logged).toEqual([...new Set(logged)])
      expect(logged.filter(line => line.includes('insert into'))).toHaveLength(1)
      expect(logged.filter(line => line.includes('Postgres 23514'))).toHaveLength(1)
      expect(logged.filter(line => line.includes('Failed to execute statement'))).toHaveLength(1)
    }
  })

  it('keeps where a defect was thrown', () => {
    const text = loggedFailure(Cause.die(new TypeError('x is not a function')))

    expect(text).toContain('TypeError: x is not a function')
    expect(text).toMatch(/\n\s+at /)
  })

  it('says something of a failure that is no Error, without its values', () => {
    expect(loggedFailure({ message: 'it broke', secret: 'the token' })).toBe(
      'A failure that is no Error with fields message, secret it broke'
    )
    expect(loggedFailure(Cause.die(7))).toBe('A failure that is no Error')
    expect(loggedFailure(undefined)).toBe('A failure that is no Error')
  })
})
