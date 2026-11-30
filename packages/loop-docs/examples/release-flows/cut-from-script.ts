// #region cut-from-script
import * as Effect from 'effect/Effect'
import { Cut, loops, steps, VersionTaken } from '@kitman-sh/software-engineering'
import { command, compare, defineLoop, versions } from '@kitman-sh/sdk/loop'

const cutFromScript = ({ input, revision }: typeof steps.cut.payloadSchema.Type) =>
  Effect.gen(function* () {
    const previousTag = (yield* versions('tags', { revision })).previous?.tag ?? null
    const asked = yield* command('next-version', { run: 'next-version', args: [previousTag ?? 'none'], revision })
    const tag = input.tag ?? (asked.status === 'exited' && asked.exitCode === 0 ? asked.lastLine.trim() : '')

    if (tag === '') return yield* new VersionTaken({ reason: 'next-version gave no version' })

    const contents =
      previousTag === null ? undefined : (yield* compare('contents', { base: previousTag, head: revision })).ahead

    return new Cut({
      tag,
      previousTag,
      changeRequests: contents?.changeRequests ?? [],
      unlinked: contents?.unlinked ?? 0
    })
  })

export const release = defineLoop({
  ...loops.release,
  capabilities: [...loops.release.capabilities, 'run_command'],
  provide: steps.cut.layer(cutFromScript)
})
// #endregion
