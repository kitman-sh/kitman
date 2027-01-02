import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  alertTask,
  approveChangeRequest,
  artifact,
  branch,
  callableLoops,
  childRuns,
  changeRequest,
  closeChangeRequest,
  comparisonTasks,
  deleteBranch,
  discardBranch,
  comment,
  createTasks,
  defineLoop,
  deliveryBase,
  deployTarget,
  draftUpdate,
  recordMeasure,
  file,
  pageSections,
  integrationBranch,
  claimOffers,
  blockersInBase,
  similar,
  findingFates,
  suggestRelations,
  liveBranches,
  branchPipeline,
  mergeQueue,
  enqueueChangeRequest,
  dequeueChangeRequest,
  mergeChangeRequest,
  mergedChangeRequest,
  nextEvents,
  listMissions,
  getMission,
  missionStanding,
  missionWork,
  moveTargetDate,
  claimMissionPm,
  retryRun,
  pmRunOf,
  decisionWriteBackGrounds,
  applyDecisionWriteBacks,
  pmAnswer,
  handOn,
  passTurn,
  pmQuestionGrounds,
  missionCatchUp,
  failureStanding,
  proposalComments,
  proposeMission,
  replyToProposal,
  reviseMissionProposal,
  proposalGrounds,
  pmConversationGrounds,
  recordProposalRound,
  withdrawMissionProposal,
  withdraw,
  withdrawQuestion,
  startGate,
  activateMission,
  parkTask,
  diagnosisGrounds,
  narrowTask,
  fileKitmanBug,
  sendKitmanBug,
  confirmKitmanBug,
  blockOnFeedback,
  unparkTasks,
  landingGrounds,
  stopIdleRun,
  proposeLesson,
  releaseBacklog,
  openQuestion,
  releaseMissionPm,
  runFileRoom,
  recoverRun,
  runArtifact,
  runResult,
  startRun,
  note,
  openChangeRequests,
  pauseChild,
  resumeChild,
  startChild,
  stopChild,
  ownChangeRequests,
  pipelineStatus,
  projectActivity,
  propose,
  recordDeploy,
  recordRevert,
  recordRelease,
  prepareCommandRelease,
  verifyCommandRelease,
  release,
  reportPipeline,
  rerunPipeline,
  reviewThreads,
  proposal,
  taskCriteria,
  taskSplit,
  pmStanding,
  runTelemetry,
  transcripts,
  writeBack
} from './index'

const missionDiff = {
  name: 'Faster builds',
  promise: 'Builds finish within ten minutes.',
  scope: { in: ['Build caching'], out: [] },
  rationale: 'Moves Build finish rate.',
  measureIds: ['measure'],
  rank: 1,
  teamId: 'team'
}

