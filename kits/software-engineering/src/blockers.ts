import { artifact, blockersInBase, runContext, step, syncBase, waitFor, type BlockersInBase } from '@kitman-sh/sdk/loop'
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

/** The base lacks some of the changes, and the branch to bring it up to date with has them. */
export class BaseBehind extends Schema.TaggedClass<BaseBehind>()('BaseBehind', {
  base: Schema.String,
  from: Schema.Struct({ branch: Schema.String, revision: Schema.String }),
  blockers: Schema.Array(Schema.String)
}) {}

/** The Run's branch could not take in the branch that has what its Task's blockers changed. */
export class BlockersConflict extends Schema.TaggedError<BlockersConflict>()('BlockersConflict', {
  message: Schema.String
}) {}

/** A merge Kitman was not told of, or one in a Team this Run cannot see, wakes no wait. */
const recheck = '6 hours'

const nameOf = ({ key }: { readonly key?: string | undefined }) => key ?? 'a Task you cannot see'

const listed = (names: readonly string[]) => [...new Set(names)].join(', ')

const baseNameOf = ({ base, madeFrom, start }: Read) =>
  start === 'own_work' && base.branch === madeFrom?.branch
    ? `${base.branch} at ${base.revision.slice(0, 12)}`
    : base.branch

const lackingLines = ({ madeFrom }: Read, lacking: Read['blockers']) =>
  lacking.map(blocker =>
    blocker.state === 'behind' && madeFrom !== undefined
      ? `- ${nameOf(blocker)}: its change is on \`${madeFrom.branch}\`.`
      : `- ${nameOf(blocker)}: its change is on \`${blocker.integration}\`, another plan's branch.`
  )

const waitingText = (read: Read, lacking: Read['blockers'], itself: boolean) =>
  [
    ...lackingLines(read, lacking),
    '',
    `This starts once ${itself && read.madeFrom !== undefined ? `\`${read.madeFrom.branch}\` has it, or it is merged into \`${read.base.branch}\`` : `\`${read.base.branch}\` has it`}. To go on sooner, remove the blocking relation and steer the Run, which has it look again.`
  ].join('\n')

const heldText = (read: Read, held: readonly (typeof HeldBlocker.Type)[]) =>
  held
    .map(blocker =>
      blocker.how === 'landed'
        ? `- ${nameOf(blocker)}: its change landed on \`${read.madeFrom?.branch ?? read.base.branch}\`, which \`${baseNameOf(read)}\` has.`
        : `- ${nameOf(blocker)}: its change is merged into \`${baseNameOf(read)}\`.`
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

/** Reads once what the base has, and waits for the next merge that may bring what it lacks. */
export const baseLooked = step('baseLooked', {
  payload: {
    ticket: Ticket,
    told: Schema.String.annotate({ description: 'The blockers the Run said last that it waits for.' })
  },
  success: Schema.Union([NoneElsewhere, BlockersHeld, BaseBehind, StillMissing]),
  run: ({ ticket, told }) =>
    Effect.gen(function* () {
      const read = yield* blockersInBase('read', ticket === undefined ? {} : { ticket })

      if (read.status === 'none') return new NoneElsewhere({})
      const { base, madeFrom, start, blockers } = read
      // A plan may bring its integration branch up to date itself, and any Run its own work.
      const itself = ticket !== undefined || start === 'own_work'
      // The plan that chose this commit waited for the blockers, so nothing here is waited for again.
      const awaited = start === 'awaited'

      const missing = blockers.filter(({ state }) => state === 'missing' || (state === 'behind' && !itself))

      if (missing.length > 0 && !awaited) {
        const names = listed(missing.map(nameOf))

        if (names !== told)
          yield* artifact('waiting', {
            kind: 'blockers',
            title: `Waiting for ${names}`,
            text: waitingText(read, missing, itself)
          })

        yield* waitFor('landed', landing(read)).pipe(Effect.catchTag('WaitTimedOut', () => Effect.void))

        return new StillMissing({ told: names })
      }

      const behind = blockers.filter(blocker => blocker.state === 'behind')

      if (behind.length > 0 && madeFrom !== undefined && !awaited)
        return new BaseBehind({
          base: baseNameOf(read),
          from: madeFrom,
          blockers: [...new Set(behind.map(nameOf))]
        })

      const lacking = blockers.filter(({ state }) => state === 'missing' || state === 'behind')

      if (lacking.length > 0)
        yield* artifact('lacking', {
          kind: 'blockers',
          title: `Started without ${listed(lacking.map(nameOf))} in the history of ${base.branch}`,
          text: [
            ...lackingLines(read, lacking),
            '',
            'The plan that called this Run waited for its blockers before it chose the commit this starts from.'
          ].join('\n')
        })

      const held = blockers.flatMap(({ key, integration, state }) =>
        state === 'landed' || state === 'merged_in'
          ? [{ integration, how: state, ...(key === undefined ? undefined : { key }) }]
          : []
      )

      if (held.length === 0) return new NoneElsewhere({})

      yield* artifact('held', {
        kind: 'blockers',
        title: `${baseNameOf(read)} has ${listed(held.map(nameOf))}`,
        text: heldText(read, held)
      })

      return new BlockersHeld({ base: base.branch, blockers: held })
    })
})

