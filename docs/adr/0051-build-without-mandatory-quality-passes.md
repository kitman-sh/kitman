# Build without mandatory quality passes

- Status: Accepted
- Date: 2026-10-08
- Supersedes: ADR-0044 where the Engineering Loop composes architecture improvement and simplification into every Task

## Context

The Engineering Loop runs implementation, independent review, architecture improvement, simplification and a final review on every Task. Whether a change needs architecture or simplification work is a judgement. Running both every time costs model calls on changes that need neither, and it changes the diff after the reviewer has read it. Collie removed its mandatory passes for the same reason (Collie ADR-0010 D5) and kept architecture as a choice a human makes at planning time.

## Decision

- The shipped Loop for code-producing work is the Build Loop, which replaces the Engineering Loop. It implements, then reviews and fixes until nothing blocking is left, a dispute stands, the same findings return or the rounds run out. It gates on evidence collected for the head revision, and opens or updates the ChangeRequest. What the Run could not settle is written into the ChangeRequest rather than holding it back.
- Architecture improvement and simplification belong to the Code Quality Loop. It starts when a plan chooses it, when a finished Run's offer is taken, or on a Schedule.
- Process Kits still shape how the implementer works.

## Consequences

- A Task costs one build and its review rounds, and the reviewed diff is the diff that ships.
- Quality work is visible as its own Runs, with its own evidence.
- The Review Loop is shared by Build and by standalone review, so a build's review is the review a human would run.

## Not doing

- Deciding automatically, with a model call, whether a change needs the Code Quality Loop.
