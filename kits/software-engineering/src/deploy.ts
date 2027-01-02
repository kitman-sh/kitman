import {
  ask,
  claim,
  command,
  compare,
  ComparedChange,
  defaultDeployTarget,
  defineLoop,
  deployStatusOf,
  deployTarget,
  type DeployTargetResult,
  recordDeploy,
  RecordDeployRequest,
  releaseBuild,
  ReleaseBuild,
  rerunPipeline,
  runContext,
  step,
  StepFailed,
  waitFor
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { clipDecisionText, decisionTable } from './decision-table'
import { isGrantRefusal } from './delivery-grant-refusal'

/** The Deploy Target a deploy goes to when it names none. */
export const defaultTarget = defaultDeployTarget

const Target = RecordDeployRequest.fields.target

const Input = Schema.Struct({
  tag: RecordDeployRequest.fields.tag.annotate({ description: 'The released tag to deploy.' }),
  target: Schema.optional(Target).annotate({
    description: 'The Deploy Target to deploy to; `production` when left out.'
  }),
  promote: Schema.optional(Schema.Boolean).annotate({
    description:
      "Promotes the tag through the repository's Deploy Targets in their order up to `target`, starting after the last that runs it, asking before each but the first of the list; a target the repository does not list is deployed to alone."
  }),
  rollback: Schema.optional(Schema.Boolean).annotate({
    description:
      'Deploys an earlier tag on purpose: the guard does not ask about what it takes away, and the Deploy is recorded as a rollback.'
  }),
  scriptTag: Schema.optional(RecordDeployRequest.fields.tag).annotate({
    description:
      "For a rollback or rerun to a Deploy Target that names Runners: a newer released tag whose `deploy` command and script deploy `tag`, in place of `tag`'s own. Only a person may choose it, on a Run they start."
  }),
  previous: Schema.optional(Schema.String).annotate({
    description:
      'What the target runs, for the deploy script and a rollback, when Kitman has recorded no Deploy to it; what it recorded wins.'
  }),
  deployEvent: Schema.optional(Schema.String).annotate({
    description:
      'The Event type a repository with no deploy script reports its deploy with; `deploy` when left out. Its payload names the `tag` and a `status`.'
  }),
  deployTimeoutMinutes: Schema.optional(Schema.Int).annotate({
    description: 'How long to wait for that Event; 60 when left out.'
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to deploy; the Run's Task's, else its Team's default, when left out."
  })
})

type Input = typeof Input.Type

const TakenAway = Schema.Struct({ number: Schema.String, title: Schema.String, url: Schema.String })

const DeployStatus = Schema.Literals([
  'deployed',
  /** A release candidate the deploy script published and did not deploy. */
  'published',
  'rolled_back',
  'deploy_failed',
  /** The deploy failed after the target changed, and so did the rollback: the target may be broken. */
  'rollback_failed',
  /** The target runs the tag, but the deploy script's export of it afterwards failed. */
  'export_failed',
  'timed_out',
  /**
   * Nothing ran: the target runs ChangeRequests the tag lacks and nobody chose to deploy over them, or a person refused
   * its deploy files, or the deploy when the Mission's delivery grant does not cover it.
   */
  'not_deployed'
])

const Promoted = Schema.Struct({
  target: Schema.String,
  /** `already_running` for a target it skipped. */
  status: Schema.Union([DeployStatus, Schema.Literal('already_running')])
})

export const DeployOutput = Schema.Struct({
  status: DeployStatus.annotate({
    description: 'How the deploy ended, such as deployed, not_deployed or deploy_failed.'
  }),
  reason: Schema.String.annotate({ description: 'What happened, or why it stopped, in a line.' }),
  tag: Schema.String.annotate({ description: 'The tag it deployed, or was asked to.' }),
  target: Schema.String.annotate({ description: 'The Deploy Target.' }),
  previous: Schema.optional(Schema.String).annotate({ description: 'What the target ran before.' }),
  rollback: Schema.optional(Schema.Boolean).annotate({ description: 'It deployed an earlier tag as a rollback.' }),
  takesAway: Schema.optional(Schema.Array(TakenAway)).annotate({
    description: 'The ChangeRequests the target ran that the tag lacks.'
  }),
  leftUndeployed: Schema.optional(Schema.Boolean).annotate({
    description: 'A person chose Leave it in the recover Question.'
  }),
  promoted: Schema.optional(Schema.Array(Promoted)).annotate({
    description: 'With `promote`, each target on the way, in order, and how its deploy ended.'
  }),
  stoppedBefore: Schema.optional(Schema.String).annotate({
    description: 'With `promote`, the target a person chose not to go on to.'
  }),
  unsettled: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'With `export_failed`, what is left to do after the deploy, so the Run shows it.'
  })
})

export type DeployOutput = typeof DeployOutput.Type

export class Cleared extends Schema.TaggedClass<Cleared>()('Cleared', {
  /** What the target runs that the tag lacks, when a person chose to deploy over it. */
  takesAway: Schema.Array(ComparedChange)
}) {}

export class Held extends Schema.TaggedClass<Held>()('Held', {
  takesAway: Schema.Array(ComparedChange),
  truncated: Schema.Boolean
}) {}

const changeLine = (change: ComparedChange) => {
  const tasks = change.tasks.map(task => task.key)

  return `- !${change.number} ${change.title}${tasks.length === 0 ? '' : ` (${tasks.join(', ')})`} ${change.url}`
}

