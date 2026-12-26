# Verify and review a head side by side

- Status: Accepted
- Date: 2026-12-24
- Task: KIT-1457

## Context

Each round of a rally verified the head, then had it reviewed, so a round took as long as both together. Review rarely needs what the checks found: it reads the diff, and the implementer already gets each failing check. A Loop could not simply ask for both at once either. Effect stops a program's fibers as soon as one reaches a wait that has not settled and no Activity runs at that instant. A fiber beside it that is between two Steps, such as one that reads the Task's criteria and then calls Review, was stopped there, and its next Step started only once the first wait was over.

## Decision

- A base sync's Output carries `head`, the commit the Runner left the branch at, beside `base`.
- When a round knows that head, it verifies and reviews it side by side. It waits for both, also when a check fails or cannot run, and one `fixed` round gets the failing checks and the findings together.
- Review is told that the checks still run (`verifying`) in place of which failed or never ran. The rally adds the failures to its findings itself, and the evidence gate still counts the tests that never ran.
- The round verifies first in three cases: the head is the one the last round reviewed, whose evidence decides whether there is anything to review; the caller verified the head; or an older Runner did not name it.
- A program suspends only once every fiber waits: the engine lets Activities end, and gives fibers a turn of the event loop to start their next one, before it reports a wait as not settled. Plain `Effect.all` and `Effect.forEach` with concurrency then take each arm as far as it goes.

## Consequences

- A round takes as long as the slower of its checks and its Review.
- A Review runs on a head whose checks fail. It costs tokens a sequential round spent as well, as that round reviewed a failing head too.
- A fix that makes a new commit with the tree the last round reviewed starts a Review whose answer the rally drops when the checks show the same as before. The commit alone does not tell the two trees apart.

## Not doing

- Canceling a Review when a check fails: its findings then come a round later, and rounds are what the rally counts.
- A combinator for Steps side by side: a Loop is plain Effect code.
