import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { defineLoop } from './define'
import { syncBase, syncBaseCleanly } from './sync'
import { testLoop } from './test-loop'

const syncing = defineLoop({
  id: 'syncing',
  title: 'Syncing',
  input: Schema.Struct({}),
  output: Schema.String,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work'],
  run: () =>
    Effect.map(syncBase('sync', { agent: 'implementer', target: 'main' }), synced =>
      synced.status === 'conflict' ? `conflict in ${synced.files.join(', ')}` : synced.status
    )
})

const keeping = defineLoop({
  id: 'keeping',
  title: 'Keeping',
  input: Schema.Struct({}),
  output: Schema.String,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work'],
  run: () =>
    Effect.map(syncBaseCleanly('sync', { agent: 'implementer', target: 'main' }), synced =>
      synced.status === 'unsettled' ? `left ${synced.files.join(', ')}` : synced.status
    )
})

describe('syncBaseCleanly', () => {
  it.effect(
    'has the Runner drop a merge that needs settling, and tells an agent of an older Runner to settle nothing',
    () =>
      Effect.gen(function* () {
        const run = yield* testLoop(keeping, {
          input: {},
          outputs: { sync: { status: 'unsettled', files: ['a.ts'], reason: 'both sides changed it' } }
        })

        expect(run.result).toEqual(Exit.succeed('left a.ts'))
        expect(run.agentLaunches).toMatchObject([{ mergeTarget: 'main', leavesConflicts: true }])
        expect(run.agentLaunches[0]?.prompt).toContain('Settle nothing and change no file. Answer unsettled')
        expect(Object.keys(run.journal.deferreds)).toEqual(['sync/sync'])
      })
  )
})

describe('syncBase', () => {
  it.effect('has the Runner merge the target, its agent settle conflicts, and never rebase or force-push', () =>
    Effect.gen(function* () {
      const run = yield* testLoop(syncing, { input: {}, outputs: { sync: { status: 'up_to_date' } } })
      const prompt = run.agentLaunches[0]?.prompt ?? ''

      expect(run.agentLaunches[0]?.mergeTarget).toBe('main')
      expect(prompt).toContain('Kitman merged `origin/main` into this branch')
      expect(prompt).toContain('answer conflict with the files and why: Kitman then aborts the whole merge')
      expect(prompt).not.toContain('git fetch')
      expect(prompt).toContain('Never rebase, reset or force-push')
      expect(prompt).toContain('Kitman starts you only when the merge conflicts, or when it merged cleanly and')
      expect(prompt).toContain(
        "before you answer merged, run the `after-merge` command the note names, if it names one, and otherwise what the repository's agent instructions (`AGENTS.md` or `CLAUDE.md`, already in your context) name for after merging the target branch"
      )
      expect(prompt).toContain('regenerate each generated file whose source the merge changed, such as API contracts')
      expect(prompt).toContain('Do not search the repository for these steps')
      // Journaled apart from the work's agent Steps, so the host hands it no steers or Corrections.
      expect(Object.keys(run.journal.deferreds)).toEqual(['sync/sync'])
    })
  )
})
