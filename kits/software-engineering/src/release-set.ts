import {
  ask,
  call,
  type CalledLoop,
  type ChildFailed,
  defineLoop,
  ReleaseScope,
  step,
  type StepFailed
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { clipDecisionText, decisionTable } from './decision-table'
import releaseLoop, { ReleaseDraft } from './release'

/** One repository a closed Milestone or Mission ships, as `release.due` names it for the set. */
export const SetRepository = Schema.Struct({
  repoBindingId: Schema.String,
  repository: Schema.optionalKey(Schema.String).annotate({
    description: "The repository's name, such as acme/app, which `order` can name it by."
  }),
  releaseScope: Schema.optionalKey(ReleaseScope),
  closesMission: Schema.optionalKey(Schema.Boolean),
  reopened: Schema.optionalKey(Schema.Boolean),
  branch: Schema.optionalKey(Schema.String).annotate({ description: 'The branch to gate and tag there.' })
})

export type SetRepository = typeof SetRepository.Type

/** Why the set cannot be released: a repository listed twice. */
const setProblem = (input: { readonly repositories: readonly SetRepository[] }) => {
  const ids = input.repositories.map(repository => repository.repoBindingId)

  return new Set(ids).size === ids.length || 'each repository is listed once'
}

export const ReleaseSetInput = Schema.Struct({
  repositories: Schema.Array(SetRepository).check(Schema.isMinLength(1)).annotate({
    description: 'The repositories to release together, each once; Kitman names them when release.due starts the Run.'
  }),
  order: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'The order repositories are tagged and deployed in, by repoBindingId or name; those it leaves out follow in the order given, and a name of no listed repository is skipped, so a Mission-wide order fits a set that shipped in only some of them.'
  }),
  together: Schema.optional(Schema.Boolean).annotate({
    description:
      "Set as a Mission's Input Default: Kitman then records one release.due for all its repositories, which starts this Loop, in place of one each, which starts Release."
  }),
  releaseScope: Schema.optional(ReleaseScope).annotate({
    description: 'The Milestone or Mission whose completion started this release, and every Task it ships.'
  })
}).check(Schema.makeFilter(setProblem))

type Input = typeof ReleaseSetInput.Type

/** How each repository's Release ended, or that it was not started. */
const RepositoryResult = Schema.Struct({
  repoBindingId: Schema.String,
  repository: Schema.optionalKey(Schema.String),
  status: Schema.String.annotate({
    description: "Its Release's status, failed when its Release failed, or not_started."
  }),
  reason: Schema.String,
  tag: Schema.optionalKey(Schema.String),
  tagged: Schema.Union([Schema.Boolean, Schema.Literal('unknown')]).annotate({
    description: 'unknown when its Release failed, which may have been after it tagged.'
  }),
  deployed: Schema.Boolean
})

type RepositoryResult = typeof RepositoryResult.Type

export const ReleaseSetOutput = Schema.Struct({
  status: Schema.Literals([
    /** Every repository tagged and released. */
    'released',
    /** A repository's gate failed: nothing was tagged anywhere. */
    'gate_failed',
    /** A repository's Release cut no version or ended before its notes: nothing was tagged anywhere. */
    'not_drafted',
    'rejected',
    /** The first repository's Release ended without tagging: nothing was tagged anywhere. */
    'not_released',
    /** Some repositories tagged and others did not, a deploy failed after tagging, or a Release failed that may have tagged; none was undone. */
    'partly_released'
  ]).annotate({ description: 'released, gate_failed, not_drafted, rejected, not_released or partly_released.' }),
  reason: Schema.String.annotate({
    description: 'Which repositories tagged and deployed and which did not, or why none did.'
  }),
  repositories: Schema.Array(RepositoryResult).annotate({
    description: 'Each repository in the order it was tagged and deployed: whether it tagged, and whether it deployed.'
  })
})

type Output = typeof ReleaseSetOutput.Type

