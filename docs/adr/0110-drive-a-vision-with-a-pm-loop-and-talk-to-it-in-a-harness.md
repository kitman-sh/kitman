# Drive a Vision with a PM Loop, and talk to the PM in a Harness

- Status: Proposed
- Date: 2026-12-06
- Amended by: [ADR-0121](0121-route-decisions-through-the-pms-cite-precedent-and-log-every-decision.md) (a Vision's PM takes a turn after its Missions' PMs, and PMs write a person's decisions back)
- Amended by: [ADR-0144](0144-release-a-missions-backlog-as-runner-slots-allow.md) (a PM releases a Mission's Tasks as Runner slots allow, not all at once)

## Context

Kitman's own releases were driven by a project manager running as a long Claude Code session on one machine: a goal file for its charter, crons every 10 to 15 minutes, and lessons kept in that harness's memory. It shipped whole Projects unattended, but it died with the machine, lost context to compaction, spent a model turn on every tick whether or not anything changed, and nobody else could see it. Its value was in two different modes: conversation (grilling scope, redirecting) and unattended driving (answering Questions, retrying, releasing).

## Decision

- **A PM is an Agent, and drives as the PM Loop**: one Run per Vision, or per Mission driven on its own, in the software-engineering Kit, with no privilege a user's Loop lacks. It waits on Events, not a clock, and drives each Mission as a Child Run.
- **Mechanics are code; judgement is an agent Step.** Retrying a failed Build, restarting an idle Run and checking a deploy run as program code. An agent Step runs only to answer a Question, diagnose, steer, shape or draft an Update.
- **Conversation is an attended Step on a native Harness**, started from a Vision or Mission page or the CLI. A steer box or comment thread is not enough for grilling scope.
- **The PM holds no state.** Its charter and lessons are Memory about the Vision or Mission, its proposals are Proposals, and its history is its Run's journal. A conversation that ends or crashes keeps every Proposal, Memory and steer it saved and every journal entry; it loses only an in-flight turn's unsaved work, and the next conversation starts from what was saved.
- **It proposes Missions and a person accepts them**; it acts with its Delivery Owner's authority, and asks only for what a person must decide.
- **It queues all of a Mission's Tasks at once**, with no in-flight or queue-depth setting. It states the order it wants with blocks relations and priority, which are inputs to the queue, not a claim order: an open blocker holds a Task's pickup, but Runners claim shipping and in-progress work before new work (ADR-0089, ADR-0106), so work of another rank can be claimed before a newly queued urgent Task; within a rank the more urgent Task goes first (ADR-0113).
- **It is the Orchestrator Agent for its Missions' Runs**, not a second answering agent.

## Considered options

- **A long-lived chat agent per Vision.** Rejected: the failure modes above are the ones we lived with.
- **Only a Loop, with steering messages for conversation.** Rejected: shaping needs a full agent session with tools and skills.
- **A Kitman-internal service.** Rejected by ADR-0050: Kitman's own Loops get nothing a user's does not.
