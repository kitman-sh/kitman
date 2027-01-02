import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  agent,
  artifact,
  ask,
  blocks,
  capture,
  captureBaseline,
  changedSurfaces,
  command,
  compare,
  deployTarget,
  type DescribedSurfaces,
  evidenceGate,
  file,
  green,
  isLevel,
  pageSections,
  phase,
  recordDeploy,
  releaseBuild,
  releasesOn,
  runContext,
  runDeploy,
  startChild,
  StepFailed,
  surface,
  surfaceAddress,
  surfaces,
  type RunFile
} from '@kitman-sh/sdk/loop'
import { opened, rallied } from '@kitman-sh/software-engineering'

const Fixed = Schema.Struct({ summary: Schema.String })

const Seen = Schema.Struct({ problems: Schema.Array(Schema.String) })

const Verdict = Schema.Struct({ approve: Schema.Boolean })

export const agents = (prompt: string) =>
  Effect.gen(function* () {
    // #region agents
    const implementer = agent('implementer')
    const reviewer = agent('reviewer')

    const fixed = yield* implementer('fix', { prompt, output: Fixed })
    const verdict = yield* reviewer('review', { prompt: fixed.summary, output: Verdict })

    const answer = yield* ask('approve', {
      question: `Merge it? The reviewer says ${verdict.approve ? 'yes' : 'no'}.`,
      options: [
        { id: 'merge', label: 'Merge', consequence: 'The change lands on the target branch.' },
        { id: 'wait', label: 'Wait', consequence: 'Nothing lands.' }
      ],
      recommendation: { option: verdict.approve ? 'merge' : 'wait', why: 'The reviewer read the change.' }
    })
    // #endregion

    return answer
  })

export const decided = (changeRequestId: string, screenshot: RunFile, launchTaskId: string) =>
  Effect.gen(function* () {
    // #region decision
    const chosen = yield* ask('merge', {
      question: 'Merge the search rewrite?',
      options: [
        { id: 'merge', label: 'Merge it', consequence: 'It ships in the next release.', action: 'Merge' },
        { id: 'wait', label: 'Wait', consequence: 'It stays open until you say so.' }
      ],
      recommendation: { option: 'merge', why: 'Review approved it and the checks pass.' },
      body: [blocks.diff(changeRequestId, ['src/search.ts']), blocks.image(screenshot, 'The results page')],
      unanswered: { applies: 'wait', on: '2 days' },
      auto: 'merge',
      holds: [launchTaskId]
    })

    switch (chosen) {
      case 'merge':
        return { status: 'merging' }
      case 'wait':
        return { status: 'waiting' }
    }
    // #endregion
  })

export const phases = (prompt: string) =>
  Effect.gen(function* () {
    const implementer = agent('implementer')
    const reviewer = agent('reviewer')

    // #region phase
    const fixed = yield* phase('Implement', implementer('fix', { prompt, output: Fixed }))

    const verdict = yield* phase('Review', reviewer('review', { prompt: fixed.summary, output: Verdict }), {
      round: 1,
      maxRounds: 3
    })
    // #endregion

    return verdict
  })

export const changelog = (previousTag: string, tag: string) =>
  Effect.gen(function* () {
    // #region command
    const written = yield* command('changelog', { run: 'changelog', args: [previousTag, tag] })

    if (written.status !== 'exited') return { status: written.status }

    if (written.exitCode !== 0) return yield* new StepFailed({ step: 'changelog', reason: written.lastLine })
    // #endregion

    return { status: 'written' }
  })

// #region platform-build
export const buildForArm64 = (tag: string) =>
  Effect.gen(function* () {
    const { digests, platforms, release } = yield* releaseBuild('before', { tag })
    const revision = release?.commit

    if (revision === undefined || !platforms.includes('linux/arm64') || digests['linux/arm64'] !== undefined)
      return digests

    const built = yield* command('build-arm64', { run: 'build', args: [tag], revision, tag, platform: 'linux/arm64' })

    if (built.status !== 'exited' || built.exitCode !== 0)
      return yield* new StepFailed({ step: 'build-arm64', reason: `The build ended ${built.status}` })

    return (yield* releaseBuild('after', { tag })).digests
  })
// #endregion

export const screenshot = Effect.gen(function* () {
  // #region file
  const after = yield* file('after-screenshot', { path: 'out/after.png', caption: 'After the fix' })

  yield* artifact('review', { kind: 'review', title: 'Review', text: 'The layout is fixed.', files: [after] })
  // #endregion
})

export const missingScreens = (design: { readonly page: RunFile; readonly screens: readonly string[] }) =>
  Effect.gen(function* () {
    // #region page-sections
    const sections = yield* pageSections('sections', { file: design.page })

    if (!sections.page) return yield* new StepFailed({ step: 'sections', reason: 'The design is not an HTML file' })

    const missing = design.screens.filter(screen => !sections.ids.includes(screen))
    // #endregion

    return missing
  })

export const deployOnce = (tag: string) =>
  Effect.gen(function* () {
    // #region deploys
    const { running } = yield* deployTarget('running', { target: 'production' })

    if (running?.tag !== tag) {
      const { status, detail } = yield* runDeploy('deploy', { tag })

      // An export that failed after the deploy leaves production running the tag.
      if (status === 'deployed' || status === 'export_failed' || status === 'failed')
        yield* recordDeploy('record', {
          target: 'production',
          tag,
          status: status === 'export_failed' ? 'deployed' : status,
          detail
        })
    }
    // #endregion
  })