const changeRequests = (count: number) => (count === 1 ? 'a ChangeRequest' : `${count} ChangeRequests`)

/**
 * Compares the tag with what the target runs and, when the target runs ChangeRequests the tag lacks, asks whether to
 * deploy over them. It recommends not to, waits when nobody answers, and has no full-auto answer.
 */
export const guard = step('guard', {
  payload: {
    tag: Schema.String,
    target: Schema.String,
    running: Schema.String,
    runningRevision: Schema.optional(Schema.String)
  },
  success: Schema.Union([Cleared, Held]),
  run: ({ tag, target, running, runningRevision }) =>
    Effect.gen(function* () {
      const compared = yield* compare('compare', { base: runningRevision ?? running, head: tag })
      const takesAway = compared.behind.changeRequests

      if (takesAway.length === 0) return new Cleared({ takesAway: [] })
      const truncated = compared.truncated === true

      const answer = yield* ask('take-away', {
        question: [
          `${target} runs ${running}, which has ${changeRequests(takesAway.length)} ${tag} lacks. Deploying ${tag} takes ${takesAway.length === 1 ? 'it' : 'them'} away from ${target}, while its database keeps what their migrations changed:`,
          takesAway.map(changeLine).join('\n') + (truncated ? '\n- and more the list stops short of' : ''),
          `Deploy ${tag} to ${target} anyway?`
        ].join('\n\n'),
        body: [
          decisionTable(
            ['ChangeRequest', 'Title', 'Tasks'],
            takesAway.map(change => [
              `!${change.number}`,
              change.title,
              change.tasks.map(task => task.key).join(', ') || '—'
            ]),
            truncated ? ['and more', 'The list stops short', '—'] : undefined
          )
        ],
        options: [
          {
            id: 'deploy_anyway',
            label: 'Deploy anyway',
            action: clipDecisionText(`Deploy ${tag}`, 60),
            consequence: `Takes that work away from ${target}.`
          },
          {
            id: 'dont_deploy',
            label: "Don't deploy",
            consequence: `Leaves ${target} running ${running}.`
          }
        ],
        recommendation: {
          option: 'dont_deploy',
          why: `${tag} looks cut from another branch; release a tag that holds this work too, or deploy it as a rollback.`
        },
        kind: 'irreversible',
        unanswered: { waits: true }
      })

      switch (answer) {
        case 'deploy_anyway':
          return new Cleared({ takesAway })
        case 'dont_deploy':
          return new Held({ takesAway, truncated })
      }
    })
})

const PlatformDigests = ReleaseBuild.fields.digests

type PlatformDigests = typeof PlatformDigests.Type

type BuildPlatform = (typeof ReleaseBuild.Type.platforms)[number]

const hasDigests = (digests: PlatformDigests | undefined): digests is PlatformDigests =>
  digests !== undefined && Object.keys(digests).length > 0

const withUnchecked = (reason: string, unchecked: string | undefined) =>
  unchecked === undefined ? reason : `${reason} (images were not checked: ${unchecked})`

export class BuiltImages extends Schema.TaggedClass<BuiltImages>()('BuiltImages', {
  digests: PlatformDigests,
  /** The config error when the tag's config did not evaluate, so its images were not checked. */
  unchecked: Schema.optional(Schema.String)
}) {}

export class NotBuilt extends Schema.TaggedClass<NotBuilt>()('NotBuilt', { reason: Schema.String }) {}

const maxBuildAttempts = 3

const buildPlatform = (tag: string, revision: string, platform: BuildPlatform) =>
  Effect.gen(function* () {
    for (let attempt = 1; attempt <= maxBuildAttempts; attempt++) {
      const name = attempt === 1 ? `build:${platform}` : `build:${platform}:${attempt}`

      const result = yield* command(name, {
        run: 'build',
        args: [tag],
        revision,
        tag,
        platform,
        timeout: '3 hours'
      }).pipe(
        Effect.catchTag('StepFailed', failed => Effect.succeed({ status: 'failed' as const, reason: failed.reason }))
      )

      if (result.status === 'interrupted') continue

      if (result.status === 'failed') return { platform, ok: false as const, reason: result.reason }

      if (result.status === 'missing')
        return { platform, ok: false as const, reason: `the repository has no \`build\` command for ${platform}` }

      if (result.exitCode !== 0) {
        const tail = result.outputTail.trim().slice(-detailLimit)

        return {
          platform,
          ok: false as const,
          reason: `exited with exit code ${result.exitCode}${tail === '' ? '' : `: ${tail}`}`
        }
      }

      return { platform, ok: true as const }
    }

    return {
      platform,
      ok: false as const,
      reason: `its Runner stopped while building ${platform} on all ${maxBuildAttempts} attempts`
    }
  })

/**
 * Reads what the tag builds at the tag itself, builds any platform whose digests its Release lacks (all at once, up to
 * three hours and three attempts when interrupted), and returns the digests kept on the Release.
 */
