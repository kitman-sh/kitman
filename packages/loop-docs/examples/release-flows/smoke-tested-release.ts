// #region smoke-tested-release
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { loops, steps } from '@kitman-sh/software-engineering'
import { claim, command, defineLoop, runContext } from '@kitman-sh/sdk/loop'

export const smokeTestedRelease = defineLoop({
  id: 'smoke-tested-release',
  version: '1.0.0',
  title: 'Smoke-tested release',
  input: loops.release.input,
  output: Schema.Struct({ status: Schema.String, tag: Schema.optional(Schema.String) }),
  agents: { releaser: 'releaser' },
  checkout: 'read',
  capabilities: [...loops.release.capabilities, 'run_command'],
  run: input =>
    Effect.gen(function* () {
      const { revision } = yield* steps.gate(input.revision === undefined ? {} : { revision: input.revision })
      const { repository } = yield* runContext

      // One Release of a repository picks a version at a time, as the shipped Release holds it.
      yield* claim('repository', { resource: `release:${repository?.repoBinding.id}`, keep: 'run' })

      const cut = yield* steps.cut({ input, revision })
      let drafted = yield* steps.notes({ cut, revision })
      let answer = yield* steps.approve({ tag: cut.tag, notes: drafted.notes, head: revision })

      while (answer._tag === 'Edit') {
        drafted = yield* steps.notes({ cut, revision, redraft: { drafted, edit: answer.edit } })
        answer = yield* steps.approve({ tag: cut.tag, notes: drafted.notes, head: revision })
      }

      const smoke = yield* command('smoke', { run: 'smoke', args: [cut.tag], revision })

      if (smoke.status !== 'exited' || smoke.exitCode !== 0) return { status: 'smoke_failed', tag: cut.tag }

      const published = yield* steps.publish({
        tag: cut.tag,
        revision,
        title: drafted.title,
        notes: drafted.notes,
        previousTag: cut.previousTag
      })

      return { status: 'published', tag: published.tag }
    }).pipe(
      Effect.catchTags({
        GateFailed: () => Effect.succeed({ status: 'gate_failed' }),
        ServicesNotStarted: () => Effect.succeed({ status: 'services_not_started' }),
        NothingToRelease: () => Effect.succeed({ status: 'nothing_to_release' }),
        VersionTaken: () => Effect.succeed({ status: 'version_taken' }),
        Rejected: () => Effect.succeed({ status: 'rejected' }),
        TagTaken: () => Effect.succeed({ status: 'tag_taken' })
      })
    )
})
// #endregion