/** Takes every host Step once, and outputs what each returned. */
export const hostStepsLoop = defineLoop({
  id: 'host-steps',
  title: 'Host Steps',
  input: Schema.Struct({}),
  output: Schema.Record(Schema.String, Schema.Unknown),
  agents: {},
  checkout: 'none',
  capabilities: [
    'change_request',
    'create_branch',
    'write_back',
    'post_comment',
    'create_tasks',
    'claim',
    'merge_change_request',
    'approve_change_request',
    'verify',
    'publish_release',
    'read_transcripts',
    'propose',
    'read_mission',
    'read_change_request',
    'draft_update',
    'record_measure',
    'call',
    'ask'
  ],
  run: () =>
    Effect.gen(function* () {
      const shown = yield* file('screenshot', { path: 'out/screenshot.png' })
      const kept = yield* artifact('findings', { kind: 'review', title: 'Findings', text: 'None.', files: [shown] })
      const opened = yield* changeRequest('open', { title: 'Change', body: 'Body' })

      yield* writeBack('started', { milestone: 'started' })
      yield* note('summary', { text: 'Done.', artifactId: kept.artifactId })
      yield* comment('comment', { changeRequestId: opened.id, body: 'Looks good.' })

      const ticket = { key: 'api', title: 'API', body: 'Build it', acceptanceCriteria: ['works'], blockedBy: [] }

      return {
        page: yield* pageSections('page', { file: shown }),
        tasks: yield* createTasks('tasks', { tickets: [ticket] }),
        alert: yield* alertTask('alert', { fingerprint: 'fp', title: 'Alert', windowHours: 1 }),
        integration: yield* integrationBranch('integration', {}),
        cut: yield* branch('cut', { branch: 'release/1.0', from: 'main' }),
        delivered: yield* changeRequest('deliver', {
          title: 'Release 1.0',
          body: 'Delivers 1.0.',
          source: 'release/1.0',
          target: 'main'
        }),
        base: yield* deliveryBase('base'),
        merged: yield* mergeChangeRequest('merge', { changeRequestId: opened.id }),
        approved: yield* approveChangeRequest('approve', { changeRequestId: opened.id, head: 'head', summary: 'Fine' }),
        closed: yield* closeChangeRequest('close', { number: '2', head: 'head', note: 'Superseded' }),
        discarded: yield* discardBranch('discarded', { reason: 'It changes a check' }),
        deleted: yield* deleteBranch('deleted', { branch: 'compare/cmp-1/task-1/vm', repoBindingId: 'repo' }),
        branchChecks: yield* branchPipeline('branchChecks', { branch: 'main' }),
        queue: yield* mergeQueue('queue', { changeRequestId: opened.id }),
        enqueued: yield* enqueueChangeRequest('enqueued', { changeRequestId: opened.id, head: 'head' }),
        dequeued: yield* dequeueChangeRequest('dequeued', { changeRequestId: opened.id }),
        rerun: yield* rerunPipeline('rerun', { changeRequestId: opened.id }),
        reported: yield* reportPipeline('report', { changeRequestId: opened.id, verification: 'verify' }),
        released: yield* release('release', { tag: '1.0.0', title: '1.0.0', notes: 'First' }),
        adopted: yield* recordRelease('adopted', {
          tag: '0.9.0',
          revision: 'hand-tagged',
          title: '0.9.0',
          notes: 'By hand'
        }),
        preparedRelease: yield* prepareCommandRelease('prepared-release', {
          tag: '1.0.0',
          revision: '1111111111111111111111111111111111111111'
        }),
        verifiedRelease: yield* verifyCommandRelease('verified-release', {
          tag: '1.0.0',
          revision: '1111111111111111111111111111111111111111',
          branch: 'main',
          preRunBranchHead: null,
          preRunTags: {},
          commandStatus: 'succeeded',
          commandStep: 'publish',
          title: '1.0.0',
          notes: 'First'
        }),
        transcripts: yield* transcripts('transcripts', { days: 7 }),
        telemetry: yield* runTelemetry('telemetry', { runIds: ['run-1'] }),
        comparisonTasks: yield* comparisonTasks('comparisonTasks', { count: 10 }),
        proposed: yield* propose('propose', {
          kind: 'memory',
          teamId: 'team',
          content: 'Remember',
          citations: [{ runId: 'run', stepAttemptId: 'attempt', sequence: 1 }]
        }),
        project: yield* projectActivity('project', { missionId: 'project' }),
        pipeline: yield* pipelineStatus('pipeline', { changeRequestId: opened.id }),
        threads: yield* reviewThreads('threads', { changeRequestId: opened.id }),
        open: yield* openChangeRequests('open-change-requests', { authors: ['bot'] }),
        own: yield* ownChangeRequests('own'),
        draft: yield* draftUpdate('draft', {
          missionId: 'mission',
          health: 'on_track',
          note: 'Going well',
          writtenFrom: { runs: 1, taskChanges: 0 }
        }),
        loops: yield* callableLoops('loops', { taskId: 'task' }),
        deployed: yield* recordDeploy('deployed', { target: 'production', tag: '1.0.0', status: 'deployed' }),
        production: yield* deployTarget('production', { target: 'production' }),
        original: yield* mergedChangeRequest('original', { changeRequestId: 'merged' }),
        live: yield* liveBranches('live', { changeRequestId: 'merged' }),
        line: yield* claimOffers('line', { resource: 'merge:repo:main' }),
        reverted: yield* recordRevert('reverted', { changeRequestId: 'merged', revertedBy: opened.id }),
        criteria: yield* taskCriteria('criteria'),
        room: yield* runFileRoom('room'),
        split: yield* taskSplit('split'),
        pmStood: yield* pmStanding('pm-standing'),
        blockers: yield* blockersInBase('blockers', {}),
        similar: yield* similar('similar', { scope: 'workspace', to: { kind: 'task', id: 'task' }, kinds: ['task'] }),
        findingFates: yield* findingFates('finding-fates', { refs: [] }),
        suggestRelations: yield* suggestRelations('suggest-relations', { taskId: 'task', suggestions: [] }),
        missionProposal: yield* proposal('proposal', 'proposal-1', 1),
        events: yield* nextEvents('events', { types: ['task.state_changed'], after: 0 }),
        missions: yield* listMissions('missions', { visionId: 'vision' }),
        mission: yield* getMission('mission', 'mission'),
        missionStood: yield* missionStanding('mission-standing', 'mission'),
        work: yield* missionWork('mission-work', 'mission'),
        dateMoved: yield* moveTargetDate('date-moved', { missionId: 'mission', questionId: 'question' }),
        claimed: yield* claimMissionPm('claimed', 'mission', 'child'),
        unclaimed: yield* releaseMissionPm('unclaimed', 'mission', 'child'),
        recovered: yield* recoverRun('recovered', { missionId: 'mission', runId: 'idle', reason: 'Nothing moved it' }),
        retried: yield* retryRun('retried', 'build-run', 'Retried once'),
        pmRun: yield* pmRunOf('pm-run', 'build-run', 'mission'),
        pmAnswered: yield* pmAnswer('pm-answered', 'question', 'Yes', 'Checks passed', 'routine', {
          mission: { missionId: 'mission', part: 'promise' }
        }),
        handedOn: yield* handOn('handed-on', 'question', {
          kind: 'irreversible',
          recommendation: 'No',
          reason: 'It deletes data'
        }),
        passed: yield* passTurn('passed', 'question', 'Not mine to decide yet'),
        questionGrounds: yield* pmQuestionGrounds('question-grounds', 'question'),
        writeBackGrounds: yield* decisionWriteBackGrounds('write-back-grounds', 'decision'),
        writeBacksApplied: yield* applyDecisionWriteBacks('write-backs-applied', {
          decisionId: 'decision',
          items: [{ kind: 'taste_memory_proposed', content: 'Prefer flat borders.' }]
        }),
        caughtUp: yield* missionCatchUp('caught-up', 'mission'),
        standing: yield* failureStanding('standing', {
          runId: 'build-run',
          attempt: 1,
          failedAt: '2026-01-01T00:00:00.000Z',
          missionId: 'mission'
        }),
        grounds: yield* proposalGrounds('shape-vision', 'vision'),
        conversation: yield* pmConversationGrounds('converse-grounds', { visionId: 'vision' }),
        missionProposed: yield* proposeMission('propose-mission', 'vision', missionDiff),
        revisedProposal: yield* reviseMissionProposal('revise-proposal', 'vision', 'proposal-1', missionDiff),
        withdrawn: yield* withdrawMissionProposal('withdraw-proposal', 'vision', 'proposal-1', 'No longer ranked'),
        proposalCommentsRead: yield* proposalComments('proposal-comments', 'proposal-1'),
        proposalReplied: yield* replyToProposal('reply-proposal', 'proposal-1', 'Here is why.'),
        roundRecorded: yield* recordProposalRound('record-shape', 'vision', '2026-01-01T00:00:00.000Z'),
        gate: yield* startGate('gate', 'mission'),
        activated: yield* activateMission('activate', 'mission'),
        parked: yield* parkTask('parked', 'task', 'mission'),
        diagnosis: yield* diagnosisGrounds('diagnosis', 'task', 'mission'),
        narrowed: yield* narrowTask('narrowed', { taskId: 'task', missionId: 'mission', keep: [] }),
        idleStopped: yield* stopIdleRun('idle-stopped', {
          missionId: 'mission',
          runId: 'idle',
          reason: 'Nothing moves it'
        }),
        landing: yield* landingGrounds('landing', {
          missionId: 'mission',
          taskId: 'task',
          changeRequestId: 'change-request',
          blocker: 'blocker'
        }),
        lesson: yield* proposeLesson('lesson', {
          missionId: 'mission',
          about: 'mission',
          text: 'Build one export at a time.'
        }),
        bugFiled: yield* fileKitmanBug('bug-filed', {
          missionId: 'mission',
          taskId: 'task',
          runIds: ['build-run'],
          suspectedCause: 'It lost the Output'
        }),
        bugSent: yield* sendKitmanBug('bug-sent', {
          missionId: 'mission',
          blockerTaskId: 'blocker',
          runIds: ['build-run']
        }),
        bugConfirmed: yield* confirmKitmanBug('bug-confirmed', {
          missionId: 'mission',
          blockerTaskId: 'blocker',
          runIds: ['build-run'],
          recommendation: 'Send',
          reason: 'A Task waits on its fix'
        }),
        blocked: yield* blockOnFeedback('blocked', {
          missionId: 'mission',
          blockerTaskId: 'blocker',
          feedbackId: 'feedback'
        }),
        unparked: yield* unparkTasks('unparked', { missionId: 'mission', blockerTaskId: 'blocker' }),
        backlogReleased: yield* releaseBacklog('backlog-released', 'mission'),
        asked: yield* openQuestion('asked', {
          prompt: 'Ship it?',
          options: ['Yes', 'No'],
          recommended: 'Yes',
          recommendationReason: 'It is ready'
        }),
        questionWithdrawn: yield* withdrawQuestion('question-withdrawn', 'test-question/asked'),
        askedToWithdraw: yield* openQuestion('asked-to-withdraw', {
          prompt: 'Still needed?',
          options: ['Yes', 'No'],
          recommended: 'Yes',
          recommendationReason: 'Just checking'
        }),
        askWithdrawn: yield* withdraw('asked-to-withdraw'),
        measured: yield* recordMeasure('measured', { visionId: 'vision', measureId: 'measure', value: 42 }),
        child: yield* Effect.gen(function* () {
          const child = yield* startChild('child', { id: 'build' }, {})

          return {
            held: yield* pauseChild('held', child.runId, 'Hold'),
            released: yield* resumeChild('released', child.runId, 'Go on'),
            listed: yield* childRuns('children'),
            stopped: yield* stopChild('stopped', child.runId, 'Done')
          }
        }),
        started: yield* Effect.gen(function* () {
          const started = yield* startRun('start-run', { id: 'plan' }, {})

          return {
            started,
            result: yield* runResult('run-result', started.runId),
            artifact: yield* runArtifact('run-artifact', { runId: started.runId, kind: 'plan' })
          }
        })
      }
    })
})