export const readsContext = (input: { readonly ticket: string }) =>
  // #region run-context
  Effect.gen(function* () {
    const { continuing, releaseTrigger } = yield* runContext

    if (releasesOn(releaseTrigger) !== 'merge') return { status: 'merged', reason: 'Release runs later' }

    return { status: 'continued', reason: continuing?.url ?? input.ticket }
  })
// #endregion

export const gated = (changeRequestId: string) =>
  Effect.gen(function* () {
    // #region green
    const gate = yield* green({ changeRequestId }).pipe(
      Effect.map(passed => ({ status: 'green', head: passed.head })),
      Effect.catchTag('PipelineFailed', failed => Effect.succeed({ status: 'red', head: failed.head }))
    )
    // #endregion

    return gate
  })

export const reviewedAndOpened = (target: string, title: string, body: string, claims: readonly string[]) =>
  Effect.gen(function* () {
    // #region opened
    const rally = yield* rallied({
      target,
      outcome: 'feature',
      claims,
      suggested: [],
      maxRounds: 3,
      fixer: 'implementer'
    })

    // The implementer changed nothing, so there is nothing to open.
    if (rally._tag === 'Unchanged') return undefined

    const evidence = evidenceGate({
      outcome: 'feature',
      head: rally.head,
      ...(rally.scope === undefined ? undefined : { review: rally.scope })
    })

    const { changeRequest, approval } = yield* opened({
      title,
      body,
      settled:
        rally._tag === 'Settled' && evidence.settled && rally.conflicts.length === 0
          ? { head: rally.head.revision, summary: `Review round ${rally.round} passed.`, review: rally.review }
          : undefined
    })
    // #endregion

    return { changeRequest, approval }
  })

export const builtInBoth = (taskId: string, copyId: string) =>
  Effect.gen(function* () {
    // #region both-sandboxes
    const inVm = yield* startChild('in-vm', { id: 'build' }, { taskId }, { sandbox: 'vm' })
    const inCurrent = yield* startChild('in-current', { id: 'build' }, { taskId: copyId }, { sandbox: 'current' })
    // #endregion

    return [inVm.runId, inCurrent.runId]
  })

export const releaseQuestions = (previousTag: string, revision: string, running: string, changeRequestId: string) =>
  Effect.gen(function* () {
    // #region compare
    // What is in this release?
    const contents = (yield* compare('contents', { base: previousTag, head: revision })).ahead.changeRequests

    // Would deploying this take live work away?
    const live = yield* compare('live', { base: running, head: revision })
    const takesWorkAway = !isLevel(live) // live.behind lists what would go

    // Is this change already on that branch?
    const branch = yield* compare('landed', { base: 'origin/release/1.4', head: revision })
    const notYetOnBranch = branch.ahead.changeRequests.some(found => found.id === changeRequestId)
    // #endregion

    return { contents, takesWorkAway, notYetOnBranch }
  })

export const look = (reviewBase: string, head: string) =>
  Effect.gen(function* () {
    // #region surfaces
    const described = yield* surfaces('surfaces')
    const touched = yield* changedSurfaces('touched', described, { from: reviewBase, to: head })

    const seen = yield* agent('looker')('look', {
      prompt: 'Open each Surface and say what is broken.',
      output: Seen,
      surfaces: touched.map(name => surface(described, name, { at: head }))
    })
    // #endregion

    return seen
  })

export const compared = (described: DescribedSurfaces, head: string, reviewBase: string) =>
  Effect.gen(function* () {
    const targets = [{ id: 'inbox', locator: { path: '/inbox' } }]

    // #region baseline
    const shots = yield* capture('shots', surface(described, 'web', { at: head }), { targets })
    const before = yield* captureBaseline('before', shots, { at: 'base', commit: reviewBase })

    const added = before.captures.filter(shot => shot.status === 'missing' && shot.cause === 'not_found')
    // #endregion

    return added
  })

export const shots = (described: DescribedSurfaces, head: string) =>
  Effect.gen(function* () {
    // #region capture
    const { surface: broughtUp, captures } = yield* capture('shots', surface(described, 'web', { at: head }), {
      targets: [
        { id: 'inbox', locator: { path: '/inbox' } },
        { id: 'settings', locator: { path: '/settings', element: 'main' } }
      ],
      variants: ['phone', 'desktop']
    })

    const taken = captures.flatMap(shot => (shot.status === 'captured' ? [shot.runFile] : []))
    const summary = broughtUp.status === 'up' ? `Took ${taken.length} pictures.` : `Not up: ${broughtUp.stage}.`
    // #endregion

    return { taken, summary }
  })

export const deployed = (described: DescribedSurfaces) =>
  Effect.gen(function* () {
    // #region address
    const live = yield* capture('live', surfaceAddress(described, 'web', { url: 'https://app.example.com' }), {
      targets: [{ id: 'inbox', locator: { path: '/inbox' } }]
    })
    // #endregion

    return live
  })