export const built = step('built', {
  payload: { tag: Schema.String },
  success: Schema.Union([BuiltImages, NotBuilt]),
  run: ({ tag }) =>
    Effect.gen(function* () {
      const read = yield* releaseBuild('release-digests', { tag })

      if (read.configError !== undefined) return new BuiltImages({ digests: read.digests, unchecked: read.configError })

      const platforms = [...new Set(read.platforms)]

      if (platforms.length === 0) return new BuiltImages({ digests: read.digests })

      if (read.release === undefined)
        return new NotBuilt({
          reason: `Kitman has no Release of ${tag}, so nothing was built or deployed; release the tag first.`
        })

      const commit = read.release.commit

      if (commit === undefined)
        return new NotBuilt({
          reason: `The forge has not given the commit of ${tag}'s Release yet, so nothing was built or deployed; deploy again later.`
        })

      if (read.tagCommit.toLowerCase() !== commit.toLowerCase())
        return new NotBuilt({
          reason: `${tag} now names ${read.tagCommit}, not its Release's commit ${commit}, so nothing was built or deployed; cut a new tag.`
        })

      const missing = platforms.filter(platform => read.digests[platform] === undefined)

      if (missing.length === 0) return new BuiltImages({ digests: read.digests })

      // Every platform runs to completion so one failure never throws away another's digests.
      const results = yield* Effect.forEach(missing, platform => buildPlatform(tag, commit, platform), {
        concurrency: 'unbounded'
      })

      const failures = results.filter(
        (result): result is { readonly platform: BuildPlatform; readonly ok: false; readonly reason: string } =>
          !result.ok
      )

      if (failures.length > 0) {
        const [only] = failures

        return new NotBuilt({
          reason:
            failures.length === 1 && only !== undefined
              ? `Image build failed for ${only.platform}, so ${tag} was not deployed: ${only.reason}`
              : `Image build failed for ${failures.map(({ platform }) => platform).join(', ')}, so ${tag} was not deployed: ${failures.map(({ platform, reason }) => `${platform}: ${reason}`).join('; ')}`
        })
      }

      const after = yield* releaseBuild('release-digests:built', { tag })
      const stillMissing = platforms.filter(platform => after.digests[platform] === undefined)

      if (stillMissing.length > 0)
        return new NotBuilt({
          reason: `Image build finished for ${missing.join(', ')}, but ${tag}'s Release still has no digests for ${stillMissing.join(', ')}, so ${tag} was not deployed.`
        })

      return new BuiltImages({ digests: after.digests })
    })
})

/**
 * Holds the Deploy Target until the Run ends, or with `keep: 'caller'` until the Step deploying it ends, so one deploy
 * reaches it at a time and two targets never wait on each other.
 */
export const claimed = step('claim', {
  payload: { repoBindingId: Schema.String, target: Schema.String, keep: Schema.optional(Schema.Literal('caller')) },
  run: ({ repoBindingId, target, keep }) =>
    Effect.asVoid(
      // A claim a dead Deploy kept is taken over: nothing deploys under it any more.
      claim('target', {
        resource: `deploy:${repoBindingId}:${target}`,
        takeOverOwnLoop: true,
        keep: keep ?? 'run'
      })
    )
})

export class Ran extends Schema.TaggedClass<Ran>()('Ran', {
  /** By the deploy script's exit code; `export_failed` leaves the target running the tag. */
  status: Schema.Literals(['deployed', 'published', 'rolled_back', 'failed', 'rollback_failed', 'export_failed']),
  detail: Schema.String
}) {}

/** A person refused the target's deploy files, or a deploy no delivery grant covers, so nothing ran. */
export class Refused extends Schema.TaggedClass<Refused>()('Refused', { reason: Schema.String }) {}

export class Reported extends Schema.TaggedClass<Reported>()('Reported', {
  /** What the `deploy` Event said, read as Kitman records its Deploy, or `timed_out` when none came in time. */
  status: Schema.Literals(['deployed', 'failed', 'rolled_back', 'rollback_failed', 'timed_out'])
}) {}

const reportedStatus = /^kitman-deploy: (deployed|published|failed|rolled_back|rollback_failed|export_failed) /u

/**
 * The script's `kitman-deploy: <status> <detail>` line: its last line, else the last such line of its output's end, as a
 * Runner can pass on a stream's last lines after the other's.
 */
const reportLine = (lastLine: string, outputTail: string) =>
  reportedStatus.test(lastLine.trim())
    ? lastLine.trim()
    : (outputTail
        .split('\n')
        .map(line => line.trim())
        .findLast(line => reportedStatus.test(line)) ?? lastLine)

const scriptStatus = (exitCode: number, report: string) => {
  switch (exitCode) {
    case 0:
      return report.startsWith('kitman-deploy: published ') ? 'published' : 'deployed'
    case 2:
      return 'rolled_back'
    case 3:
      return 'rollback_failed'
    // Only a script that says so deployed before its export failed; another exit 4 is a failure.
    case 4:
      return report.startsWith('kitman-deploy: export_failed ') ? 'export_failed' : 'failed'
    default:
      return 'failed'
  }
}

const detailLimit = 1000

/** How many times a deploy command runs when its Runner stops mid-deploy (deploys are idempotent per release). */
const maxDeployAttempts = 3

/** The detail of the script's `kitman-deploy: <status> <detail>` line, or how it exited and its output's end. */
const scriptDetail = (exitCode: number, report: string, outputTail: string) => {
  const reported = /^kitman-deploy: \S+ (.+)$/u.exec(report.trim())?.[1]?.trim()

  if (reported !== undefined && reported !== '') return reported.slice(0, detailLimit)

  return `The deploy command exited with exit code ${exitCode}: ${outputTail.trim().slice(-detailLimit)}`
}

