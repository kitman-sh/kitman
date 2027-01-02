import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import {
  LoopCapabilityKinds,
  LoopDataSchemaRef,
  Question,
  QuestionAnswerCreate,
  QuestionList,
  QuestionStatuses,
  Run,
  RunAnswer,
  RunStatuses,
  StepAttempt,
  StepAttemptStatuses,
  LoopSafeRef,
  RunSteerInput,
  LoopStep,
  type LoopStepPackageMetadata,
  LoopStepImplementationKinds,
  LoopStepOutput,
  StepOutputSubmissionResult,
  questionOptionsProblem,
  questionTextProblem,
  recommendedDefault,
  safeFailureSummary,
  storableNeedsDecision,
  validateAgentOutput
} from './index'
import { decisionNeeded } from './needs-decision'

function requiredValue<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Missing test fixture value: ${label}`)

  return value
}

function requiredContext() {
  return [
    {
      kind: 'memory' as const,
      idRef: 'task.teamMemoryId',
      reason: 'Task readiness requires accepted team memory.',
      required: true
    }
  ]
}

function schemaRef(name: string) {
  return { kind: 'typebox_ref' as const, name, version: '1' }
}

function gitBackedSource() {
  return {
    mode: 'git_backed' as const,
    repoBindingId: 'repo-binding-1',
    gitRef: 'refs/heads/main',
    commitSha: 'a'.repeat(40),
    definitionPath: 'kitman/loops/task-readiness.ts',
    packagePath: 'kitman/loops',
    metadata: { owner: 'agent-platform' }
  }
}

function directSource() {
  return {
    mode: 'direct' as const,
    registeredFrom: 'mcp' as const,
    bundleRef: 'task-readiness-loop',
    bundleSha256: 'b'.repeat(64),
    metadata: { owner: 'agent-platform' }
  }
}

type TestLoopSource = ReturnType<typeof gitBackedSource> | ReturnType<typeof directSource>

function packageMetadata(source: TestLoopSource = gitBackedSource()): LoopStepPackageMetadata {
  return {
    packageName: '@kitman-sh/software-engineering/task-readiness',
    version: '1.0.0',
    entrypoint: 'checkReadiness',
    source,
    runtime: 'bun',
    integritySha256: 'c'.repeat(64),
    metadata: { packageOwner: 'agent-platform' }
  }
}

function loopStep(): LoopStep {
  return {
    key: 'check-task-readiness',
    title: 'Check Task readiness',
    required: true,
    dependsOn: [],
    requiredContext: requiredContext(),
    guards: [
      { key: 'task-ready-status', source: 'task', path: ['status'], operator: 'in', values: ['ready', 'queued'] }
    ],
    implementation: {
      kind: 'runner_sandbox' as const,
      runnerSelector: { labels: ['linux'] },
      entrypoint: 'checkReadiness',
      package: packageMetadata()
    },
    inputSchemaRef: schemaRef('task-readiness-input'),
    outputSchemaRef: schemaRef('task-readiness-output'),
    inputBindings: [{ key: 'taskId', source: 'trigger_event' as const, path: ['taskId'], required: true }],
    outputRefs: [
      { key: 'eligibility', schemaRef: schemaRef('task-readiness-output'), path: ['eligible'], required: true }
    ],
    allowedCapabilities: [{ capability: 'read_task' }, { capability: 'execute_runner_sandbox' }],
    retryPolicy: { maxAttempts: 2, backoff: 'fixed', delaySeconds: 30 },
    timeoutPolicy: { timeoutSeconds: 1800 },
    metadata: { owner: 'agent-platform' }
  }
}

describe('Loop primitive contracts', () => {
  test('correlates a blocking question to one durable wait without duplicating wait state', () => {
    const question = {
      id: 'question-1',
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      runId: 'run-1',
      stepKey: 'review',
      waitId: 'wait-1',
      prompt: 'Choose the delivery target.',
      acceptsDrafts: false,
      askerWriting: false,
      responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: true },
      status: 'open' as const,
      createdAt: '2026-08-02T00:00:00.000Z',
      updatedAt: '2026-08-02T00:00:00.000Z'
    }

    expect(QuestionStatuses).toEqual([
      'open',
      'answered',
      'resume_requested',
      'resumed',
      'resume_failed',
      'expired',
      'no_longer_needed'
    ])
    expect(guard(Question)(question)).toBe(true)
    const { taskId: _taskId, ...taskFreeQuestion } = question
    expect(guard(Question)(taskFreeQuestion)).toBe(true)
    expect(
      guard(QuestionList)({ items: [{ ...question, heldTasks: [{ id: 'task-1', key: 'KIT-1' }], heldCount: 1 }] })
    ).toBe(true)
    expect(guard(QuestionList)({ items: [question] })).toBe(false)
    expect(guard(Question)({ ...question, waitStatus: 'resumable' })).toBe(false)
    // A Run nobody requested, such as a scheduled one, leaves its Questions to Workspace admins.
    const adminsOnly = { ...question, responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true } }
    expect(guard(Question)(adminsOnly)).toBe(true)
    expect(guard(StepOutputSubmissionResult)({ status: 'parked', message: 'Refused.', question: adminsOnly })).toBe(
      true
    )
    expect(
      guard(Question)({ ...question, responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: false } })
    ).toBe(false)

    for (const prompt of ['Which one?\n\nA or B', 'See https://example.com/a', 'Keep the source code as it is?'])
      expect(guard(Question)({ ...question, prompt, options: [prompt] })).toBe(true)
    expect(guard(QuestionAnswerCreate)({ value: 'Use staging.', idempotencyKey: 'answer-1' })).toBe(true)
    expect(guard(QuestionAnswerCreate)({ value: 'Use staging.' })).toBe(false)
  })

  test('lets a steer read like anything but a credential', () => {
    const steer = (text: string) => guard(RunSteerInput)({ text, idempotencyKey: 'steer-1' })

    for (const text of ['Line one\n\nLine two', 'See https://example.com/a', 'Keep the source code as it is'])
      expect(steer(text)).toBe(true)

    for (const text of ['Use Bearer abc.def', 'Then\nglpat-abcdef', 'Fetch https://ada:hunter2@example.com/a'])
      expect(steer(text)).toBe(false)
  })

  test('defines LoopStep typed inputs, required context slices, retry/timeout policy, and allowed capabilities', () => {
    const validator = guard(LoopStep)

    expect(LoopStepImplementationKinds).toEqual([
      'built_in_action',
      'agent',
      'wait_for_event',
      'human_approval',
      'runner_sandbox',
      'package_ref',
      'repeat_until',
      'call_loop'
    ])
    expect(LoopCapabilityKinds).toContain('execute_runner_sandbox')
    expect(guard(LoopDataSchemaRef)(schemaRef('task-readiness-input'))).toBe(true)
    expect(guard(LoopDataSchemaRef)({ kind: 'typebox_ref', name: 'ghp_secretToken123' })).toBe(false)
    expect(guard(LoopDataSchemaRef)({ kind: 'typebox_ref', name: 'https://assets.example.com/signed' })).toBe(false)
    expect(validator(loopStep())).toBe(true)
    expect(
      validator({
        ...loopStep(),
        implementation: {
          kind: 'call_loop',
          loop: { loopId: '0196a263-4f27-7b0f-b0a5-6c5f25f3a1c2', alias: 'stable' },
          mode: 'awaited'
        }
      })
    ).toBe(true)
    expect(
      validator({
        ...loopStep(),
        implementation: {
          kind: 'call_loop',
          loop: { loopId: '0196a263-4f27-7b0f-b0a5-6c5f25f3a1c2', alias: 'stable' },
          mode: 'detached'
        }
      })
    ).toBe(false)
    expect(validator({ ...loopStep(), inputSchemaRef: undefined })).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputSchemaRef: { kind: 'typebox_ref', name: 'diff --git a/private b/private' }
      })
    ).toBe(false)
    expect(validator({ ...loopStep(), inputSchema: schemaRef('legacy-input') })).toBe(false)
    expect(
      validator({
        ...loopStep(),
        guards: [
          {
            key: 'task-ready-status',
            source: 'task',
            path: ['status'],
            operator: 'equals',
            value: 'https://assets.example.com/signed'
          }
        ]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'previousResult', source: 'step_output', stepKey: 'load-task', outputKey: 'task' }]
      })
    ).toBe(true)
    expect(validator({ ...loopStep(), inputBindings: [{ key: 'previousResult', source: 'step_output' }] })).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'literalPriority', source: 'literal', value: 'urgent' }]
      })
    ).toBe(true)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'literalConfig', source: 'literal', value: { priority: 'urgent', attempts: [1, 2] } }]
      })
    ).toBe(true)
    expect(validator({ ...loopStep(), inputBindings: [{ key: 'literalPriority', source: 'literal' }] })).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'literalArtifact', source: 'literal', value: 'https://assets.example.com/signed' }]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [
          { key: 'literalArtifact', source: 'literal', value: { artifactRef: 'https://assets.example.com/signed' } }
        ]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'databaseUrl', source: 'literal', value: 'postgres://user:pass@db/prod' }]
      })
    ).toBe(false)
    expect(
      validator({ ...loopStep(), inputBindings: [{ key: 'rawCode', source: 'literal', value: 'await run()' }] })
    ).toBe(false)
    expect(
      validator({ ...loopStep(), inputBindings: [{ key: 'raw_code', source: 'literal', value: 'await run()' }] })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'ghp_secrettoken123', source: 'literal', value: 'hidden' }]
      })
    ).toBe(false)
    expect(
      validator({ ...loopStep(), inputBindings: [{ key: 'authToken', source: 'literal', value: 'hidden' }] })
    ).toBe(false)
    expect(
      validator({ ...loopStep(), inputBindings: [{ key: 'github_token', source: 'literal', value: 'hidden' }] })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'client_secret_key', source: 'literal', value: 'hidden' }]
      })
    ).toBe(false)
    expect(
      validator({ ...loopStep(), inputBindings: [{ key: 'privateKeyPem', source: 'literal', value: 'hidden' }] })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'taskId', source: 'trigger_event', path: ['taskId'], required: true }]
      })
    ).toBe(true)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'taskId', source: 'trigger_event', path: ['openProposalIds'], required: true }]
      })
    ).toBe(true)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'taskId', source: 'trigger_event', path: ['accessToken'], required: true }]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [{ key: 'taskId', source: 'trigger_event', path: ['ghp_secretToken123'], required: true }]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [
          { key: 'previousResult', source: 'step_output', stepKey: 'load-task', outputKey: 'accessToken' }
        ]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [
          { key: 'previousResult', source: 'step_output', stepKey: 'load-task', outputKey: 'access_token' }
        ]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        inputBindings: [
          { key: 'candidate', source: 'step_output', stepKey: 'load-task', outputKey: 'task', path: ['access_token'] }
        ]
      })
    ).toBe(false)
    expect(validator({ ...loopStep(), inputBindings: [{ key: 'taskId', source: 'trigger_event' }] })).toBe(false)
    expect(
      validator({
        ...loopStep(),
        outputRefs: [{ key: 'rawDiff', schemaRef: schemaRef('task-readiness-output') }]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        outputRefs: [{ key: 'raw_diff', schemaRef: schemaRef('task-readiness-output') }]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        outputRefs: [{ key: 'ghp_secrettoken123', schemaRef: schemaRef('task-readiness-output') }]
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        outputRefs: [{ key: 'authToken', schemaRef: schemaRef('task-readiness-output') }]
      })
    ).toBe(false)
    expect(validator({ ...loopStep(), requiredContext: [{ kind: 'source_code', reason: 'Raw source.' }] })).toBe(false)
    expect(
      validator({
        ...loopStep(),
        implementation: { kind: 'runner_sandbox', runnerSelector: { labels: ['linux'] }, entrypoint: 'review' }
      })
    ).toBe(true)
    expect(
      validator({
        ...loopStep(),
        implementation: { kind: 'package_ref', package: packageMetadata(directSource()) }
      })
    ).toBe(true)
    expect(
      validator({
        ...loopStep(),
        implementation: { kind: 'package_ref', package: packageMetadata(), rawCode: 'await run()' }
      })
    ).toBe(false)
    expect(
      validator({
        ...loopStep(),
        implementation: {
          ...loopStep().implementation,
          runnerSelector: { labels: ['https://assets.example.com/signed'] }
        }
      })
    ).toBe(false)
  })

  test('keeps Run separate from its StepAttempt evidence', () => {
    const validator = guard(Run)

    const run = {
      id: 'run-1',
      workspaceId: 'ws-1',
      teamId: 'team-1',
      taskId: 'task-1',
      sessionId: 'session-1',
      loopId: 'loop-1',
      resourceVersion: 1,
      status: 'running' as const,
      trigger: {
        event: 'task_status_changed',
        eventId: 'trigger-1',
        subject: { kind: 'task' as const, id: 'task-1' },
        occurredAt: '2026-06-08T00:00:00.000Z',
        metadata: {}
      },
      state: {
        stepStates: [
          {
            stepKey: 'check-task-readiness',
            sequence: 0,
            attempts: 1,
            required: true as const,
            status: 'running' as const,
            stepAttemptId: 'step-attempt-1',
            output: {
              stepKey: 'check-task-readiness',
              outputSchemaRef: schemaRef('task-readiness-output'),
              summary: 'Task readiness checked.',
              data: { eligibility: { eligible: true } },
              metadata: { eligible: true },
              refs: []
            },
            updatedAt: '2026-06-08T00:00:00.000Z'
          }
        ],
        resultMetadata: {}
      },
      createdAt: '2026-06-08T00:00:00.000Z',
      updatedAt: '2026-06-08T00:00:00.000Z'
    }

    expect(RunStatuses).toEqual(['pending', 'running', 'blocked', 'completed', 'failed', 'canceled', 'expired'])
    expect(
      guard(LoopSafeRef)({
        kind: 'artifact',
        id: 'artifact-1',
        externalId: 'readiness-result',
        provider: 'kitman',
        title: 'Readiness result'
      })
    ).toBe(true)
    expect(guard(LoopSafeRef)({ kind: 'artifact', id: 'https://assets.example.com/signed' })).toBe(false)
    expect(guard(LoopSafeRef)({ kind: 'artifact', url: 'https://assets.example.com/signed' })).toBe(false)
    expect(guard(LoopSafeRef)({ kind: 'artifact', externalId: 'https://assets.example.com/signed' })).toBe(false)
    const stepOutput = requiredValue(run.state.stepStates[0], 'loop step state').output
    expect(guard(LoopStepOutput)(stepOutput)).toBe(true)
    expect(
      guard(LoopStepOutput)({
        ...stepOutput,
        data: { result: { findings: [{ kind: 'missing_context', reasons: ['No repo binding'] }] } }
      })
    ).toBe(true)
    expect(
      guard(LoopStepOutput)({
        ...stepOutput,
        data: {
          result: { approvalPolicy: { requireDifferentApprover: true }, difficulty: 'medium', tokenization: 'disabled' }
        }
      })
    ).toBe(true)
    expect(guard(LoopStepOutput)({ ...stepOutput, data: undefined })).toBe(false)
    expect(guard(LoopStepOutput)({ ...stepOutput, data: { rawDiff: 'summary' } })).toBe(false)
    expect(guard(LoopStepOutput)({ ...stepOutput, data: { ghp_secrettoken123: 'summary' } })).toBe(false)
    expect(guard(LoopStepOutput)({ ...stepOutput, data: { authToken: 'summary' } })).toBe(false)
    expect(guard(LoopStepOutput)({ ...stepOutput, data: { client_secret_key: 'summary' } })).toBe(false)
    expect(
      guard(LoopStepOutput)({
        ...stepOutput,
        data: { result: 'https://assets.example.com/signed' }
      })
    ).toBe(false)
    expect(
      guard(LoopStepOutput)({
        ...stepOutput,
        data: { result: { artifactRef: 'https://assets.example.com/signed' } }
      })
    ).toBe(false)
    expect(guard(LoopStepOutput)({ ...stepOutput, data: { result: 'redis://:password@host' } })).toBe(false)
    expect(guard(LoopStepOutput)({ ...stepOutput, data: { databaseUrl: 'redacted' } })).toBe(false)
    expect(
      guard(LoopStepOutput)({
        ...stepOutput,
        data: { result: 'diff --git a/private b/private' }
      })
    ).toBe(false)
    expect(
      guard(LoopStepOutput)({
        ...stepOutput,
        data: { result: { findings: [{ accessToken: 'hidden' }] } }
      })
    ).toBe(false)
    expect(
      guard(LoopStepOutput)({
        ...stepOutput,
        data: { result: { findings: ['diff --git a/private b/private'] } }
      })
    ).toBe(false)
    expect(validator(run)).toBe(true)
    const { taskId: _taskId, sessionId: _sessionId, ...taskFreeRun } = run
    expect(validator({ ...taskFreeRun, trigger: { ...taskFreeRun.trigger, subject: undefined } })).toBe(true)
    expect(validator({ ...run, loopVersion: 1 })).toBe(false)
    expect(
      validator({
        ...run,
        state: { ...run.state, stepStates: [{ ...run.state.stepStates[0], required: true, status: 'skipped' }] }
      })
    ).toBe(false)
  })

  test('records one safe, immutable StepAttempt with direct execution evidence', () => {
    const validator = guard(StepAttempt)

    const attempt = {
      id: 'attempt-1',
      workspaceId: 'ws-1',
      teamId: 'team-1',
      taskId: 'task-1',
      sessionId: 'session-1',
      runId: 'run-1',
      stepSnapshotId: 'step-snapshot-1',
      stepKey: 'check-task-readiness',
      sequence: 0,
      required: true,
      attempt: 1,
      status: 'running' as const,
      inputManifest: {
        manifestVersion: 1,
        assembledAt: '2026-08-03T10:00:00.000Z',
        entries: [
          {
            kind: 'memory' as const,
            sourceId: 'memory-1',
            sourceVersion: '4',
            sourceScope: { kind: 'team' as const, id: 'team-1' },
            inclusionReason: 'Accepted team guidance applies to this step.',
            resolvedAt: '2026-08-03T10:00:00.000Z',
            appliedToStepKey: 'check-task-readiness',
            availability: { kind: 'available' as const, inspectRef: { kind: 'memory' as const, id: 'memory-1' } }
          }
        ],
        budget: { maximumTokens: 4000 }
      },
      execution: {
        agent: { id: 'agent-1', version: '3' },
        runner: { id: 'runner-1', capabilitySnapshot: { sandbox: 'isolated' } },
        harness: 'codex-cli',
        model: 'gpt-5',
        metadata: { executionMode: 'background' }
      },
      reviewEvidence: [{ kind: 'artifact', id: 'artifact-1', title: 'Readiness report' }],
      lease: {
        ownerId: 'runner-1',
        runnerReplicaId: 'runner-replica-1',
        leaseId: 'lease-1',
        fencingToken: 'fence-1',
        capacitySlot: 'default',
        expiresAt: '2026-08-03T10:05:00.000Z',
        lastHeartbeatAt: '2026-08-03T10:01:00.000Z'
      },
      claimIdempotencyKey: 'claim-1',
      startedAt: '2026-08-03T10:00:00.000Z',
      createdAt: '2026-08-03T10:00:00.000Z',
      updatedAt: '2026-08-03T10:00:00.000Z'
    }

    expect(StepAttemptStatuses).toEqual(['pending', 'running', 'waiting', 'blocked', 'completed', 'failed', 'canceled'])
    expect(validator(attempt)).toBe(true)
    const { taskId: _taskId, sessionId: _sessionId, ...taskFreeAttempt } = attempt
    expect(validator(taskFreeAttempt)).toBe(true)
    expect(validator({ ...attempt, rawTerminalLog: 'not safe' })).toBe(false)
    expect(
      validator({
        ...attempt,
        inputManifest: {
          ...attempt.inputManifest,
          entries: [{ ...attempt.inputManifest.entries[0], sourceVersion: undefined }]
        }
      })
    ).toBe(false)
  })
})

describe('portable agent step authoring', () => {
  const stepCompiler = guard(LoopStep)

  function stepWithImplementation(implementation: LoopStep['implementation']): LoopStep {
    return { ...loopStep(), implementation, allowedCapabilities: [{ capability: 'execute_agent' }] }
  }

  test('accepts a portable agent step without runtime, harness, or sandbox identifiers', () => {
    const step = stepWithImplementation({
      kind: 'agent',
      agentId: '0196a263-4f27-7b0f-b0a5-6c5f25f3a1c2',
      taskIdRef: 'task.id'
    })

    expect(stepCompiler(step)).toBe(true)
  })

  test('accepts optional harness and sandbox preferences and hard requirements', () => {
    const step = stepWithImplementation({
      kind: 'agent',
      agentId: '0196a263-4f27-7b0f-b0a5-6c5f25f3a1c2',
      taskIdRef: 'task.id',
      harness: { implementation: 'pi', kind: 'preferred' },
      sandbox: { implementation: 'docker', kind: 'required' },
      models: [{ providerRef: 'openai', modelRef: 'gpt-5.6' }]
    })

    expect(stepCompiler(step)).toBe(true)
  })

  test('keeps the legacy concrete runtimeKind form valid', () => {
    const step = stepWithImplementation({
      kind: 'agent',
      agentId: '0196a263-4f27-7b0f-b0a5-6c5f25f3a1c2',
      taskIdRef: 'task.id',
      runtimeKind: 'herdr'
    })

    expect(stepCompiler(step)).toBe(true)
  })

  test('rejects unknown selector kinds', () => {
    const invalid = {
      kind: 'agent',
      agentId: '0196a263-4f27-7b0f-b0a5-6c5f25f3a1c2',
      taskIdRef: 'task.id',
      harness: { implementation: 'pi', kind: 'mandatory' }
    }

    // SAFETY: the implementation is invalid on purpose; the compiled step check must reject it.
    const step = stepWithImplementation(invalid as LoopStep['implementation'])
    expect(stepCompiler(step)).toBe(false)
  })
})

describe('safeFailureSummary', () => {
  const token = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')
  const isSafe = (text: string) => guard(StepAttempt.fields.failureSummary)(text)

  test.each([
    `git push failed with ${token} in the remote URL`,
    `could not fetch https://git.example.test/clone?private_token=${'q'.repeat(20)}`,
    'ssh://deploy@git.example.test/repo.git refused the push',
    'Authorization: Bearer abc.def-ghi'
  ])('reads %s back as LoopSafeText with no credential in it', summary => {
    const safe = safeFailureSummary(summary)

    expect(isSafe(safe)).toBe(true)
    expect(safe).not.toContain(token)
    expect(safe).not.toContain('private_token')
  })

  const keyBody = 'TUlJRXZBSUJBREFOQmdrcWhraUc5dzBCQVFFRkFBU0NCS1l3Z2dTaUFnRUFBb0lCQVFDNQ'
  const pem = (label: string) => [`-----BEGIN ${label}-----`, keyBody, keyBody, `-----END ${label}-----`].join('\n')

  test.each([
    `the deploy key was ${pem('PRIVATE KEY')} and ssh refused it`,
    `the deploy key was ${pem('ENCRYPTED PRIVATE KEY')} and ssh refused it`,
    `the output was cut inside ${pem('RSA PRIVATE KEY').slice(0, 90)}`
  ])('drops the whole body of a private key in %s', summary => {
    const safe = safeFailureSummary(summary)

    expect(isSafe(safe)).toBe(true)
    expect(safe).not.toContain(keyBody.slice(0, 20))
    expect(safe).not.toContain('PRIVATE KEY')
  })

  test('drops a NUL, which Postgres cannot store in text', () => {
    expect(safeFailureSummary('it exited with code 2: bad\u0000input')).toBe('it exited with code 2: badinput')
  })

  test('keeps a summary that holds no credential as it is', () => {
    expect(safeFailureSummary('The check printed terminal output and exited 1')).toBe(
      'The check printed terminal output and exited 1'
    )
  })
})

