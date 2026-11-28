# Split the Runner RPC into replica, journal and capability groups

- Status: Accepted
- Date: 2026-10-25
- Amends: [ADR-0052](0052-use-effect-rpc-for-the-live-channel-and-runner-control.md) (the Runner group is three groups on one endpoint), [ADR-0059](0059-run-each-loop-program-in-its-own-process-from-a-self-contained-bundle.md) (what the versioned protocol covers and how it changes)

## Context

One RPC group, `RunnerRpcs`, carries three audiences. The Runner process claims, renews, completes and releases Work Units, listens to signals, saves checkpoints and fetches bundles. A program process writes its journal: the five writes Effect's `WorkflowEngine.Encoded` needs. The same program process also asks for domain work: Questions, agent Steps, verifications, Event waits, Child Runs, artifacts, notes, forge effects, plan Tasks, integration branches, merges, releases and its Secrets.

A bundle carries the client for the whole group, so it is pinned to every procedure in it. ADR-0059 says Kitman keeps serving the protocol a pinned bundle speaks, but the protocol has no rule for how it may change. The `x-kitman-rpc-protocol` header is sent and never read, so a Run whose bundle speaks a protocol Kitman no longer serves fails on an unknown-tag defect, not a refusal that says why.

Effect RPC matches a request to its procedure by tag alone. The group a procedure belongs to is not on the wire.

## Decision

- The Runner RPC is four groups, served merged on the one `/v1/runners/rpc` endpoint:
  - the **replica group**, for the Runner process: Claim, Heartbeat, Complete, Release, Signals, ReportSteer, AppendTranscript, CreateCheckpointFile, CheckpointFileParts, CompleteCheckpointFile, SaveCheckpoint, ResumeCheckpoint, SettledCheckpoints, ForgetCheckpoints, Bundle, SettledRuns and KnownEvidence. KnownEvidence belongs here because the replica's verification executor calls it under a verification lease. No program calls it.
  - the **journal group**, for a program: RecordActivity, DeferredDone, ScheduleClock, Suspend and FinishProgram. These mirror `WorkflowEngine.Encoded` and hold no domain concepts.
  - the **capability group**, for a program: PutQuestion, StartAgentStep, StartVerification, AwaitEvent, AdmitChild, StoreArtifact, RecordNote, PerformHostEffect, ReadTranscripts, Propose, ReadProject, DraftUpdate, CreatePlanTasks, IntegrationBranch, MergeChangeRequest, PublishRelease and ProgramSecrets.
  - the **Run File group**: CreateRunFile, RunFileParts and CompleteRunFile. Both clients carry it: a program keeps files under its orchestration lease, and the replica's verification executor keeps a check's files under a verification lease.
- The split keeps every tag and schema and adds no prefix, so bundles already built for protocol 1 keep working unchanged and the split does not bump the version.
- A program process builds its client from the journal, capability and Run File groups only. The server already refuses replica procedures to a program credential. Now a bundle cannot name them either.
- The Runner RPC protocol version names what a bundle speaks: the journal, capability and Run File groups. The replica group follows the control plane's release, because the Runner always matches its control plane (ADR-0076). The same number is the client protocol the CLI and the Runner itself send, which rises whenever a replica or API change would make an older one misread the control plane.
- Additive changes keep the version: a new procedure, a new optional payload field or a new success field. A breaking change to a procedure adds a new tag and bumps the version. The old tag stays served, adapted onto the new handler, while any unsettled Run is pinned to a bundle that speaks a version using it. The journal group holds only what the engine needs, so it should never have to break.
- When a connection authenticates, and again before it decodes each call, the server reads `x-kitman-rpc-protocol`. A program's connection may speak any version deploy serves, and any other is refused with a typed `RunnerRpcError` whose code is `protocol_unsupported`. The Runner's own connection must speak the current version, and any other is refused with 426 `client_protocol_outdated`, naming the version to install. The one exception is a protocol the release lists in `HeldWorkProtocolVersions`, after checking that it still reads that protocol's replica-group calls and the bodies of its HTTP runner heartbeat, replica heartbeat and replica stop. A Runner on a listed protocol keeps every call but Claim, so it can finish the work it holds before it updates (KIT-207). Deploy keeps refusing a bundle that speaks an unserved version.
- On the server, the handlers are grouped the same way, and the ProgramRunStore is split into modules along the same lines behind its one service.

## Consequences

- A change to a domain call no longer touches the procedures every pinned Run replays through.
- Wire compatibility is checked by a test against a committed record of protocol 1: every tag a bundle can call, in the journal, capability and Run File groups, with the JSON Schema of its payload, success and error. A renamed or removed tag, or any schema change, fails before release. An additive change updates the record in the same reviewed diff. The replica group is not recorded: a change to it raises the client protocol instead.
- The merged server group and the narrower program client must be kept in step. A procedure added to one program group and not served is caught by the same test.

## Not doing

- Separate endpoints or connections per group.
- Separate version numbers for the journal and capability groups. A bundle speaks both, so one number with additive rules is enough.
- Retiring protocol 1, or failing Runs pinned to a retired version.