const rerunDetail = (detail: string, cutOffs: number) => {
  if (cutOffs === 0) return detail

  const note = ` (rerun after its Runner stopped${cutOffs === 1 ? '' : ` ${cutOffs} times`})`

  return `${detail.slice(0, detailLimit - note.length)}${note}`
}

const DeployWait = {
  deployEvent: Schema.String,
  timeoutMinutes: Schema.Int
}

/**
 * Waits for the deploy Event of `tag` to `target`, which an Event naming no target is to `production`; `timed_out` when
 * none comes in time. A status Kitman cannot read counts as failed, so a person decides.
 */
const reported = (
  name: string,
  tag: string,
  target: string,
  wait: { readonly deployEvent: string; readonly timeoutMinutes: number }
) =>
  waitFor(name, {
    event: wait.deployEvent,
    filter: { tag, target: target === defaultDeployTarget ? [target, null] : target },
    timeout: `${wait.timeoutMinutes} minutes`
  }).pipe(
    Effect.map(event => new Reported({ status: deployStatusOf(event.payload.status) ?? 'failed' })),
    Effect.catchTag('WaitTimedOut', () => Effect.succeed(new Reported({ status: 'timed_out' })))
  )

/** The code of a deploy Kitman or its Runner refused before anything ran. */
const deployRefused = 'DeployRefused'

/** The code of a deploy whose changed deploy files a person refused. */
const deployNotApproved = 'DeployNotApproved'

/** Asks a person about a deploy Kitman refused as no delivery grant covers it; undefined once they say to deploy. */
const refusedByPerson = (tag: string, target: string, previous: string | undefined, ungranted: StepFailed) =>
  ask(`grant-fallback:${target}`, {
    question: `Kitman refused to deploy ${tag} to ${target}: ${ungranted.reason}\n\nDeploy it anyway?`,
    body: [
      decisionTable(
        ['Field', 'Value'],
        [['Tag', tag], ['Target', target], ...(previous === undefined ? [] : [['Replaces', previous]])]
      )
    ],
    options: [
      {
        id: 'deploy',
        label: `Deploy to ${target}`,
        action: clipDecisionText(`Deploy to ${target}`, 60),
        consequence: `Deploys ${tag} to ${target} on your word.`
      },
      {
        id: 'stop',
        label: 'Stop here',
        consequence: `Leaves ${target} as it is.`
      }
    ],
    recommendation: {
      option: 'deploy',
      why: `${tag} is released and ready to deploy; only the approval is missing.`
    },
    kind: 'person_approval',
    humanOnly: true,
    unanswered: { waits: true }
  }).pipe(
    Effect.map(answer => {
      switch (answer) {
        case 'deploy':
          return undefined
        case 'stop':
          return new Refused({ reason: `A person chose not to deploy ${tag} to ${target}: ${ungranted.reason}` })
      }
    })
  )

/**
 * Runs the repository's `deploy` command as `deploy <tag> [previous]` with `KITMAN_DEPLOY_TARGET` naming the target,
 * with no agent; its exit code is the outcome. A deploy cut off because its Runner stopped runs again once a
 * Runner is back, up to `maxDeployAttempts` attempts. One Kitman or its Runner refused before it ran is a failed deploy,
 * and one whose deploy files a person refused is no deploy. One the Mission's delivery grant does not cover asks a
 * person, once, whether to deploy anyway. A repository with no such command reports its deploy with an
 * Event instead, which it waits for.
 */
export const ran = step('run', {
  payload: {
    tag: Schema.String,
    previous: Schema.optional(Schema.String),
    target: Schema.String,
    digests: Schema.optional(PlatformDigests),
    ...DeployWait
  },
  success: Schema.Union([Ran, Refused, Reported]),
  run: ({ tag, previous, target, digests, ...wait }) =>
    Effect.gen(function* () {
      let launches = 0

      const launched = Effect.suspend(() => {
        launches++

        return command(launches === 1 ? 'command' : `command:${launches}`, {
          run: 'deploy',
          args: previous === undefined ? [tag] : [tag, previous],
          env: { KITMAN_DEPLOY_TARGET: target },
          ...(hasDigests(digests) ? { digests } : undefined),
          timeout: '3 hours'
        })
      })

      let agreed = false

      const deployed = launched.pipe(
        Effect.catchIf(isGrantRefusal, ungranted =>
          Effect.gen(function* () {
            if (agreed) return yield* ungranted

            const refused = yield* refusedByPerson(tag, target, previous, ungranted)

            if (refused !== undefined) return { status: 'not_approved' as const, outcome: refused }
            agreed = true

            return yield* launched
          })
        )
      )

      for (let attempt = 1; attempt <= maxDeployAttempts; attempt++) {
        const result = yield* deployed.pipe(
          Effect.catchTag('StepFailed', failed =>
            failed.code === deployRefused
              ? Effect.succeed({
                  status: 'refused' as const,
                  outcome: new Ran({ status: 'failed', detail: failed.reason.slice(0, detailLimit) })
                })
              : Effect.fail(failed)
          ),
          Effect.catchTag('StepFailed', failed =>
            failed.code === deployNotApproved
              ? Effect.succeed({ status: 'not_approved' as const, outcome: new Refused({ reason: failed.reason }) })
              : Effect.fail(failed)
          )
        )

        if (result.status === 'not_approved' || result.status === 'refused') return result.outcome

        if (result.status === 'missing') return yield* reported('event', tag, target, wait)

        if (result.status === 'interrupted') continue

        const report = reportLine(result.lastLine, result.outputTail)

        return new Ran({
          status: scriptStatus(result.exitCode, report),
          detail: rerunDetail(scriptDetail(result.exitCode, report, result.outputTail), attempt - 1)
        })
      }

      return new Ran({
        status: 'failed',
        detail: `Its Runner stopped while the deploy command ran on all ${maxDeployAttempts} attempts`
      })
    })
})