describe('storableNeedsDecision', () => {
  test.each([
    'Which identity provider?',
    'Send it with Bearer abc.def-ghi?',
    `Use ${['sk', 'a'.repeat(20)].join('-')}?`
  ])('still names a decision once %s is stored as a failure summary', decision => {
    const stored = safeFailureSummary(storableNeedsDecision(decision))

    expect(decisionNeeded(stored)).toBeDefined()
    expect(stored).not.toContain('abc.def-ghi')
    expect(stored).not.toContain('a'.repeat(20))
  })

  test('keeps a decision that holds no credential as it is', () => {
    expect(storableNeedsDecision('Which identity provider?')).toBe('NeedsDecision: Which identity provider?')
  })
})

describe('Question options and answers share the Output credential rule', () => {
  const outputSchema = { type: 'object', properties: { note: { type: 'string' } } }
  const secretToken = ['ghp', 'K1tmanTestOnlyNotARealToken0000000000'].join('_')
  const queryLink = 'https://example.com/callback?code=abc123'

  const cases = [
    ['Swap a bearer reference for both', true],
    ['The API expects Bearer authentication.', true],
    ['Bearer secret://team/<name> references instead of values', true],
    ['Keep https://example.com/docs as the reference.', true],
    ['Use Bearer abc.def', false],
    ['Bearer 3f9a1c7e5b2d4f6a8c0e1b3d5f7a9c2e', false],
    [`Found ${secretToken} in the option.`, false],
    ['Use token=abc123 here.', false],
    [queryLink, false],
    ['https://example.com/callback?token=abc123', false],
    ['https://ada:hunter2@example.com/repo.git', false]
  ] as const

  test.each(cases)('decides %j the same way on Outputs, options and answers (%s)', (text, allowed) => {
    expect(validateAgentOutput(outputSchema, { note: text }).ok).toBe(allowed)
    expect(questionOptionsProblem([text]) === undefined).toBe(allowed)
    expect(questionTextProblem(text) === undefined).toBe(allowed)
    expect(guard(QuestionAnswerCreate)({ value: text, idempotencyKey: 'answer-1' })).toBe(allowed)
    expect(guard(RunAnswer)({ value: text, idempotencyKey: 'answer-1' })).toBe(allowed)
    expect(recommendedDefault(text)).toBe(allowed ? text : undefined)
  })

  test('names which option, description or answer broke the rule without echoing its value', () => {
    const optionRefusal = questionOptionsProblem([
      'Keep them apart',
      { value: 'Swap a bearer reference for both', description: `See ${queryLink}` }
    ])

    expect(optionRefusal).toContain('options[1].description')
    expect(optionRefusal).toContain('credential-url')
    expect(optionRefusal).not.toContain('abc123')

    const plainOptionRefusal = questionOptionsProblem([`Use ${secretToken}`, 'Keep them apart'])

    expect(plainOptionRefusal).toContain('options[0]')
    expect(plainOptionRefusal).toContain('provider-token')
    expect(plainOptionRefusal).not.toContain(secretToken)

    const answerRefusal = questionTextProblem('Use Bearer abc.def')

    expect(answerRefusal).toContain('answer')
    expect(answerRefusal).toContain('bearer-token')
    expect(answerRefusal).not.toContain('abc.def')
  })

  test('never refuses an already-stored answer or default when reading a Question', () => {
    const question = {
      id: 'question-1',
      workspaceId: 'workspace-1',
      runId: 'run-1',
      stepKey: 'next:1',
      waitId: 'wait-1',
      prompt: 'How should the Step authenticate?',
      acceptsDrafts: false,
      askerWriting: false,
      responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
      status: 'answered' as const,
      default: queryLink,
      answer: {
        value: `Use Bearer abc.def and ${queryLink}`,
        answeredAt: '2026-12-01T00:01:00.000Z',
        idempotencyKey: 'a'
      },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    }

    expect(guard(Question)(question)).toBe(true)
  })
})