/** Release's Output, as this Loop reads it. */
const ReleaseEnd = Schema.Struct({
  status: Schema.String,
  reason: Schema.String,
  tag: Schema.optionalKey(Schema.String),
  drafted: Schema.optionalKey(ReleaseDraft)
})

type ReleaseEnd = typeof ReleaseEnd.Type

/** A Release Child Run that failed, rather than ending with a status, as this Loop records it. */
const failedStatus = 'failed'

/** A Release that failed outright: the set records it, and what it may have tagged, rather than failing with it. */
const failedRelease = (failure: ChildFailed | StepFailed) =>
  Effect.succeed<ReleaseEnd>({ status: failedStatus, reason: failure.reason })

/** A Release's ends that left a tag published. */
const taggedStatuses = new Set([
  'deployed',
  'published',
  'already_released',
  'rolled_back',
  'deploy_failed',
  'rollback_failed',
  'export_failed',
  'timed_out',
  'not_deployed'
])

const releasedStatuses = new Set(['deployed', 'published', 'already_released'])

const nameOf = (repository: SetRepository) => repository.repository ?? repository.repoBindingId

/** The repositories in the order `order` names them, the rest after in the order given. */
export const ordered = (repositories: readonly SetRepository[], order: readonly string[] = []) => {
  const rank = (repository: SetRepository) => {
    const at = order.findIndex(name => name === repository.repoBindingId || name === repository.repository)

    return at === -1 ? order.length : at
  }

  return repositories
    .map((repository, index) => ({ repository, index }))
    .toSorted((left, right) => rank(left.repository) - rank(right.repository) || left.index - right.index)
    .map(({ repository }) => repository)
}

const releaseInput = (repository: SetRepository) => ({
  repoBindingId: repository.repoBindingId,
  ...(repository.releaseScope === undefined ? undefined : { releaseScope: repository.releaseScope }),
  ...(repository.closesMission === undefined ? undefined : { closesMission: repository.closesMission }),
  ...(repository.reopened === undefined ? undefined : { reopened: repository.reopened }),
  ...(repository.branch === undefined ? undefined : { branch: repository.branch })
})

const ended = (release: {
  readonly status: string
  readonly reason: string
  readonly tag?: string | undefined
  readonly drafted?: ReleaseDraft | undefined
}): ReleaseEnd => ({
  status: release.status,
  reason: release.reason,
  ...(release.tag === undefined ? undefined : { tag: release.tag }),
  ...(release.drafted === undefined ? undefined : { drafted: release.drafted })
})

/** Gates, cuts and drafts one repository's release with Release as a Child Run, tagging nothing. */
export const setDrafted = step('setDrafted', {
  payload: { repository: SetRepository },
  success: ReleaseEnd,
  key: ({ repository }) => repository.repoBindingId,
  run: ({ repository }) =>
    call('release', releaseLoop, { ...releaseInput(repository), stopAfter: 'notes' }).pipe(
      Effect.map(ended),
      Effect.catchTags({ ChildFailed: failedRelease, StepFailed: failedRelease })
    )
})

/** Goes on from `approve` in one repository's Release, with the notes this Run approved. */
export const setReleased = step('setReleased', {
  payload: { repository: SetRepository, draft: ReleaseDraft },
  success: ReleaseEnd,
  key: ({ repository }) => repository.repoBindingId,
  run: ({ repository, draft }) =>
    call('release', releaseLoop, { ...releaseInput(repository), drafted: draft, approvedByCaller: true }).pipe(
      Effect.map(ended),
      Effect.catchTags({ ChildFailed: failedRelease, StepFailed: failedRelease })
    )
})

const approval = ['approve', 'reject'] as const