/** Records a deploy against its Deploy Target. */
export const recorded = step('record', {
  payload: {
    target: Schema.String,
    tag: Schema.String,
    status: RecordDeployRequest.fields.status,
    detail: Schema.optional(Schema.String)
  },
  run: request => Effect.asVoid(recordDeploy('deploy', request))
})

export class Recovered extends Schema.TaggedClass<Recovered>()('Recovered', {
  status: Schema.Literals(['deployed', 'rolled_back', 'deploy_failed', 'rollback_failed', 'timed_out']),
  reason: Schema.String,
  /** What the retry's deploy Event said, which Kitman recorded as its Deploy. */
  retried: Schema.optional(Schema.Literals(['deployed', 'rolled_back'])),
  /** The tag it rolled back to. */
  to: Schema.optional(Schema.String),
  left: Schema.Boolean
}) {}

/** Why a rerun did not start, or `undefined` once it did. */
const whyNotStarted = (rerun: ReturnType<typeof rerunPipeline>) =>
  rerun.pipe(
    Effect.as(undefined),
    Effect.catchTag('StepFailed', error => Effect.succeed(error.reason))
  )

const askRecovery = (params: {
  readonly round: number
  readonly tag: string
  readonly target: string
  readonly previous: string | undefined
  readonly status: 'failed' | 'timed_out'
  readonly refused: string | undefined
}) => {
  const { round, tag, target, previous, status, refused } = params

  const body = [
    decisionTable(
      ['Field', 'Value'],
      [
        ['Tag', tag],
        ['Target', target],
        ['Result', status === 'timed_out' ? 'Did not report in time' : 'Failed to deploy'],
        ...(previous === undefined ? [] : [['Previous tag', previous]]),
        ...(refused === undefined ? [] : [['Last rerun', refused]])
      ]
    )
  ]

  const question = `${tag} ${status === 'timed_out' ? 'did not report a deploy in time' : 'failed to deploy'}. ${refused === undefined ? '' : `${refused}. `}What now?`

  const recommendation =
    refused === undefined
      ? {
          option: 'retry' as const,
          why: 'A failed or late deploy is often passing, and a retry runs only the failed jobs of the same tag.'
        }
      : {
          option: 'leave' as const,
          why: 'The forge would not run it again before what stopped it is put right.'
        }

  const retryOption = {
    id: 'retry' as const,
    label: 'Retry the deploy',
    action: clipDecisionText(`Retry ${tag}`, 60),
    consequence: `Runs the failed pipeline jobs of ${tag} again and waits for its deploy.`
  }

  const leaveOption = {
    id: 'leave' as const,
    label: 'Leave it',
    consequence: `${target} is left without retrying or rolling back ${tag}.`
  }

  return previous === undefined
    ? ask(`ask:${round}`, {
        question,
        body,
        options: [retryOption, leaveOption] as const,
        recommendation,
        unanswered: { waits: true }
      })
    : ask(`ask:${round}`, {
        question,
        body,
        options: [
          retryOption,
          {
            id: 'rollback' as const,
            label: `Roll back to ${previous}`,
            action: clipDecisionText(`Roll back to ${previous}`, 60),
            consequence: `Runs ${previous}'s pipeline again in full and waits for its deploy.`
          },
          leaveOption
        ] as const,
        recommendation,
        unanswered: { waits: true }
      })
}

/**
 * Asks, waiting for a person, what to do about a deploy that failed or did not report in time: retry it (it runs the
 * tag's failed pipeline jobs again and waits), roll back to what the target ran (it runs that tag's pipeline again in
 * full and waits for its deploy), or leave it. When the forge does not run either again, it says why and
 * asks again.
 */