/**
 * Waits until the base has the change of each blocker of the Task that another plan's integration branch took, and says
 * on the Run what it waits on and how the base came to have it. A `ticket` is read against this plan's own integration
 * branch. The base comes back behind when the caller may bring it up to date itself: that integration branch, or the
 * Run's own earlier work.
 */
export const blockersAwaited = step('blockersAwaited', {
  payload: { ticket: Ticket },
  success: Schema.Union([NoneElsewhere, BlockersHeld, BaseBehind]),
  run: ({ ticket }) =>
    Effect.gen(function* () {
      let told = ''

      while (true) {
        const looked = yield* baseLooked({ ticket, told })

        if (looked._tag !== 'StillMissing') return looked
        told = looked.told
      }
    })
})

/**
 * Has a Loop that changes code for its Task wait first, and brings an earlier Run's branch or a commit it starts from up
 * to date when only the branch that merges into has a blocker's change. A Run that goes on with a ChangeRequest does
 * not wait, as when its Task gets a blocker: its reviewers judge it. The Loop has an `implementer` agent.
 */
export const taskBased = ({ taskId }: { readonly taskId?: string | undefined }) =>
  Effect.gen(function* () {
    if (taskId === undefined || (yield* runContext).continuing !== undefined) return

    const awaited = yield* blockersAwaited({})

    if (awaited._tag !== 'BaseBehind') return

    const { base, from, blockers } = awaited
    const names = blockers.join(', ')
    const synced = yield* syncBase('blockers-sync', { agent: 'implementer', target: from.branch })

    if (synced.status === 'conflict')
      return yield* new BlockersConflict({
        message: `${base} lacks ${names}, and merging ${from.branch}, which has it, conflicts on ${synced.files.join(', ')}: ${synced.reason}`
      })

    yield* artifact('blockers-synced', {
      kind: 'blockers',
      title: `${from.branch}, which has ${names}, is merged in`,
      text: `This started from \`${base}\`, which lacked what ${names} changed. That landed on \`${from.branch}\`, now merged into this Run's branch.`
    })
  })

/**
 * Has a plan for a Task wait first, also one that goes on with its docs ChangeRequest: its tickets build on a branch made
 * from `from`, wherever its own checkout starts.
 */
export const planBased = Effect.gen(function* () {
  if ((yield* runContext).task === undefined) return

  const awaited = yield* blockersAwaited({})

  if (awaited._tag !== 'BaseBehind') return

  const names = awaited.blockers.join(', ')

  yield* artifact('blockers-held', {
    kind: 'blockers',
    title: `${awaited.from.branch} has ${names}`,
    text: `What ${names} changed landed on \`${awaited.from.branch}\`, which this plan's integration branch is made from.`
  })
})
