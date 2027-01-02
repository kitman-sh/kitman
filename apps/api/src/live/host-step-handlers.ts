import { RunnerRpcError, type ProgramLease } from '@kitman/live/rpc/runner'
import {
  ApplicationError,
  EffectUnconfirmedError,
  type HostEffect,
  type HostEffects,
  type OpenedChangeRequest,
  type ProgramRunStoreValue,
  type RunFileScope,
  type RunFileStoreValue,
  startedChildPrefix
} from '@kitman/application'
import {
  conversationDeferred,
  ClaimOffersStep,
  DeployTargetStep,
  LiveBranchesStep,
  MergedChangeRequestStep,
  nextEventsDeferredName,
  ProposalStep,
  ReadEventsStep,
  SimilarStep,
  FindingFatesStep,
  SuggestRelationsStep,
  RecordDeployStep,
  RecordMeasureStep,
  RecordRevertStep,
  RecoverRunStep,
  RetryRunStep,
  PmAnswerStep,
  HandOnStep,
  PassTurnStep,
  PmQuestionGroundsStep,
  DecisionWriteBackGroundsStep,
  ApplyDecisionWriteBacksStep,
  ProposeMissionStep,
  ReviseMissionProposalStep,
  WithdrawMissionProposalStep,
  ProposalCommentsStep,
  ReplyToProposalStep,
  RecordProposalRoundStep,
  NarrowTaskStep,
  ProposeLessonStep,
  ConfirmKitmanBugStep,
  OpenQuestionStep,
  WithdrawQuestionStep,
  WithdrawStep,
  AskerReplyStep,
  AskerWritingStep,
  StartChildStep,
  StartRunStep,
  type HostStepHandlers,
  type KitmanHostStep
} from '@kitman-sh/sdk/program'
import { parseDate } from '@kitman/core/time'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { isDateTime } from '@kitman/core/schema'
import { HttpError } from '../http-error'
import type { ProgramCaller, RunnerService } from '../services/runner.service'

/** Answers these refusals with a 423, which ends the Step, where a 500 replays the call. */
const lockedOn =
  (...codes: readonly string[]) =>
  <Failure>(failure: Failure) =>
    failure instanceof ApplicationError && codes.includes(failure.code)
      ? new HttpError(423, failure.code, failure.message)
      : failure

/** Refusals of a Child Run, or of a retried Run, while another Run holds its branch or its Task. */
export const branchHeld = lockedOn('task_branch_busy', 'epic_landing', 'task_run_unsettled')

/** A start refused for its busy branch replays until the branch is free, as deployed PMs park the Task when it fails. */
const taskHeld = lockedOn('task_run_unsettled')

/**
 * An engine built before it could wait crashes on a 503 and replays, as it did on the 500 an unreachable forge was. An
 * outcome the ledger holds as unknown was refused then, and still is.
 */
const refusedWhenUnconfirmed = <A, R>(effect: Effect.Effect<A, Error, R>) =>
  Effect.mapError(effect, failure =>
    failure instanceof EffectUnconfirmedError && failure.recordedUnknown
      ? new ApplicationError('step_refused', failure.message)
      : failure
  )

/** Who asks for a host Step: the program's connection, and whether its engine waits on an unconfirmed effect. */
export type StepCaller = { readonly clientId: number; readonly waitsWhenUnconfirmed: boolean }

/** Waits on an unconfirmed write, as every RunHostStep engine does; an older tag passes the flag its engine sent. */
export const askedBy = (clientId: number, waitsWhenUnconfirmed = true): StepCaller => ({
  clientId,
  waitsWhenUnconfirmed
})

/** The step name of an older tag that sends none; its handler reads no step name. */
export const unnamed = ''

const unconfirmedFor = <A>(caller: StepCaller, effect: Effect.Effect<A, Error>) =>
  caller.waitsWhenUnconfirmed ? effect : refusedWhenUnconfirmed(effect)

const isDateTimeString = Schema.is(Schema.String.check(isDateTime))

/** Holds a request to its schema's checks, which RunHostStep leaves unchecked. */
const checked = <Request>(schema: Schema.Codec<Request, unknown>, request: Request) =>
  Schema.decodeEffect(Schema.toType(schema))(request).pipe(
    Effect.mapError(
      error =>
        new RunnerRpcError({
          code: 'host_step_request_invalid',
          message: `Kitman cannot take this Step's request: ${error.message}`,
          status: 400
        })
    )
  )

