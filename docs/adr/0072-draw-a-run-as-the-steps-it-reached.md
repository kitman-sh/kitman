# Draw a Run as the Steps it reached

- Status: Accepted
- Date: 2026-10-24
- Amended by: [ADR-0096](0096-keep-a-completed-runs-judgement-out-of-its-outcome-and-live-work.md) (a Step started after the Run settled leaves its display alone), by [ADR-0102](0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md) (the Run page lays the journal over the Loop's outline), by [ADR-0108](0108-show-a-runs-alignment-beside-its-display-state.md) (the Alignment no longer makes a Run partial) and by [ADR-0108](0108-give-each-loop-its-own-intent-keep-alignment-out-of-display-state-and-let-only-stated-rules-block-a-build.md) (a `not_aligned` verdict never makes a Run partial), by [ADR-0144](0144-project-one-status-per-entity-on-the-server.md) (the display state is one field of the Run's projected status), and by [ADR-0118](0118-narrate-domain-data-and-show-a-run-as-the-steps-that-ran.md) (a Run's Steps read as the phases its Loop declares, or as its journaled Steps by name)

## Context

People need to see at a glance where a Run is, what it waits on and what went wrong, the way a GitLab pipeline graph shows stages and jobs. A GitLab pipeline is declared before it runs, so its stages and jobs are known in advance. A Loop is code (ADR-0050): it asks for Steps as it reaches them, repeats them in rounds, runs some at once and fans out Child Runs from lists. No graph of a Loop exists before a Run, and "step graph" is a term the glossary avoids.

Today the Run page shows one flat timeline that mixes RunEvents, Activities, agent Steps, Questions, artifacts, steers and Child Runs, and each surface (Inbox, Task page, Run page) colours Run statuses its own way.

## Decision

- **A Run is drawn from its journal, never from a declared shape.** Loops do not declare stages. The graph shows only the Steps a Run has reached. While the Run is unsettled, the graph ends with "Next Steps appear as the Loop reaches them".
- **Columns are the Steps the Run reached together.** A Step starts a new column when it starts after every Step in the current column has ended. Otherwise it joins the current column. Parallel Steps, such as review seats or a Plan Run's wave of Builds, stack in one column, and rounds read left to right.
- **A Plan Run's tickets are one entry each, in one column per wave** (KIT-434). They are read from the journal too: the tickets are those its `filed` visit took, in the waves `planWaves` gives, and an entry's state is that of the ticket's `ticketBuilt` and `retried` visits and the Steps inside them: merged, failed, skipped, waiting on a person, running, or queued in a wave not yet reached. The entry holds those Steps, so they take no columns of their own, but where Dependencies draws the lines between Child Runs.
- **A defined Step's visit is a node that names how it ended** (KIT-436), such as `step/climbed#2`, Reverted, read from the visit's journal entry. It shows failed when the visit ended in an error. A tagged error of its own that the Loop catches is a result the Loop planned for (ADR-0102), such as `Halted` ending a rally, so it alone does not make the Run partial; a failed agent Step, check or Child Run inside the visit does, as anywhere.
- **Every kind of Step is a node:** agent Step, check (`verify`), Question (`ask`), Child Run (`call`), wait (`waitFor`), and the program's own Activities. A Child Run expands in place to its own Steps. An Offer appears as an optional node after a Run settles.
- **Lines show dependencies only where Kitman knows them.** Between a Plan Run's Child Runs they come from the TaskDependency between their Tasks. Everywhere else the columns' order is the only line.
- **Retrying a failed Step resumes its Run.** Resume already gives each failed or stopped Step a new attempt and keeps finished Steps. A Step that finished is never re-run alone, because replay depends on its recorded result. Stop is per Run.
- **One display state per Run is computed by the server**, so the Inbox, lists and the Run page agree:
  - queued: admitted, with no Runner holding it yet; or back in the queue, because its program's claim was released, lost or ended by a stop or a failure while the program still had work to do, until a Runner claims it again, even while a Step it launched runs (KIT-1103); or waiting on Child Runs while neither it nor any Run below it waits for more than a Runner slot (KIT-1217). A program that lets go of its lease to wait for a Step, a timer or a Child Run was not requeued: its Run keeps the state it had, normally running, and the time it entered it, also between waking and its next claim. While it waits for a Child Run, that Child Run's place in the queue decides whether it shows queued or running, and nothing records when that changed, so it shows no time until it next enters a state of its own;
  - running;
  - needs you: an open Question, other than one about a [Network Host](../../CONTEXT.md#network-host), beside which the Run works on (KIT-1365);
  - blocked: no eligible Runner;
  - failed, including expired;
  - stopped: can be resumed;
  - succeeded;
  - partial: completed, but a Child Run failed or was skipped, an agent Step or check failed and was caught, or the output of the Run or a Run below it lists `unsettled` items. A Child Run that a later Child Run of the same parent and Loop on the same ChangeRequest supersedes lists nothing, nor do the Runs below it.

  A Step with more than one attempt shows it was retried.

## Consequences

- The web, CLI and MCP draw the same columns from the same Run graph read, so the rule lives in `@kitman/core`, not in a client.
- A long Run wraps its columns onto further rows within the width it has, so every Step shows without scrolling sideways, and at phone width it becomes a vertical list.
- Loop authors get no control over how a Run is drawn beyond the names of their Steps.

## Not doing

- Loop-declared stages or phases. They would duplicate what the program already says and go stale when the code changes.
- Re-running a single finished Step.
- Cancelling a single Step.
