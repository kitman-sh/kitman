# Finish the oldest Run first

- Status: Accepted
- Date: 2026-11-04
- Amends: [ADR-0079](0079-lease-every-work-unit-from-the-work-units-table.md) (the claim order)
- Amended by: [ADR-0089](0089-finish-what-is-started-then-the-most-urgent.md) (work in progress and Task priority come before age), [ADR-0096](0096-keep-a-completed-runs-judgement-out-of-its-outcome-and-live-work.md) (a completed Run's Judgement gives its slot up to live work)

## Context

A Runner's claim tried orchestration, then agent Steps, then verifications, and was oldest-first only inside each kind. Work spread across every open Run, and a verification ran only when no agent Step was queued. On a one-slot Runner with six Builds, verifications queued at 16:17 finished at 17:27 and 17:39, and two queued at 16:54 still waited at 18:14 while an agent Step queued at 17:39 took the slot. All six Builds advanced together and none delivered for hours.

A completed Run's background Judgement is an agent Step, so it was also claimed ahead of the verification of a Run still working.

## Decision

- A Run creates value only when it finishes, so a Runner gives a free slot to the oldest open Run's next Work Unit, whatever its kind. That delivers the first result soonest, limits work in progress, and leaves fewer Runs stale against a moving target branch.
- A Run's age is the creation time of the Run at the top of its tree, so a Child Run such as a review keeps its root's place. `work_units.root_run_created_at` stores it when the Work Unit is inserted, and both claim indexes order by it. Within a Run, Work Units go in the order they were queued.
- Only work the Runner can take counts: its Teams, Harnesses, SandboxBackends and whether it measures are checked before the order is decided, so work it cannot run holds nothing back.
- The slot is released between Work Units and never held for a Run. A Run waiting on a Question, a person or a webhook has no queued Work Unit, so the next Run goes on.
- An agent Step that asks a Question mid-Step gives its slot up too. When the Runner sees the agent in `ask` at two checks in a row, 30 seconds apart, it takes a last checkpoint, and if Kitman confirms the Question is open it stops the agent and releases the lease. If that checkpoint fails the agent keeps running and the Runner tries again at the next check, because here the Runner chooses to stop it. The attempt stays `waiting` but is not offered while a Question of its Step is open. The Question closing wakes idle slots, and the same attempt resumes from its session with the answer in its first message. An answer within 30 seconds of the `ask` never parks. OpenCode records a Code Mode script as one `execute` call that does not say what it calls, so there a check counts the agent as asking when a script runs and Kitman says a Question is open, never by the script's text.
- A Step's time budget starts when a Runner first claims it, because queueing behind older Runs is not running. Waiting on a Question does count, as it did in a live session, unless only a person may answer it.
- A human-only Question stops the budget's clock from when it is asked until it is answered, then until a Runner claims the Step again when it had parked (KIT-1478). Nothing but a person can settle that Question, so a budget that ran on would cancel it overnight, with the agent's work, and leave nobody anything to answer. An answer leaves the agent at least 5 minutes, or the whole budget when that is shorter. Any other Question keeps the clock running: its agent need not have waited on a person, and its default, a PM or a person's agent can settle it.
- The Step does not end at such a Question and start as another once it is answered. Parking already gives the slot back and resumes the same attempt from its session, so ending it would free nothing more and lose the attempt.
- A Step that runs past its budget after waiting on an answer says how long its agent had to work, how long it waited on a person and how long on other answers, in its reason and in its failure's `time`, whichever kind of Question it asked. A Question the PM held waits on a person only from when the PM's turn ended, and one cancelled unanswered never does.
- A Step or verification that fails to execute, such as a clone that fails, fails there and then, as it did before this ADR. The Runner reports it as a failed outcome, for a defect as for an error, and never releases it, so it cannot keep the head of the queue.
- A completed Run's Judgement comes after all work that moves a Run forward, whatever its age and whether or not its root is still open. A Judgement of a Run still going keeps that Run's place, because its Corrections can change what the Run does next.
- A retried claim that already holds a lease gets that lease back and nothing else.

## Consequences

- The order is decided from each kind's oldest eligible Work Unit, then that kind is claimed under `FOR UPDATE SKIP LOCKED`. Two slots claiming in the same instant can leave the second with a younger Work Unit of that kind, or the next kind. The next free slot restores the order. A completed Run's Judgement is its own entry in the order, so a slot reaches it only after everything else.
- A claim makes more indexed reads than before, and no new polling or signal: the Runner still claims when it is signalled or a slot frees up.
- An old Run that keeps producing work can hold a one-slot Runner's attention while newer Runs wait. That is the intent. A Run stuck on one Work Unit does not block anything for long: a Step or verification that fails to execute fails at once, a program that keeps crashing fails its Run after five crashes in a row, and a Runner lost mid-Step costs an attempt.
- A failed execute costs what it did before this ADR, but the Work Unit it hits is now the oldest Run's: while the code host is down, a Runner fails each Step or verification it claims that needs a fetch, oldest Run first. A failure local to one Runner, such as a full disk, does the same to work a healthy Runner could have run.
- A parked Step's read-only or scratch checkout is not kept: only a write checkout's workspace is checkpointed, as for any retry.
- A Question a subagent asks while the main session runs no OpenCode script parks the Step only once the session and its subagents have written nothing for the stall limit, 20 minutes. Its `ask` is in a session the relay does not read, so the 30-second check would stop a subagent still working beside it; writes are the evidence that one is, and OpenCode 2.2's database and Claude's subagent files show them. A subagent in one tool call that long writes nothing, and parks with the rest, resuming from the session. Codex's subagents and a legacy OpenCode session's are not read, so the main session alone decides. An `ask` in a session the relay cannot find, as on a Docker Claude or Codex Step, waits for the same limit. While the main session runs an OpenCode script, a subagent's open Question looks the same as the script's own, so the Step parks after two checks and any subagent still working stops with it. A stall is not called while a Question is open, or within the stall limit of its answer, because the `ask` is what kept the session quiet. A heartbeat that fails says nothing about the Question, so it is passed over.
- OpenCode's session is not kept, so a Step on OpenCode that parks starts a new conversation from its brief, its handoff and the answer. It gives its slot up like any other Step, at the cost of what the agent had in mind.
- A human-only Question nobody answers holds its Step, and its Run, open until someone answers or stops the Run. It holds no slot, and the Run shows that it needs a person.
- A Runner learns when it claims a Step when its budget ends, which a stopped clock then moves. So past that time it asks Kitman, by heartbeat, whether the budget is spent before it stops the agent. A Runner from before this still stops the agent then, if the Step has not parked yet.
- A Step whose Agent no Runner can run never starts its time budget, so it waits like a Step with no budget.
- A Work Unit written by a release before this one takes its age from the migration's backfill.

## Not doing

- Priorities between Runs, or any order other than age.
- Holding a slot for the oldest Run while it has nothing queued.
- Retrying a Step or verification that failed to execute, or telling a passing failure from a lasting one.