/** The one Question for the whole set, with every repository's notes; a full-auto Team answers `approve`. */
export const setApproved = step('setApproved', {
  payload: {
    drafts: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        tag: Schema.String,
        lands: Schema.optional(Schema.String),
        notes: Schema.String
      })
    )
  },
  success: Schema.Literals(approval),
  run: ({ drafts }) =>
    ask('ask', {
      question: [
        `Release these ${drafts.length} repositories together, tagging and deploying them in this order? Every gate passed.`,
        ...drafts.map(
          (draft, index) =>
            `## ${index + 1}. ${draft.name}: ${draft.tag}${draft.lands === undefined ? '' : ` (lands ${draft.lands} first)`}\n\n${draft.notes}`
        )
      ].join('\n\n'),
      body: [
        decisionTable(
          ['Order', 'Repository', 'Tag', 'Lands first'],
          drafts.map((draft, index) => [String(index + 1), draft.name, draft.tag, draft.lands ?? '—'])
        )
      ],
      options: [
        {
          id: 'approve',
          label: 'Approve',
          action: clipDecisionText(
            `Release ${drafts.length} ${drafts.length === 1 ? 'repository' : 'repositories'}`,
            60
          ),
          consequence: 'Tags and deploys each repository in turn.'
        },
        {
          id: 'reject',
          label: 'Reject',
          consequence: 'Releases none of them.'
        }
      ],
      recommendation: {
        option: 'approve',
        why: "Every repository's checks pass."
      },
      kind: 'irreversible',
      unanswered: { waits: true },
      // A full-auto Team has handed releasing a proved change to Kitman.
      auto: 'approve'
    }).pipe(
      Effect.map((answer): (typeof approval)[number] => {
        switch (answer) {
          case 'approve':
            return 'approve'
          case 'reject':
            return 'reject'
        }
      })
    )
})

const resultOf = (repository: SetRepository, release: ReleaseEnd): RepositoryResult => ({
  repoBindingId: repository.repoBindingId,
  ...(repository.repository === undefined ? undefined : { repository: repository.repository }),
  status: release.status,
  reason: release.reason,
  ...(release.tag === undefined ? undefined : { tag: release.tag }),
  tagged: release.status === failedStatus ? 'unknown' : taggedStatuses.has(release.status),
  // An export that failed after the deploy leaves the target running the tag.
  deployed: release.status === 'deployed' || release.status === 'export_failed'
})

const untagged = (repository: SetRepository, status: string, reason: string): RepositoryResult => ({
  repoBindingId: repository.repoBindingId,
  ...(repository.repository === undefined ? undefined : { repository: repository.repository }),
  status,
  reason,
  tagged: false,
  deployed: false
})

const listed = (results: readonly RepositoryResult[], keep: (result: RepositoryResult) => boolean) =>
  results.flatMap(result =>
    keep(result)
      ? [`${result.repository ?? result.repoBindingId}${result.tag === undefined ? '' : ` ${result.tag}`}`]
      : []
  )

/** What tagged and deployed, and what did not, in a line. */
const settledWords = (results: readonly RepositoryResult[]) => {
  const deployed = listed(results, result => result.deployed)
  const taggedOnly = listed(results, result => result.tagged === true && !result.deployed)
  const mayHaveTagged = listed(results, result => result.tagged === 'unknown')
  const notTagged = listed(results, result => result.tagged === false)

  return [
    ...(deployed.length === 0 ? [] : [`tagged and deployed: ${deployed.join(', ')}`]),
    ...(taggedOnly.length === 0 ? [] : [`tagged, not deployed: ${taggedOnly.join(', ')}`]),
    ...(mayHaveTagged.length === 0 ? [] : [`Release failed, may have tagged: ${mayHaveTagged.join(', ')}`]),
    ...(notTagged.length === 0 ? [] : [`not tagged: ${notTagged.join(', ')}`])
  ].join('; ')
}

/**
 * Releases a closed Milestone's or Mission's repositories together: each one's Release gates, cuts and drafts its notes
 * side by side, tagging nothing; one Question asks with every repository's notes; and only when every gate passed and
 * it is approved does each Release go on to tag and deploy, one at a time in `order`. Tags across repositories are
 * never atomic: a failure after the first tag undoes nothing, and the Output says which repositories tagged and deployed.
 */
