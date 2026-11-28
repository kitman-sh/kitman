# Use events as the Loop entry point

- Status: Accepted; amended by [ADR-0049](0049-orchestrate-work-and-let-trackers-own-issues.md) (its vocabulary loses Inbox and Source) and [ADR-0055](0055-replace-the-board-with-a-personal-inbox.md) (Inbox returns, as a person's Notifications)
- Date: 2026-08-22
- Amends: ADR-0033, ADR-0034, ADR-0038

## Context

Making every Run start from a Task prevents Kitman Loops from behaving like general workflows and creates special launch APIs for merge requests, repositories, questions, and other inputs. The existing event intake, dispatcher, durable wait, and Runner fencing already provide the smaller general foundation.

## Decision

- A Loop is a reusable workflow that listens for typed Events. Every accepted unique Event starts one Run for each matching active Loop; duplicate delivery of the same Event does not.
- Manual starts, schedules, Kitman changes, Connection input, custom code, messages, and child results enter through the same Event path.
- A Connection converts external input, such as a Kafka message or webhook, into an authenticated, schema-validated Event. Connections own credentials, delivery positions, retries, and duplicate detection; Loops contain no provider-specific intake code.
- An existing Run may wait for another Event without holding a Runner.
- A Run has a Task only when its starting Event refers to that Task. The relationship is fixed at start. Runs without a Task may read Tasks and propose changes, but direct Task changes require a Task.
- Kitman stores an Event before acknowledging external delivery. Run failure does not reject the stored Event; declared Step retries apply, exhausted failure requires attention, and replay is explicit.
- Manual Runs belong to the person who starts them. Event- and schedule-started Runs belong to the Loop owner.
- Product language uses Inbox, Source, Loop, Run, Event, Step, Connection, Task, StepAttempt (a Step attempt), Question, and TaskLoopSetting (a Task's Loop setting). An Inbox presents items needing attention; a Source identifies an item's origin. AI, code, approval, and waiting are ways a Step can work, not separate Step types. Advanced execution views may expose a Step attempt.
- Following ADR-0037, UI, documentation, API, SDK, MCP, and CLI adopt the language directly without compatibility aliases. Internal implementation names may remain only when they are not exposed as product concepts.

## Vocabulary status

The retained product vocabulary is Inbox, Source, Loop, Run, Event, Step, Connection, Task, StepAttempt, Question, and TaskLoopSetting. `LoopRun`, `LoopStepAttempt`, `LoopQuestion`, `TaskLoopBinding`, `TriggerOccurrence`, `OperationalRun`, Loop Action, Participant, and `LoopChange` are retired product-resource names. `Workflow`, Harness, and Sandbox remain implementation or advanced-configuration terms, not normal product vocabulary.

ADR-0038 is superseded because it makes a Task-rooted `LoopRun` the only execution root. ADR-0033 and ADR-0034 remain historical decisions but are amended where they require TaskLoopBinding, Task-rooted Runs, or Task-rooted Questions; this ADR supplies their current terminology and execution model.

## Consequences

Task-specific start operations become the general Event entry point. Engineering and Code Quality Loops keep their behavior by receiving Events that refer to their Tasks or code-host resources, while custom Connections can start the same workflow machinery from any authorized typed event.