export const recovered = step('recover', {
  payload: {
    tag: Schema.String,
    target: Schema.String,
    previous: Schema.optional(Schema.String),
    status: Schema.Literals(['failed', 'timed_out']),
    ...DeployWait
  },
  success: Recovered,
  run: ({ tag, target, previous, status: first, ...wait }) =>
    Effect.gen(function* () {
      let status: 'failed' | 'timed_out' = first
      let refused: string | undefined

      for (let round = 1; ; round++) {
        const answer = yield* askRecovery({ round, tag, target, previous, status, refused })

        const settled = status === 'failed' ? 'deploy_failed' : 'timed_out'

        switch (answer) {
          case 'leave':
            return new Recovered({
              status: settled,
              reason: `${tag} was left undeployed${refused === undefined ? '' : `. ${refused}`}`,
              left: true
            })

          case 'retry': {
            const notRetried = yield* rerunPipeline(`rerun:${round}`, { ref: tag }).pipe(whyNotStarted)

            refused = notRetried === undefined ? undefined : `The retry did not start: ${notRetried}`

            if (refused !== undefined) continue
            const again = yield* reported(`retry:${round}`, tag, target, wait)

            // A `rolled_back` Event of `tag` leaves the target running `tag`, as on the first wait.
            if (again.status === 'deployed' || again.status === 'rolled_back')
              return new Recovered({
                status: 'deployed',
                reason: `${tag} deployed${again.status === 'rolled_back' ? ', as a rollback' : ''}`,
                retried: again.status,
                left: false
              })

            if (again.status === 'rollback_failed')
              return new Recovered({
                status: 'rollback_failed',
                reason: `${tag} failed to deploy again, and so did its rollback`,
                left: false
              })
            status = again.status === 'timed_out' ? 'timed_out' : 'failed'
            continue
          }

          case 'rollback': {
            const to = previous ?? tag

            const notRolledBack = yield* rerunPipeline(`redeploy:${round}`, { ref: to, all: true }).pipe(whyNotStarted)

            refused = notRolledBack === undefined ? undefined : `The rollback to ${to} did not start: ${notRolledBack}`

            if (refused !== undefined) continue
            const back = yield* reported(`rollback:${round}`, to, target, wait)

            if (back.status === 'deployed' || back.status === 'rolled_back')
              return new Recovered({ status: 'rolled_back', reason: `Rolled back to ${to}`, to, left: false })

            if (back.status === 'rollback_failed')
              return new Recovered({
                status: 'rollback_failed',
                reason: `The rollback to ${to} failed, and so did its own rollback`,
                left: false
              })
            status = back.status === 'timed_out' ? 'timed_out' : 'failed'
            continue
          }
        }
      }
    })
})

const runOutcome = {
  deployed: 'deployed',
  published: 'published',
  rolled_back: 'rolled_back',
  failed: 'deploy_failed',
  rollback_failed: 'rollback_failed',
  export_failed: 'export_failed'
} as const

/** A rollback that deployed ends `rolled_back`; one the script undid left the target where it was, so it failed. */
const rollbackOutcome = {
  deployed: 'rolled_back',
  published: 'published',
  rolled_back: 'deploy_failed',
  deploy_failed: 'deploy_failed',
  rollback_failed: 'rollback_failed',
  export_failed: 'export_failed'
} as const

const takenAway = (changes: readonly ComparedChange[]) =>
  changes.map(change => ({ number: change.number, title: change.title, url: change.url }))

const OneDeploy = Schema.Struct({
  tag: Schema.String,
  target: Schema.String,
  rollback: Schema.Boolean,
  repository: Schema.String,
  /** What the target runs when Kitman has recorded no Deploy to it. */
  previous: Schema.optional(Schema.String),
  /** Images already built by a promotion before its first target. */
  images: Schema.optional(BuiltImages),
  ...DeployWait
})

type OneDeploy = typeof OneDeploy.Type

/**
 * Deploys `tag` to one Deploy Target: guarded, images built, under its claim, then recorded. A promotion's claim is let
 * go when the Step deploying its target ends, so the next promotion Question keeps no deploy to that target waiting.
 */
