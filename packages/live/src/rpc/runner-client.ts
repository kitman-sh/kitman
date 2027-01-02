import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Stream from 'effect/Stream'
import { RpcClient, RpcSerialization } from 'effect/rpc'
import * as Socket from 'effect/socket/Socket'
import {
  ProgramRpcs,
  RunnerHeaders,
  RunnerReplicaRpcs,
  RunnerRpcProtocolVersion,
  RunnerRunFileRpcs,
  type RunnerSignal
} from './runner-group'

/** Bun's WebSocket through `proxy`; a DOM lib's typing of the global does not know its options. */
const proxiedWebSocket = (proxy: string) =>
  Layer.succeed(Socket.WebSocketConstructor)(target => {
    const options: Bun.WebSocketOptions = { proxy }

    return Reflect.construct(globalThis.WebSocket, [target, options])
  })

/** Keepalive cadence below Cloudflare Tunnel's 100 s idle timeout while avoiding noisy 5 s ping storms. */
export const RunnerWebSocketPingInterval = '25 seconds'

/** The Runner RPC over a WebSocket; `proxy` is the HTTP proxy it connects through, as a sandbox's egress proxy. */
export const runnerWebSocketProtocol = (
  url: string,
  options: { readonly proxy?: string } = {}
): Layer.Layer<RpcClient.Protocol> =>
  RpcClient.layerProtocolSocket({
    retryTransientErrors: true,
    pingInterval: RunnerWebSocketPingInterval,
    pingTimeout: RunnerWebSocketPingInterval
  }).pipe(
    Layer.provide(Socket.layerWebSocket(url)),
    Layer.provide(
      options.proxy === undefined ? Socket.layerWebSocketConstructorGlobal : proxiedWebSocket(options.proxy)
    ),
    Layer.provide(RpcSerialization.layerJson)
  )

