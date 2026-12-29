import { artifact, blockersInBase, runContext, step, waitFor, type BlockersInBase } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

type Read = Extract<BlockersInBase, { readonly status: 'read' }>

const HeldBlocker = Schema.Struct({
  key: Schema.optionalKey(Schema.String),
  integration: Schema.String,
  how: Schema.Literals(['landed', 'merged_in'])
})

/** No blocker's change is only on another plan's integration branch. */
export class NoneElsewhere extends Schema.TaggedClass<NoneElsewhere>()('NoneElsewhere', {}) {}

/** The base has each blocker's change: it landed on the branch the base is made from, or is merged into the base. */
export class BlockersHeld extends Schema.TaggedClass<BlockersHeld>()('BlockersHeld', {
  base: Schema.String,
  blockers: Schema.Array(HeldBlocker)
}) {}

/** The branch the integration branch is made from has the changes, and the integration branch lacks some of them. */
export class BaseBehind extends Schema.TaggedClass<BaseBehind>()('BaseBehind', {
  from: Schema.Struct({ branch: Schema.String, revision: Schema.String }),
  blockers: Schema.Array(Schema.String)
}) {}

/** A merge Kitman was not told of, or one in a Team this Run cannot see, wakes no wait. */
const recheck = '6 hours'

const nameOf = ({ key }: { readonly key?: string | undefined }) => key ?? 'a Task you cannot see'

const listed = (names: readonly string[]) => [...new Set(names)].join(', ')

const waitingText = ({ base, madeFrom }: Read, lacking: Read['blockers'], catchesUp: boolean) =>
  [
    ...lacking.map(
      blocker => `- ${nameOf(blocker)}: its change is on \`${blocker.integration}\`, another plan's branch.`
    ),
    '',
    `This starts once ${catchesUp && madeFrom !== undefined ? `\`${madeFrom.branch}\` has it, or it is merged into \`${base.branch}\`` : `\`${base.branch}\` has it`}. To go on sooner, remove the blocking relation and steer the Run, which has it look again.`
  ].join('\n')

const heldText = ({ base, madeFrom }: Read, held: readonly (typeof HeldBlocker.Type)[]) =>
  held
    .map(blocker =>
      blocker.how === 'landed'
        ? `- ${nameOf(blocker)}: its change landed on \`${madeFrom?.branch ?? base.branch}\`, which \`${base.branch}\` has.`
        : `- ${nameOf(blocker)}: its change is merged into \`${base.branch}\`.`
    )
    .join('\n')

const landing = ({ base, madeFrom, repoBindingId, readAt }: Read) => {
  const mergedInto = (targetBranch: string) => ({
    event: 'change_request.closed',
    filter: { merged: true, targetBranch, repository: repoBindingId },
    since: readAt
  })

  return {
    ...mergedInto(base.branch),
    or: [...(madeFrom === undefined ? [] : [mergedInto(madeFrom.branch)]), { event: 'run.steered', since: readAt }],
    timeout: recheck
  } as const
}

/** A blocker's change is still only on another plan's integration branch, and something may have changed since. */
export class StillMissing extends Schema.TaggedClass<StillMissing>()('StillMissing', { told: Schema.String }) {}

const Ticket = Schema.optional(
  Schema.Struct({ taskId: Schema.String, repoBindingId: Schema.optionalKey(Schema.String) })
).annotate({ description: "A ticket of this plan; the Run's own Task when left out." })

const Pinned = Schema.Boolean.annotate({
  description: 'A plan that waited already pinned the base, so this only says what the base has.'
})

/** Reads once what the base has, and waits for the next merge that may bring what it lacks. */
export const baseLooked = step('baseLooked', {
  payload: {
    ticket: Ticket,
    pinned: Pinned,
    told: Schema.String.annotate({ description: 'The blockers the Run said last that it waits for.' })
  },
  success: Schema.Union([NoneElsewhere, BlockersHeld, BaseBehind, StillMissing]),
  run: ({ ticket, pinned, told }) =>
    Effect.gen(function* () {
      const read = yield* blockersInBase('read', ticket === undefined ? {} : { ticket })

      if (read.status === 'none') return new NoneElsewhere({})
      const { base, madeFrom, blockers } = read
      const catchesUp = ticket !== undefined

      const missing = blockers.filter(({ state }) => state === 'missing' || (state === 'behind' && !catchesUp))

      if (missing.length > 0 && !pinned) {
        const names = listed(missing.map(nameOf))

        if (names !== told)
          yield* artifact('waiting', {
            kind: 'blockers',
            title: `Waiting for ${names}`,
            text: waitingText(read, missing, catchesUp)
          })

        yield* waitFor('landed', landing(read)).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

        return new StillMissing({ told: names })
      }

      const behind = blockers.filter(blocker => blocker.state === 'behind')

      if (behind.length > 0 && madeFrom !== undefined && !pinned)
        return new BaseBehind({ from: madeFrom, blockers: behind.map(nameOf) })

      const held = blockers.flatMap(({ key, integration, state }) =>
        state === 'landed' || state === 'merged_in'
          ? [{ integration, how: state, ...(key === undefined ? undefined : { key }) }]
          : []
      )

      if (held.length === 0) return new NoneElsewhere({})

      yield* artifact('held', {
        kind: 'blockers',
        title: `${base.branch} has ${listed(held.map(nameOf))}`,
        text: heldText(read, held)
      })

      return new BlockersHeld({ base: base.branch, blockers: held })
    })
})

/**
 * Waits until the base has the change of each blocker of the Task that another plan's integration branch took, and says
 * on the Run what it waits on and how the base came to have it. A `ticket` is read against this plan's own integration
 * branch, and its plan catches that branch up when it is behind the branch it is made from.
 */
export const blockersAwaited = step('blockersAwaited', {
  payload: { ticket: Ticket, pinned: Schema.optional(Pinned) },
  success: Schema.Union([NoneElsewhere, BlockersHeld, BaseBehind]),
  run: ({ ticket, pinned = false }) =>
    Effect.gen(function* () {
      let told = ''

      while (true) {
        const looked = yield* baseLooked({ ticket, pinned, told })

        if (looked._tag !== 'StillMissing') return looked
        told = looked.told
      }
    })
})

/**
 * Has a Loop that changes code for its Task wait first. One that goes on with a ChangeRequest does not, as when its Task
 * gets a blocker: its reviewers judge it.
 */
export const taskBased = (input: { readonly taskId?: string | undefined; readonly revision?: string | undefined }) =>
  Effect.gen(function* () {
    if (input.taskId === undefined || (yield* runContext).continuing !== undefined) return

    yield* blockersAwaited(input.revision === undefined ? {} : { pinned: true })
  })