/** What the handlers need of the Runner RPC: the caller's identity, the Run's journal and the Runner's services. */
export type HostStepHandlerContext = {
  readonly runners: RunnerService['Service']
  readonly programCaller: (
    clientId: number
  ) => Effect.Effect<{ readonly runnerId: string; readonly as: ProgramCaller }, RunnerRpcError>
  readonly journal: <A>(
    clientId: number,
    lease: ProgramLease,
    write: (store: ProgramRunStoreValue) => Effect.Effect<A, Error>
  ) => Effect.Effect<A, RunnerRpcError>
  /** The Run File store, for the Run the caller's lease holds. */
  readonly runFilesOf: (
    clientId: number,
    lease: ProgramLease
  ) => Effect.Effect<{ readonly store: RunFileStoreValue; readonly scope: RunFileScope }, RunnerRpcError>
  readonly call: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, RunnerRpcError, R>
  readonly required: <A>(method: A | undefined) => Effect.Effect<A, RunnerRpcError>
}

/** One handler per host Step the SDK defines; RunHostStep and each older tag reach it. */
export const hostStepHandlersFor = ({
  runners,
  programCaller,
  journal,
  runFilesOf,
  call,
  required
}: HostStepHandlerContext) => {
  /** Asks the host effects the program's lease may make. */
  const withHostEffects = <A>(
    caller: StepCaller,
    lease: ProgramLease,
    use: (effects: HostEffects['Service']) => Effect.Effect<A, Error>
  ) =>
    Effect.gen(function* () {
      const program = yield* programCaller(caller.clientId)
      const hostEffects = yield* required(runners.programHostEffects)

      return yield* call(unconfirmedFor(caller, Effect.flatMap(hostEffects(program.as, program.runnerId, lease), use)))
    })

  /** A write outside Kitman, made once per Run and Step through the external-effect ledger. */
  const performed = (caller: StepCaller, lease: ProgramLease, step: string, effect: HostEffect) =>
    Effect.gen(function* () {
      const program = yield* programCaller(caller.clientId)
      const perform = yield* required(runners.performHostEffect)

      return yield* call(unconfirmedFor(caller, perform(program.as, program.runnerId, lease, { step, effect })))
    })

  return {
    changeRequest: ({ integration, ...request }, { lease, step, options }) =>
      performed(options, lease, step, {
        kind: 'change_request',
        ...request,
        ...(integration === undefined ? undefined : { integration })
      }).pipe(
        Effect.filterOrFail(
          (opened): opened is OpenedChangeRequest => opened !== undefined,
          () => new RunnerRpcError({ code: 'step_refused', message: 'Kitman opened no ChangeRequest', status: 400 })
        )
      ),
    changeRequestBetween: ({ target, repoBindingId, ...request }, { lease, step, options }) =>
      withHostEffects(options, lease, effects =>
        effects.branchChangeRequest(lease, {
          step,
          ...request,
          ...(target === undefined ? undefined : { target }),
          ...(repoBindingId === undefined ? undefined : { repoBindingId })
        })
      ),
    branch: ({ from, repoBindingId, ...request }, { lease, options }) =>
      withHostEffects(options, lease, effects =>
        effects.branch(lease, {
          ...request,
          ...(from === undefined ? undefined : { from }),
          ...(repoBindingId === undefined ? undefined : { repoBindingId })
        })
      ),
    writeBack: ({ milestone, changeRequestUrl }, { lease, step, options }) =>
      Effect.asVoid(
        performed(options, lease, step, {
          kind: 'write_back',
          ...(milestone === undefined ? undefined : { milestone }),
          ...(changeRequestUrl === undefined ? undefined : { changeRequestUrl })
        })
      ),
    comment: (request, { lease, step, options }) =>
      Effect.asVoid(performed(options, lease, step, { kind: 'post_comment', ...request })),
    artifact: ({ data, files, ...artifact }, { lease, step, options }) =>
      journal(options.clientId, lease, store =>
        store.storeArtifact(lease, {
          step,
          ...artifact,
          ...(data === undefined ? undefined : { data }),
          ...(files === undefined ? undefined : { fileIds: files.map(shown => shown.id) })
        })
      ),
    file: (_request, { step }) =>
      Effect.fail(
        new RunnerRpcError({
          code: 'host_step_runner_local',
          message: `Step "${step}" keeps its file through the Run File procedures`,
          status: 400
        })
      ),
    pageSections: ({ file }, { lease, options }) =>
      Effect.flatMap(runFilesOf(options.clientId, lease), ({ store, scope }) =>
        call(store.pageSections(scope, { fileId: file.id }))
      ),
    note: ({ artifactId, kind, text }, { lease, step, options }) =>
      journal(options.clientId, lease, store =>
        store.recordNote(lease, {
          step,
          text,
          ...(artifactId === undefined ? undefined : { artifactId }),
          ...(kind === undefined ? undefined : { kind })
        })
      ),
    createTasks: ({ tickets, missionId, ...pickup }, { lease, options }) =>
      Effect.map(
        journal(options.clientId, lease, store =>
          store.createPlanTasks(
            lease,
            tickets.map(({ outcome, repoBindingId, domain, paths, ...ticket }) => ({
              ...ticket,
              ...(outcome === undefined ? undefined : { outcome }),
              ...(repoBindingId === undefined ? undefined : { repoBindingId }),
              ...(domain === undefined ? undefined : { domain }),
              ...(paths === undefined ? undefined : { paths })
            })),
            missionId,
            pickup
          )
        ),
        tasks => ({ tasks })
      ),
    alertTask: (request, { lease, step, options }) =>
      journal(options.clientId, lease, store => store.alertTask(lease, { step, ...request })),
    followUp: ({ subject, existing, ...request }, { lease, step, options }) =>
      journal(options.clientId, lease, store =>
        store.followUp(lease, { step, ...request, subject: subject ?? [], existing: existing ?? 'keep' })
      ),
    splitOff: (request, { lease, step, options }) =>
      journal(options.clientId, lease, store => store.splitOff(lease, { step, ...request })),
    integrationBranch: ({ repoBindingId, base }, { lease, options }) =>
      withHostEffects(options, lease, effects =>
        base === true
          ? effects.integrationBranch(lease, undefined, true)
          : effects.integrationBranch(lease, repoBindingId)
      ),
    deliveryBase: (_request, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.integrationBranch(lease, undefined, true)),
    mergeChangeRequest: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.merge(lease, { step, ...request })),
    blockersInBase: ({ ticket }, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.blockersInBase(lease, ticket === undefined ? {} : { ticket })),
    similar: (request, { lease, step, options }) =>
      Effect.flatMap(checked(SimilarStep.request, request), input =>
        journal(options.clientId, lease, store => store.similar(lease, { step, input }))
      ),
    findingFates: (request, { lease, step, options }) =>
      Effect.flatMap(checked(FindingFatesStep.request, request), input =>
        journal(options.clientId, lease, store => store.findingFates(lease, { step, input }))
      ),
    suggestRelations: (request, { lease, step, options }) =>
      Effect.flatMap(checked(SuggestRelationsStep.request, request), input =>
        journal(options.clientId, lease, store => store.suggestRelations(lease, { step, input }))
      ),
    branchPipeline: (request, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.branchPipeline(lease, request)),
    mergeQueue: (request, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.mergeQueue(lease, request)),
    enqueueChangeRequest: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.enqueue(lease, { step, ...request })),
    dequeueChangeRequest: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.dequeue(lease, { step, ...request })),
    approveChangeRequest: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.approveChangeRequest(lease, { step, ...request })),
    closeChangeRequest: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.closeChangeRequest(lease, { step, ...request })),
    discardBranch: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.discardBranch(lease, { step, ...request })),
    deleteBranch: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.deleteBranch(lease, { step, ...request })),
    // Wider than its Step's request: the older tag may name neither a ChangeRequest nor a ref, which Kitman refuses.
    rerunPipeline: (
      request: Omit<Parameters<HostEffects['Service']['rerunPipeline']>[1], 'step'>,
      { lease, step, options }
    ) => withHostEffects(options, lease, effects => effects.rerunPipeline(lease, { step, ...request })),
    reportPipeline: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.reportPipeline(lease, { step, ...request })),
    release: ({ revision, ...request }, { lease, step, options }) =>
      withHostEffects(options, lease, effects =>
        effects.release(lease, { step, ...request, ...(revision === undefined ? undefined : { revision }) })
      ),
    recordRelease: (request, { lease, step, options }) =>
      withHostEffects(options, lease, effects => effects.recordRelease(lease, { step, ...request })),
    prepareCommandRelease: (request, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.prepareCommandRelease(lease, request)),
    verifyCommandRelease: (request, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.verifyCommandRelease(lease, request)),
    pipelineStatus: ({ changeRequestId, behind, forgeChecksRequired }, { lease, options }) =>
      withHostEffects(options, lease, effects =>
        effects.pipelineStatus(lease, {
          changeRequestId,
          ...(behind === true ? { behind } : undefined),
          ...(forgeChecksRequired === true ? { forgeChecksRequired } : undefined)
        })
      ),
    reviewThreads: ({ changeRequestId }, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.reviewThreads(lease, { changeRequestId })),
    openChangeRequests: ({ authors }, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.openChangeRequests(lease, { authors })),
    ownChangeRequests: (_request, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.ownChangeRequests(lease)),
    transcripts: ({ missionId, fileIntoMissionId, ...request }, { lease, step, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const readTranscripts = yield* required(runners.readTranscripts)

        return yield* call(
          readTranscripts(program.as, program.runnerId, lease, {
            step,
            ...request,
            ...(missionId === undefined ? undefined : { projectId: missionId }),
            ...(fileIntoMissionId === undefined ? undefined : { fileIntoProjectId: fileIntoMissionId })
          })
        )
      }),
    runTelemetry: (request, { lease, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const readRunTelemetry = yield* required(runners.readRunTelemetry)

        return yield* call(readRunTelemetry(program.as, program.runnerId, lease, request))
      }),
    comparisonTasks: (request, { lease, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const selectComparisonTasks = yield* required(runners.selectComparisonTasks)

        return yield* call(selectComparisonTasks(program.as, program.runnerId, lease, request))
      }),
    propose: (proposal, { lease, step, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const propose = yield* required(runners.propose)

        const made = yield* call(
          propose(program.as, program.runnerId, lease, {
            step,
            proposal:
              proposal.kind === 'memory'
                ? proposal
                : {
                    kind: 'task',
                    title: proposal.title,
                    description: proposal.description,
                    ...(proposal.teamId === undefined ? undefined : { teamId: proposal.teamId }),
                    ...(proposal.missionId === undefined ? undefined : { projectId: proposal.missionId }),
                    ...(proposal.key === undefined ? undefined : { key: proposal.key }),
                    citations: proposal.citations
                  }
          })
        )

        return {
          kind: made.kind === 'memory' ? ('memory' as const) : ('task' as const),
          id: made.id,
          ...(made.matched === true ? { matched: true } : undefined),
          ...(made.task === undefined ? undefined : { task: made.task })
        }
      }),
    projectActivity: ({ missionId }, { lease, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const readProject = yield* required(runners.readProject)

        return yield* call(readProject(program.as, program.runnerId, lease, missionId))
      }),
    draftUpdate: ({ writtenFrom: { since, ...writtenFrom }, missionId, ...request }, { lease, step, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const draftUpdate = yield* required(runners.draftUpdate)

        return yield* call(
          draftUpdate(program.as, program.runnerId, lease, {
            ...request,
            projectId: missionId,
            step,
            writtenFrom: { ...writtenFrom, ...(since === undefined ? undefined : { since }) }
          })
        )
      }),
    recordMeasure: (request, { lease, step, options }) =>
      Effect.gen(function* () {
        const { at, ...value } = yield* checked(RecordMeasureStep.request, request)

        if (at !== undefined && !isDateTimeString(at))
          return yield* new RunnerRpcError({
            code: 'host_step_request_invalid',
            message: `Kitman cannot take this Step's request: at is not an RFC 3339 date-time`,
            status: 400
          })

        const program = yield* programCaller(options.clientId)
        const recordMeasure = yield* required(runners.recordMeasure)

        return yield* call(
          recordMeasure(program.as, program.runnerId, lease, {
            ...value,
            step,
            ...(at === undefined ? undefined : { at: DateTime.toDateUtc(DateTime.makeUnsafe(at)) })
          })
        )
      }),
    callableLoops: ({ taskId }, { lease, options }) =>
      journal(options.clientId, lease, store =>
        Effect.map(store.callableLoops(lease, taskId === undefined ? {} : { taskId }), loops => ({ loops }))
      ),
    recordDeploy: (request, { lease, step, options }) =>
      Effect.flatMap(checked(RecordDeployStep.request, request), deploy =>
        journal(options.clientId, lease, store => store.recordDeploy(lease, { step, ...deploy }))
      ),
    deployTarget: (request, { lease, options }) =>
      Effect.flatMap(checked(DeployTargetStep.request, request), ({ target, revision }) =>
        journal(options.clientId, lease, store =>
          revision === undefined ? store.deployTarget(lease, target) : store.deployTarget(lease, target, { revision })
        )
      ),
    mergedChangeRequest: (request, { lease, options }) =>
      Effect.flatMap(checked(MergedChangeRequestStep.request, request), ({ changeRequestId }) =>
        journal(options.clientId, lease, store => store.mergedChangeRequest(lease, changeRequestId))
      ),
    liveBranches: (request, { lease, options }) =>
      Effect.flatMap(checked(LiveBranchesStep.request, request), ({ changeRequestId }) =>
        journal(options.clientId, lease, store => store.liveBranches(lease, changeRequestId))
      ),
    claimOffers: (request, { lease, options }) =>
      Effect.flatMap(checked(ClaimOffersStep.request, request), ({ resource }) =>
        Effect.map(
          journal(options.clientId, lease, store => store.claimOffers(lease, resource)),
          waiting => ({ waiting })
        )
      ),
    recordRevert: (request, { lease, step, options }) =>
      Effect.flatMap(checked(RecordRevertStep.request, request), ({ reason, ...revert }) =>
        journal(options.clientId, lease, store =>
          store.recordRevert(lease, { step, ...revert, ...(reason === undefined ? undefined : { reason }) })
        )
      ),
    taskCriteria: (_request, { lease, options }) =>
      journal(options.clientId, lease, store => store.taskCriteria(lease)),
    runFileRoom: (_request, { lease, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const runFiles = yield* required(runners.runFiles)

        const { store, scope } = yield* call(runFiles(program.as, program.runnerId, lease))

        if (!('lease' in scope))
          return yield* new RunnerRpcError({
            code: 'runner_call_refused',
            message: "Only the Run's program reads its file room",
            status: 403
          })

        return yield* call(Effect.map(store.leasedFileRoom(scope), files => ({ files })))
      }),
    taskSplit: (_request, { lease, options }) => journal(options.clientId, lease, store => store.taskSplit(lease)),
    pmStanding: (_request, { lease, options }) => journal(options.clientId, lease, store => store.pmStanding(lease)),
    listMissions: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.listMissions(lease, request)),
    getMission: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.getMission(lease, request.missionId)),
    missionStanding: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.missionStanding(lease, request.missionId)),
    missionWork: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.missionWork(lease, request.missionId)),
    moveTargetDate: (request, { lease, options }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(options.clientId)
        const moveTargetDate = yield* required(runners.moveTargetDate)

        return yield* call(moveTargetDate(program.as, program.runnerId, lease, request))
      }),
    claimMissionPm: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.claimMissionPm(lease, request)),
    recoverRun: (request, { lease, options }) =>
      Effect.flatMap(checked(RecoverRunStep.request, request), recovery =>
        journal(options.clientId, lease, store => store.recoverRun(lease, recovery))
      ),
    releaseMissionPm: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.releaseMissionPm(lease, request)),
    retryRun: (request, { lease, options }) =>
      Effect.flatMap(checked(RetryRunStep.request, request), retry =>
        journal(options.clientId, lease, store => store.retryRun(lease, retry).pipe(Effect.mapError(branchHeld)))
      ),
    pmRunOf: (request, { lease, options }) => journal(options.clientId, lease, store => store.pmRunOf(lease, request)),
    pmConversationGrounds: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.pmConversationGrounds(lease, request)),
    pmAnswer: (request, { lease, options }) =>
      Effect.flatMap(checked(PmAnswerStep.request, request), ({ questionId, answer, reason, kind, precedent }) =>
        journal(options.clientId, lease, store =>
          Effect.map(store.pmAnswer(lease, { questionId, value: answer, reason, kind, precedent }), () => ({
            questionId
          }))
        )
      ),
    handOn: (request, { lease, options }) =>
      Effect.flatMap(checked(HandOnStep.request, request), handOff =>
        journal(options.clientId, lease, store =>
          Effect.map(store.handOn(lease, handOff), () => ({ questionId: handOff.questionId }))
        )
      ),
    passTurn: (request, { lease, options }) =>
      Effect.flatMap(checked(PassTurnStep.request, request), pass =>
        journal(options.clientId, lease, store =>
          Effect.map(store.passTurn(lease, pass), () => ({ questionId: pass.questionId }))
        )
      ),
    pmQuestionGrounds: (request, { lease, options }) =>
      Effect.flatMap(checked(PmQuestionGroundsStep.request, request), of =>
        journal(options.clientId, lease, store => store.pmQuestionGrounds(lease, of))
      ),
    decisionWriteBackGrounds: (request, { lease, options }) =>
      Effect.flatMap(checked(DecisionWriteBackGroundsStep.request, request), of =>
        journal(options.clientId, lease, store => store.decisionWriteBackGrounds(lease, of))
      ),
    applyDecisionWriteBacks: (request, { lease, step, options }) =>
      Effect.gen(function* () {
        const writeBacks = yield* checked(ApplyDecisionWriteBacksStep.request, request)
        const program = yield* programCaller(options.clientId)
        const applyDecisionWriteBacks = yield* required(runners.applyDecisionWriteBacks)

        return yield* call(applyDecisionWriteBacks(program.as, program.runnerId, lease, { step, ...writeBacks }))
      }),
    missionCatchUp: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.missionCatchUp(lease, request)),
    failureStanding: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.failureStanding(lease, request)),
    proposalGrounds: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.proposalGrounds(lease, request)),
    proposeMission: (request, { lease, options }) =>
      Effect.flatMap(checked(ProposeMissionStep.request, request), proposed =>
        journal(options.clientId, lease, store => store.proposeMission(lease, proposed))
      ),
    reviseMissionProposal: (request, { lease, options }) =>
      Effect.flatMap(checked(ReviseMissionProposalStep.request, request), revised =>
        journal(options.clientId, lease, store => store.reviseMissionProposal(lease, revised))
      ),
    withdrawMissionProposal: (request, { lease, options }) =>
      Effect.flatMap(checked(WithdrawMissionProposalStep.request, request), withdrawn =>
        journal(options.clientId, lease, store => store.withdrawMissionProposal(lease, withdrawn))
      ),
    proposalComments: (request, { lease, options }) =>
      Effect.flatMap(checked(ProposalCommentsStep.request, request), read =>
        journal(options.clientId, lease, store => store.proposalComments(lease, read))
      ),
    replyToProposal: (request, { lease, options }) =>
      Effect.flatMap(checked(ReplyToProposalStep.request, request), reply =>
        journal(options.clientId, lease, store => store.replyToProposal(lease, reply))
      ),
    recordProposalRound: (request, { lease, options }) =>
      Effect.flatMap(checked(RecordProposalRoundStep.request, request), round =>
        journal(options.clientId, lease, store => store.recordProposalRound(lease, round))
      ),
    startGate: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.startGate(lease, request)),
    activateMission: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.activateMission(lease, request)),
    parkTask: (request, { lease, step, options }) =>
      journal(options.clientId, lease, store => store.parkTask(lease, { step, ...request })),
    diagnosisGrounds: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.diagnosisGrounds(lease, request)),
    narrowTask: (request, { lease, options }) =>
      Effect.flatMap(checked(NarrowTaskStep.request, request), narrow =>
        journal(options.clientId, lease, store => store.narrowTask(lease, narrow))
      ),
    landingGrounds: (request, { lease, options }) =>
      withHostEffects(options, lease, effects => effects.landingGrounds(lease, request)),
    stopIdleRun: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.stopIdleRun(lease, request)),
    proposeLesson: (request, { lease, step, options }) =>
      Effect.gen(function* () {
        const lesson = yield* checked(ProposeLessonStep.request, request)
        const program = yield* programCaller(options.clientId)
        const proposeLesson = yield* required(runners.proposeLesson)

        return yield* call(proposeLesson(program.as, program.runnerId, lease, { step, ...lesson }))
      }),
    fileKitmanBug: (request, { lease, step, options }) =>
      journal(options.clientId, lease, store => store.fileKitmanBug(lease, { step, ...request })),
    sendKitmanBug: (request, { lease, step, options }) =>
      journal(options.clientId, lease, store => store.sendKitmanBug(lease, { step, ...request })),
    confirmKitmanBug: (request, { lease, step, options }) =>
      Effect.flatMap(checked(ConfirmKitmanBugStep.request, request), confirm =>
        journal(options.clientId, lease, store => store.confirmKitmanBug(lease, { step, ...confirm }))
      ),
    blockOnFeedback: (request, { lease, step, options }) =>
      journal(options.clientId, lease, store => store.blockOnFeedback(lease, { step, ...request })),
    unparkTasks: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.unparkTasks(lease, request)),
    releaseBacklog: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.releaseBacklog(lease, request)),
    openQuestion: (request, { lease, step, options }) =>
      Effect.flatMap(checked(OpenQuestionStep.request, request), question =>
        journal(options.clientId, lease, store => store.openQuestion(lease, step, question))
      ),
    withdraw: (request, { lease, options }) =>
      Effect.flatMap(checked(WithdrawStep.request, request), question =>
        journal(options.clientId, lease, store => store.withdrawQuestionByName(lease, question))
      ),
    withdrawQuestion: (request, { lease, options }) =>
      Effect.flatMap(checked(WithdrawQuestionStep.request, request), question =>
        journal(options.clientId, lease, store => store.withdrawQuestion(lease, question))
      ),
    proposal: (request, { lease, options }) =>
      Effect.flatMap(checked(ProposalStep.request, request), read =>
        journal(options.clientId, lease, store => store.missionProposal(lease, read))
      ),
    nextEvents: (request, { lease, step, options }) =>
      Effect.flatMap(checked(ReadEventsStep.request, request), ({ until, wait, ...read }) => {
        const untilAt = until === undefined ? undefined : parseDate(until)

        if (until !== undefined && untilAt === undefined)
          return Effect.fail(
            new RunnerRpcError({
              code: 'host_step_request_invalid',
              message: `Kitman cannot take this Step's request: until is not an ISO time`,
              status: 400
            })
          )

        const waitFor = {
          deferredName: nextEventsDeferredName(step),
          ...(untilAt === undefined ? undefined : { until: untilAt })
        }

        return journal(options.clientId, lease, store =>
          store.readEvents(lease, { step, ...read, ...(wait === true ? { wait: waitFor } : undefined) })
        )
      }),
    startChild: (request, { lease, step, options }) =>
      Effect.flatMap(checked(StartChildStep.request, request), ({ constraints, byId, ...child }) =>
        journal(options.clientId, lease, store =>
          store
            .admitChild(lease, {
              step,
              ...child,
              deferredName: `${startedChildPrefix}${step}`,
              ...(constraints === undefined ? undefined : { constraints }),
              ...(byId === true ? { byId } : undefined)
            })
            .pipe(Effect.mapError(taskHeld))
        )
      ),
    stopChild: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.stopChild(lease, request)),
    pauseChild: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.pauseChild(lease, request)),
    resumeChild: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.resumeChild(lease, request)),
    childRuns: (_request, { lease, options }) =>
      journal(options.clientId, lease, store => Effect.map(store.childRuns(lease), children => ({ children }))),
    startRun: (request, { lease, step, options }) =>
      Effect.flatMap(checked(StartRunStep.request, request), ({ byId: _byId, ...start }) =>
        journal(options.clientId, lease, store =>
          store.startRun(lease, { step, ...start }).pipe(Effect.mapError(taskHeld))
        )
      ),
    runResult: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.runResult(lease, request)),
    runArtifact: (request, { lease, options }) =>
      journal(options.clientId, lease, store => store.runArtifact(lease, request)),
    openConversation: (request, { lease, step, options }) =>
      journal(options.clientId, lease, store =>
        store.openConversation(lease, { step, deferredName: conversationDeferred(step).name, ...request })
      ),
    askerReply: (request, { lease, step, options }) =>
      Effect.flatMap(checked(AskerReplyStep.request, request), ({ questionId, words, draft, idempotencyKey }) =>
        journal(options.clientId, lease, store =>
          Effect.map(
            store.askerReply(lease, {
              step,
              questionId,
              reply: { words, ...(draft === undefined ? undefined : { draft }), idempotencyKey }
            }),
            message => ({
              messageId: message.id,
              ...(message.draftedOptionId === undefined ? undefined : { draftedOptionId: message.draftedOptionId })
            })
          )
        )
      ),
    askerWriting: (request, { lease, options }) =>
      Effect.flatMap(checked(AskerWritingStep.request, request), ({ decision, state }) =>
        journal(options.clientId, lease, store => Effect.as(store.recordRunAskerWriting(lease, decision, state), {}))
      )
  } satisfies HostStepHandlers<KitmanHostStep, StepCaller, never>
}