export function runnerRpcUrl(apiUrl: string) {
  const url = new URL('/v1/runners/rpc', apiUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'

  return url.toString()
}

type ConnectionOptions = {
  readonly runnerId: string
  readonly bearer: Effect.Effect<string, Error>
  readonly protocol: Layer.Layer<RpcClient.Protocol>
}

/** Sends each call with a freshly minted bearer, so a reconnected socket authenticates afresh. */
const authorizer =
  (options: ConnectionOptions) =>
  <A, CallError, R>(call: Effect.Effect<A, CallError, R>) =>
    Effect.flatMap(options.bearer, token =>
      RpcClient.withHeaders(call, {
        authorization: `Bearer ${token}`,
        [RunnerHeaders.runnerId]: options.runnerId,
        [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
      })
    )

const RunnerProcessRpcs = RunnerReplicaRpcs.merge(RunnerRunFileRpcs)

/**
 * A Runner's control connection, open for the caller's scope. `bearer` mints the AgentCredential token sent with
 * each call.
 */
export const makeRunnerRpcClient = (options: ConnectionOptions) =>
  Effect.gen(function* () {
    const protocol = yield* Layer.build(options.protocol)
    const client = yield* RpcClient.make(RunnerProcessRpcs).pipe(Effect.provideContext(protocol))
    const authorized = authorizer(options)

    return {
      claim: (input: Parameters<typeof client.Claim>[0]) => authorized(client.Claim(input)),
      heartbeat: (input: Parameters<typeof client.Heartbeat>[0]) => authorized(client.Heartbeat(input)),
      complete: (input: Parameters<typeof client.Complete>[0]) => authorized(client.Complete(input)),
      release: (input: Parameters<typeof client.Release>[0]) => authorized(client.Release(input)),
      claimEmbedding: (input: Parameters<typeof client.ClaimEmbedding>[0]) => authorized(client.ClaimEmbedding(input)),
      completeEmbedding: (input: Parameters<typeof client.CompleteEmbedding>[0]) =>
        authorized(client.CompleteEmbedding(input)),
      knownEvidence: (input: Parameters<typeof client.KnownEvidence>[0]) => authorized(client.KnownEvidence(input)),
      resolveChecks: (input: Parameters<typeof client.ResolveChecks>[0]) => authorized(client.ResolveChecks(input)),
      holdConstraints: (input: Parameters<typeof client.HoldConstraints>[0]) =>
        authorized(client.HoldConstraints(input)),
      approvedSurface: (input: Parameters<typeof client.ApprovedSurface>[0]) =>
        authorized(client.ApprovedSurface(input)),
      checkBaseline: (input: Parameters<typeof client.CheckBaseline>[0]) => authorized(client.CheckBaseline(input)),
      approveBaseline: (input: Parameters<typeof client.ApproveBaseline>[0]) =>
        authorized(client.ApproveBaseline(input)),
      surfacePrepareSecrets: (input: Parameters<typeof client.SurfacePrepareSecrets>[0]) =>
        authorized(client.SurfacePrepareSecrets(input)),
      createRunFile: (input: Parameters<typeof client.CreateRunFile>[0]) => authorized(client.CreateRunFile(input)),
      runFileParts: (input: Parameters<typeof client.RunFileParts>[0]) => authorized(client.RunFileParts(input)),
      completeRunFile: (input: Parameters<typeof client.CompleteRunFile>[0]) =>
        authorized(client.CompleteRunFile(input)),
      bundle: (digest: string) => authorized(client.Bundle({ digest })),
      settledRuns: (runIds: readonly string[]) => authorized(client.SettledRuns({ runIds })),
      settledRunStates: (runIds: readonly string[]) => authorized(client.SettledRunStates({ runIds })),
      workUnitHolds: (workUnitIds: readonly string[]) => authorized(client.WorkUnitHolds({ workUnitIds })),
      reportSteer: (input: Parameters<typeof client.ReportSteer>[0]) => authorized(client.ReportSteer(input)),
      appendTranscript: (input: Parameters<typeof client.AppendTranscript>[0]) =>
        authorized(client.AppendTranscript(input)),
      reportSizes: (input: Parameters<typeof client.ReportSizes>[0]) => authorized(client.ReportSizes(input)),
      expectedSize: (input: Parameters<typeof client.ExpectedSize>[0]) => authorized(client.ExpectedSize(input)),
      reportEnvironments: (input: Parameters<typeof client.ReportEnvironments>[0]) =>
        authorized(client.ReportEnvironments(input)),
      reportUnclaimedEnvironment: (input: Parameters<typeof client.ReportUnclaimedEnvironment>[0]) =>
        authorized(client.ReportUnclaimedEnvironment(input)),
      createCheckpointFile: (input: Parameters<typeof client.CreateCheckpointFile>[0]) =>
        authorized(client.CreateCheckpointFile(input)),
      checkpointFileParts: (input: Parameters<typeof client.CheckpointFileParts>[0]) =>
        authorized(client.CheckpointFileParts(input)),
      completeCheckpointFile: (input: Parameters<typeof client.CompleteCheckpointFile>[0]) =>
        authorized(client.CompleteCheckpointFile(input)),
      saveCheckpoint: (input: Parameters<typeof client.SaveCheckpoint>[0]) => authorized(client.SaveCheckpoint(input)),
      resumeCheckpoint: (input: Parameters<typeof client.ResumeCheckpoint>[0]) =>
        authorized(client.ResumeCheckpoint(input)),
      askAboutRefusedPush: (input: Parameters<typeof client.AskAboutRefusedPush>[0]) =>
        authorized(client.AskAboutRefusedPush(input)),
      holdRefusedPush: (input: Parameters<typeof client.HoldRefusedPush>[0]) =>
        authorized(client.HoldRefusedPush(input)),
      settledCheckpoints: authorized(client.SettledCheckpoints()),
      forgetCheckpoints: (stepAttemptIds: readonly string[]) =>
        authorized(client.ForgetCheckpoints({ stepAttemptIds })),
      commandRepositories: (input: Parameters<typeof client.CommandRepositories>[0]) =>
        authorized(client.CommandRepositories(input)),
      registryPushAccess: (input: Parameters<typeof client.RegistryPushAccess>[0]) =>
        authorized(client.RegistryPushAccess(input)),
      forgeAccess: (input: Parameters<typeof client.ForgeAccess>[0]) => authorized(client.ForgeAccess(input)),
      repositoryFetchAccess: (repoBindingId: string) => authorized(client.RepositoryFetchAccess({ repoBindingId })),
      checkpointCleanupAccess: (repoBindingId: string) => authorized(client.CheckpointCleanupAccess({ repoBindingId })),
      /** Delivers the replica's signals until the stream ends or fails. */
      listen: (runnerReplicaId: string, onSignal: (signal: RunnerSignal) => Effect.Effect<void>) =>
        authorized(Stream.runForEach(client.Signals({ runnerReplicaId, networkHosts: true }), onSignal)),
      networkHosts: (input: Parameters<typeof client.NetworkHosts>[0]) => authorized(client.NetworkHosts(input))
    }
  })

export type RunnerRpcClient = Effect.Success<ReturnType<typeof makeRunnerRpcClient>>

/** A program process's connection: its journal and domain calls, open for the caller's scope. */
export const makeProgramRpcClient = (options: ConnectionOptions) =>
  Effect.gen(function* () {
    const protocol = yield* Layer.build(options.protocol)
    const client = yield* RpcClient.make(ProgramRpcs).pipe(Effect.provideContext(protocol))
    const authorized = authorizer(options)

    return {
      recordActivity: (input: Parameters<typeof client.RecordActivity>[0]) => authorized(client.RecordActivity(input)),
      deferredDone: (input: Parameters<typeof client.DeferredDone>[0]) => authorized(client.DeferredDone(input)),
      scheduleClock: (input: Parameters<typeof client.ScheduleClock>[0]) => authorized(client.ScheduleClock(input)),
      suspend: (input: Parameters<typeof client.Suspend>[0]) => authorized(client.Suspend(input)),
      finishProgram: (input: Parameters<typeof client.FinishProgram>[0]) => authorized(client.FinishProgram(input)),
      putQuestion: (input: Parameters<typeof client.PutQuestion>[0]) => authorized(client.PutQuestion(input)),
      putDecisionQuestion: (input: Parameters<typeof client.PutDecisionQuestion>[0]) =>
        authorized(client.PutDecisionQuestion(input)),
      programSecrets: (input: Parameters<typeof client.ProgramSecrets>[0]) => authorized(client.ProgramSecrets(input)),
      startAgentStep: (input: Parameters<typeof client.StartAgentStep>[0]) => authorized(client.StartAgentStep(input)),
      startCapture: (input: Parameters<typeof client.StartCapture>[0]) => authorized(client.StartCapture(input)),
      startVerification: (input: Parameters<typeof client.StartVerification>[0]) =>
        authorized(client.StartVerification(input)),
      awaitEvent: (input: Parameters<typeof client.AwaitEvent>[0]) => authorized(client.AwaitEvent(input)),
      claimResource: (input: Parameters<typeof client.ClaimResource>[0]) => authorized(client.ClaimResource(input)),
      admitChild: (input: Parameters<typeof client.AdmitChild>[0]) => authorized(client.AdmitChild(input)),
      admitChildById: (input: Parameters<typeof client.AdmitChildById>[0]) => authorized(client.AdmitChildById(input)),
      callableLoops: (input: Parameters<typeof client.CallableLoops>[0]) => authorized(client.CallableLoops(input)),
      stopLaunches: (input: Parameters<typeof client.StopLaunches>[0]) => authorized(client.StopLaunches(input)),
      storeArtifact: (input: Parameters<typeof client.StoreArtifact>[0]) => authorized(client.StoreArtifact(input)),
      createRunFile: (input: Parameters<typeof client.CreateRunFile>[0]) => authorized(client.CreateRunFile(input)),
      runFileParts: (input: Parameters<typeof client.RunFileParts>[0]) => authorized(client.RunFileParts(input)),
      completeRunFile: (input: Parameters<typeof client.CompleteRunFile>[0]) =>
        authorized(client.CompleteRunFile(input)),
      recordNote: (input: Parameters<typeof client.RecordNote>[0]) => authorized(client.RecordNote(input)),
      performHostEffect: (input: Parameters<typeof client.PerformHostEffect>[0]) =>
        authorized(client.PerformHostEffect(input)),
      createPlanTasks: (input: Parameters<typeof client.CreatePlanTasks>[0]) =>
        authorized(client.CreatePlanTasks(input)),
      alertTask: (input: Parameters<typeof client.AlertTask>[0]) => authorized(client.AlertTask(input)),
      readTranscripts: (input: Parameters<typeof client.ReadTranscripts>[0]) =>
        authorized(client.ReadTranscripts(input)),
      pipelineStatus: (input: Parameters<typeof client.PipelineStatus>[0]) => authorized(client.PipelineStatus(input)),
      reportPipeline: (input: Parameters<typeof client.ReportPipeline>[0]) => authorized(client.ReportPipeline(input)),
      reviewThreads: (input: Parameters<typeof client.ReviewThreads>[0]) => authorized(client.ReviewThreads(input)),
      openChangeRequests: (input: Parameters<typeof client.OpenChangeRequests>[0]) =>
        authorized(client.OpenChangeRequests(input)),
      ownChangeRequests: (input: Parameters<typeof client.OwnChangeRequests>[0]) =>
        authorized(client.OwnChangeRequests(input)),
      propose: (input: Parameters<typeof client.Propose>[0]) => authorized(client.Propose(input)),
      readProject: (input: Parameters<typeof client.ReadProject>[0]) => authorized(client.ReadProject(input)),
      draftUpdate: (input: Parameters<typeof client.DraftUpdate>[0]) => authorized(client.DraftUpdate(input)),
      integrationBranch: (input: Parameters<typeof client.IntegrationBranch>[0]) =>
        authorized(client.IntegrationBranch(input)),
      deliveryBase: (input: Parameters<typeof client.DeliveryBase>[0]) => authorized(client.DeliveryBase(input)),
      branch: (input: Parameters<typeof client.Branch>[0]) => authorized(client.Branch(input)),
      branchChangeRequest: (input: Parameters<typeof client.BranchChangeRequest>[0]) =>
        authorized(client.BranchChangeRequest(input)),
      mergeChangeRequest: (input: Parameters<typeof client.MergeChangeRequest>[0]) =>
        authorized(client.MergeChangeRequest(input)),
      closeChangeRequest: (input: Parameters<typeof client.CloseChangeRequest>[0]) =>
        authorized(client.CloseChangeRequest(input)),
      approveChangeRequest: (input: Parameters<typeof client.ApproveChangeRequest>[0]) =>
        authorized(client.ApproveChangeRequest(input)),
      rerunPipeline: (input: Parameters<typeof client.RerunPipeline>[0]) => authorized(client.RerunPipeline(input)),
      publishRelease: (input: Parameters<typeof client.PublishRelease>[0]) => authorized(client.PublishRelease(input)),
      recordDeploy: (input: Parameters<typeof client.RecordDeploy>[0]) => authorized(client.RecordDeploy(input)),
      deployTarget: (input: Parameters<typeof client.DeployTarget>[0]) => authorized(client.DeployTarget(input)),
      runHostStep: (input: Parameters<typeof client.RunHostStep>[0]) => authorized(client.RunHostStep(input))
    }
  })

export type ProgramRpcClient = Effect.Success<ReturnType<typeof makeProgramRpcClient>>