const deployTo = ({ tag, target, rollback, repository, images: prebuilt, ...one }: OneDeploy, promoting = false) =>
  Effect.gen(function* () {
    const held = (running: DeployTargetResult['running']) =>
      // Taking work away is what a rollback is for.
      rollback || running === undefined || running.tag === tag
        ? Effect.succeed(new Cleared({ takesAway: [] }))
        : guard({
            tag,
            target,
            running: running.tag,
            ...(running.revision === undefined ? undefined : { runningRevision: running.revision })
          })

    const notDeployed = (kept: Held, running: string) =>
      ({
        status: 'not_deployed',
        reason: `${target} runs ${changeRequests(kept.takesAway.length)} ${tag} lacks${kept.truncated ? ', and more' : ''} (${kept.takesAway.map(change => `!${change.number}`).join(', ')}), and nobody chose to deploy over them`,
        tag,
        target,
        previous: running,
        takesAway: takenAway(kept.takesAway)
      }) satisfies DeployOutput

    const before = (yield* deployTarget('target', { target })).running
    const cleared = yield* held(before)

    if (cleared._tag === 'Held') return notDeployed(cleared, before?.tag ?? tag)

    const images = prebuilt ?? (yield* built({ tag }))

    if (images._tag === 'NotBuilt')
      return {
        status: 'not_deployed',
        reason: images.reason,
        tag,
        target,
        ...(before === undefined ? undefined : { previous: before.tag })
      } satisfies DeployOutput

    const { digests, unchecked } = images

    yield* claimed({ repoBindingId: repository, target, ...(promoting ? { keep: 'caller' as const } : undefined) })

    // A deploy that finished while this one waited for the target is guarded against too.
    const { running } = yield* deployTarget('target:claimed', { target })
    const guarded = running?.tag === before?.tag ? cleared : yield* held(running)

    if (guarded._tag === 'Held') return notDeployed(guarded, running?.tag ?? tag)

    const { takesAway } = guarded
    const previous = running?.tag ?? one.previous
    const ended = { tag, target, ...(previous === undefined ? undefined : { previous }) }
    const recordedAs = rollback ? 'rolled_back' : 'deployed'

    const kept = takesAway.length === 0 ? undefined : { takesAway: takenAway(takesAway) }
    const wait = { deployEvent: one.deployEvent, timeoutMinutes: one.timeoutMinutes }

    const deployed = yield* ran({
      tag,
      ...(previous === undefined ? undefined : { previous }),
      target,
      ...(hasDigests(digests) ? { digests } : undefined),
      ...wait
    })

    if (deployed._tag === 'Refused')
      return {
        status: 'not_deployed',
        reason: withUnchecked(deployed.reason, unchecked),
        ...ended
      } satisfies DeployOutput

    if (deployed._tag === 'Ran') {
      const status = runOutcome[deployed.status]
      const detail = withUnchecked(deployed.detail, unchecked)

      if (deployed.status === 'deployed' || deployed.status === 'export_failed')
        yield* recorded({ target, tag, status: recordedAs, detail })
      // With no tag known before it, nothing says what the target runs after the script undid it.
      else if (deployed.status === 'rolled_back') {
        if (previous !== undefined) yield* recorded({ target, tag: previous, status: 'rolled_back', detail })
      } else if (deployed.status !== 'published') yield* recorded({ target, tag, status: deployed.status, detail })

      return {
        status: rollback ? rollbackOutcome[status] : status,
        reason:
          rollback && status === 'rolled_back'
            ? withUnchecked(
                `${tag} failed to deploy, and ${previous === undefined ? `${target} was left as it was` : `${target} runs ${previous} again`}: ${deployed.detail}`,
                unchecked
              )
            : detail,
        ...ended,
        ...(rollback ? { rollback } : undefined),
        ...kept
      } satisfies DeployOutput
    }

    // A deploy Event records its own Deploy; a `rolled_back` one of `tag` leaves the target running `tag`.
    if (deployed.status === 'deployed' || deployed.status === 'rolled_back') {
      if (rollback && deployed.status === 'deployed') yield* recorded({ target, tag, status: 'rolled_back' })

      return {
        status: rollback ? 'rolled_back' : 'deployed',
        reason: withUnchecked(
          `${tag} deployed to ${target}${deployed.status === 'rolled_back' ? ', as a rollback' : ''}`,
          unchecked
        ),
        ...ended,
        ...(rollback ? { rollback } : undefined),
        ...kept
      } satisfies DeployOutput
    }

    if (deployed.status === 'rollback_failed')
      return {
        status: deployed.status,
        reason: withUnchecked(`${tag} failed to deploy to ${target}, and so did its rollback`, unchecked),
        ...ended,
        ...(rollback ? { rollback } : undefined),
        ...kept
      } satisfies DeployOutput

    const recovery = yield* recovered({
      tag,
      target,
      ...(previous === undefined ? undefined : { previous }),
      status: deployed.status,
      ...wait
    })

    // A retry of a rollback is recorded as one, as its first Event would be.
    const rolledBackTo =
      recovery.status === 'rolled_back' ? recovery.to : rollback && recovery.retried === 'deployed' ? tag : undefined

    if (rolledBackTo !== undefined) yield* recorded({ target, tag: rolledBackTo, status: 'rolled_back' })

    return {
      status: (
        {
          deployed: rollback ? 'rolled_back' : 'deployed',
          rolled_back: 'rolled_back',
          deploy_failed: 'deploy_failed',
          rollback_failed: 'rollback_failed',
          timed_out: 'timed_out'
        } as const
      )[recovery.status],
      reason: withUnchecked(recovery.reason, unchecked),
      ...ended,
      ...(rollback ? { rollback } : undefined),
      ...(recovery.left ? { leftUndeployed: true } : undefined),
      ...kept
    } satisfies DeployOutput
  })

/** Asks whether to go on to the next target; a full-auto Team goes on. */
const goOn = (
  tag: string,
  from: string,
  to: string,
  ranBefore: boolean,
  replaces: string | undefined,
  lastResult: string
) =>
  ask(`promote:${to}`, {
    question: `${tag} ${ranBefore ? 'runs on' : 'deployed to'} ${from}. Deploy it to ${to} next?`,
    body: [
      decisionTable(
        ['Field', 'Value'],
        [
          ['Target', to],
          ['Release to deploy', tag],
          ['Replaces', replaces ?? 'none'],
          ['Previous target', from],
          ['Last deploy result', lastResult]
        ]
      )
    ],
    options: [
      {
        id: 'deploy',
        label: `Deploy to ${to}`,
        action: clipDecisionText(`Deploy to ${to}`, 60),
        consequence: `Deploys ${tag} to ${to}.`
      },
      {
        id: 'stop',
        label: 'Stop here',
        consequence: `Leaves ${to} as it is, and ${from} running ${tag}.`
      }
    ],
    recommendation: {
      option: 'deploy',
      why: `${tag} ${ranBefore ? 'runs on' : 'deployed to'} ${from} as it should.`
    },
    kind: 'irreversible',
    unanswered: { waits: true },
    auto: 'deploy'
  }).pipe(
    Effect.map(answer => {
      switch (answer) {
        case 'deploy':
          return true
        case 'stop':
          return false
      }
    })
  )

/** Deploys one target of a promotion, its Steps named under it, such as `promote[staging]/run`. */
export const promotedTo = step('promote', {
  payload: OneDeploy,
  success: DeployOutput,
  key: ({ target }) => target,
  run: one => deployTo(one, true)
})

type Promoted = typeof Promoted.Type