const releaseSet = defineLoop({
  id: 'release-set',
  version: '1.1.0',
  intent: {
    goal: "Release the Milestone's or Mission's repositories together, tagging none until every gate passes.",
    doneWhen: [
      "The Output's `status` is one of `released`, `gate_failed`, `not_drafted`, `rejected`, `not_released` and `partly_released`, and its `reason` says which repositories tagged and deployed, or why none did.",
      "Each entry of `repositories` gives that repository's Release status and reason, whether it tagged and whether it deployed."
    ]
  },
  title: 'Release set',
  description: "Releases a Milestone's or Mission's repositories together, tagging none until every gate passes.",
  input: ReleaseSetInput,
  output: ReleaseSetOutput,
  agents: {},
  checkout: 'none',
  // Kitman records one release.due for all of a Mission's repositories when its Input Default sets `together`.
  when: [
    {
      event: 'release.due',
      filter: { releaseSet: true },
      input: { repositories: 'repositories', releaseScope: 'releaseScope' }
    }
  ],
  capabilities: ['ask', 'call'],
  calls: (): readonly CalledLoop[] => [releaseLoop],
  run: (input: Input) =>
    Effect.gen(function* () {
      const repositories = ordered(input.repositories, input.order)

      const drafts = yield* Effect.forEach(
        repositories,
        repository => Effect.map(setDrafted({ repository }), (release: ReleaseEnd) => ({ repository, release })),
        { concurrency: 'unbounded' }
      )

      const stopped = drafts.filter(({ release }) => release.status !== 'drafted' || release.drafted === undefined)

      if (stopped.length > 0) {
        const results = drafts.map(({ repository, release }) =>
          release.status === 'drafted'
            ? untagged(repository, 'not_started', 'Drafted; not tagged, as another repository stopped')
            : untagged(repository, release.status, release.reason)
        )

        const why = stopped.map(
          ({ repository, release }) => `${nameOf(repository)} ended ${release.status}: ${release.reason}`
        )

        return {
          status: stopped.some(({ release }) => release.status === 'gate_failed') ? 'gate_failed' : 'not_drafted',
          reason: `Nothing was tagged in any repository: ${why.join('; ')}`,
          repositories: results
        } satisfies Output
      }

      const ready = drafts.flatMap(({ repository, release }) =>
        release.drafted === undefined ? [] : [{ repository, draft: release.drafted }]
      )

      const answer = yield* setApproved({
        drafts: ready.map(({ repository, draft }) => ({
          name: nameOf(repository),
          tag: draft.tag,
          ...(draft.lands === undefined ? undefined : { lands: `${draft.lands.source} into ${draft.lands.target}` }),
          notes: draft.notes
        }))
      })

      switch (answer) {
        case 'reject':
          return {
            status: 'rejected',
            reason: 'The release was rejected: nothing was tagged in any repository',
            repositories: ready.map(({ repository }) => untagged(repository, 'rejected', 'Rejected with the set'))
          } satisfies Output
        case 'approve':
          break
      }

      const results: RepositoryResult[] = []

      for (const { repository, draft } of ready) {
        const stoppedAt = results.find(result => !releasedStatuses.has(result.status))

        if (stoppedAt !== undefined) {
          results.push(
            untagged(
              repository,
              'not_started',
              `Not started, as ${stoppedAt.repository ?? stoppedAt.repoBindingId} before it ended ${stoppedAt.status}`
            )
          )
          continue
        }

        const second: ReleaseEnd = yield* setReleased({ repository, draft })

        results.push(resultOf(repository, second))
      }

      const allReleased = results.every(result => releasedStatuses.has(result.status))
      const anyTagged = results.some(result => result.tagged !== false)

      return {
        status: allReleased ? 'released' : anyTagged ? 'partly_released' : 'not_released',
        reason: settledWords(results),
        repositories: results
      } satisfies Output
    })
})

export default releaseSet
