# Draw a Run as the Steps it reached

- Status: Accepted
- Date: 2026-10-24
- Amended by: [ADR-0096](0096-keep-a-completed-runs-judgement-out-of-its-outcome-and-live-work.md) (a Step started after the Run settled leaves its display alone) and by [ADR-0102](0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md) (the Run page lays the journal over the Loop's outline)

## Context

People need to see at a glance where a Run is, what it waits on and what went wrong, the way a GitLab pipeline graph shows stages and jobs. A GitLab pipeline is declared before it runs, so its stages and jobs are known in advance. A Loop is code (ADR-0050): it asks for Steps as it reaches them, repeats them in rounds, runs some at once and fans out Child Runs from lists. No graph of a Loop exists before a Run, and "step graph" is a term the glossary avoids.

Today the Run page shows one flat timeline that mixes RunEvents, Activities, agent Steps, Questions, artifacts, steers and Child Runs, and each surface (Inbox, Task page, Run page) colours Run statuses its own way.

## Decision

- **A Run is drawn from its journal, never from a declared shape.** Loops do not declare stages. The graph shows only the Steps a Run has reached. While the Run is unsettled, the graph ends with "Next Steps appear as the Loop reaches them".
- **Columns are the Steps the Run reached together.** A Step starts a new column when it starts after every Step in the current column has ended. Otherwise it joins the current column. Parallel Steps, such as review seats or a Plan Run's wave of Builds, stack in one column, and rounds read left to right.
- **Every kind of Step is a node:** agent Step, check (`verify`), Question (`ask`), Child Run (`call`), wait (`waitFor`), and the program's own Activities. A Child Run expands in place to its own Steps. An Offer appears as an optional node after a Run settles.
- **Lines show dependencies only where Kitman knows them.** Between a Plan Run's Child Runs they come from the TaskDependency between their Tasks. Everywhere else the columns' order is the only line.
- **Retrying a failed Step resumes its Run.** Resume already gives each failed or stopped Step a new attempt and keeps finished Steps. A Step that finished is never re-run alone, because replay depends on its recorded result. Stop is per Run.
- **One display state per Run is computed by the server**, so the Inbox, lists and the Run page agree:
  - queued: admitted, with no Runner holding it yet;
  - running;
  - needs you: an open Question;
  - blocked: no eligible Runner;
  - failed, including expired;
  - stopped: can be resumed;
  - succeeded;
  - partial: completed, but a Child Run failed or was skipped, a Step failed and was caught, the alignment verdict is not aligned, or the output of the Run or a Run below it lists `unsettled` items. A Child Run that a later Child Run of the same parent and Loop on the same ChangeRequest supersedes lists nothing, nor do the Runs below it.

  A Step with more than one attempt shows it was retried.

## Consequences

- The web, CLI and MCP draw the same columns from the same Run graph read, so the rule lives in `@kitman/core`, not in a client.
- A long Run grows wide. The graph scrolls inside its own lane, and at phone width it becomes a vertical list.
- Loop authors get no control over how a Run is drawn beyond the names of their Steps.

## Not doing

- Loop-declared stages or phases. They would duplicate what the program already says and go stale when the code changes.
- Re-running a single finished Step.
- Cancelling a single Step.