/**
 * Deploys `tag` to each Deploy Target the repository lists up to `through`, in order, starting after the last that runs
 * it already, and asking before each but the first of the list. A deploy that does not leave its target running the tag
 * stops it there, leaving the targets before as they are. An export that failed after a deploy does not stop it, and it
 * ends `export_failed` when the export after its last deploy failed.
 */
const promote = (one: Omit<OneDeploy, 'target'>, through: string) =>
  Effect.gen(function* () {
    const { tag } = one
    const last = yield* deployTarget('order', { target: through })
    const order = last.order ?? []
    const end = order.indexOf(through)
    const path = end === -1 ? [through] : order.slice(0, end + 1)

    const states = yield* Effect.forEach(path, target =>
      target === through ? Effect.succeed(last) : deployTarget(`running:${target}`, { target })
    )

    const runsTag = states.findLastIndex(state => state.running?.tag === tag) + 1
    const promoted: Promoted[] = path.slice(0, runsTag).map(target => ({ target, status: 'already_running' }))
    const pending = path.slice(runsTag)
    const done = one.rollback ? 'rolled_back' : 'deployed'

    const ranOn = path[runsTag - 1]
    let ended: DeployOutput | undefined
    let images: BuiltImages | undefined

    for (const [index, target] of pending.entries()) {
      const from = ended?.target ?? ranOn
      const replaces = states[runsTag + index]?.running?.tag
      const lastResult = ended === undefined ? `already running ${tag}` : `${ended.status}: ${ended.reason}`

      if (from !== undefined && !(yield* goOn(tag, from, target, ended === undefined, replaces, lastResult)))
        return {
          ...(ended ?? { status: done, tag, target: from }),
          reason:
            ended === undefined
              ? `${from} runs ${tag} already, and it stopped before ${target}`
              : `${tag} deployed to ${ended.target}, and stopped before ${target}: ${ended.reason}`,
          promoted,
          stoppedBefore: target
        } satisfies DeployOutput

      if (images === undefined) {
        const ready = yield* built({ tag })

        if (ready._tag === 'NotBuilt')
          return {
            status: 'not_deployed',
            reason: ready.reason,
            tag,
            target,
            promoted
          } satisfies DeployOutput

        images = ready
      }

      ended = yield* promotedTo({ ...one, target, images })
      promoted.push({ target, status: ended.status })

      // The target runs the tag, so the promotion goes on.
      if (ended.status !== done && ended.status !== 'export_failed') break
    }

    if (ended === undefined)
      return {
        status: done,
        reason: `${through} runs ${tag} already`,
        tag,
        target: through,
        promoted
      } satisfies DeployOutput

    return { ...ended, promoted } satisfies DeployOutput
  })

/**
 * Deploys a released tag to a Deploy Target, `production` by default, with no new tag. Its guard compares the tag
 * with what the target runs, and when the target runs ChangeRequests the tag lacks, as a tag cut from another branch
 * does, asks whether to deploy over them; nobody answering, or a full-auto Team, deploys nothing. A `rollback` skips
 * the guard. A target that names Runners deploys files a person has not approved for it only once one does, and a deploy
 * the Mission's delivery grant does not cover runs only once a person says so. It holds `deploy:<repository>:<target>` while it deploys, runs the repository's `deploy` command
 * (`deploy <tag> <previous>`, with `KITMAN_DEPLOY_TARGET`) with no agent, and records the outcome. A repository
 * with no deploy command reports the deploy with an Event instead, and a failed or late one asks whether to retry, roll
 * back or leave it. With `promote`, it promotes the tag along the repository's Deploy Targets up to `target` that way, one
 * target at a time, asking before each but the first; a full-auto Team goes on.
 */
export const deployLoop = defineLoop({
  id: 'deploy',
  version: '1.7.0',
  intent: {
    goal: 'Deploy the released tag it was given to its Deploy Target, or say why the target does not run it.',
    doneWhen: [
      "The Output's `status` is one of `deployed`, `published`, `rolled_back`, `deploy_failed`, `rollback_failed`, `export_failed`, `timed_out` and `not_deployed`, and its `reason` says what happened.",
      "The Output's `tag` and `target` name the tag and the Deploy Target."
    ]
  },
  title: 'Deploy',
  description: 'Deploys a released tag to a Deploy Target, asking before it takes live work away.',
  input: Input,
  output: DeployOutput,
  agents: {},
  checkout: 'read',
  capabilities: ['ask', 'verify', 'claim', 'run_command', 'publish_release', 'merge_change_request'],
  run: (input: Input) =>
    Effect.gen(function* () {
      const repository = (yield* runContext).repository?.repoBinding.id

      if (repository === undefined)
        return yield* new StepFailed({ step: 'claim', reason: 'The Run has no repository to deploy' })

      const one = {
        tag: input.tag,
        rollback: input.rollback === true,
        repository,
        ...(input.previous === undefined ? undefined : { previous: input.previous }),
        deployEvent: input.deployEvent ?? 'deploy',
        timeoutMinutes: input.deployTimeoutMinutes ?? 60
      }

      const target = input.target ?? defaultTarget

      const ended = yield* input.promote === true ? promote(one, target) : deployTo({ ...one, target })

      return ended.status === 'export_failed'
        ? { ...ended, unsettled: [`Left to do after the deploy: ${ended.reason}`] }
        : ended
    })
})

export default deployLoop
