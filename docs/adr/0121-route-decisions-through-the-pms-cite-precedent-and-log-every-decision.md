# Route decisions through the PMs, cite precedent, and log every decision

- Status: Accepted
- Date: 2026-12-20
- Amends: [ADR-0110](0110-drive-a-vision-with-a-pm-loop-and-talk-to-it-in-a-harness.md) (a Vision's PM takes a turn after its Missions' PMs, and PMs write a person's decisions back)

## Context

The Decision Inbox (ADR-0120) works only if few decisions reach a person. A Mission's PM already has the first turn on its Runs' Questions and answers or hands on four kinds of them. Its answers give a reason but stand on nothing a person can check, it does not hand questions of taste or direction to anyone, a Vision's PM never sees them, and nothing records what was decided, so the same question comes back and Missions drift from the choices people made.

## Decision

1. **A decision goes to its Mission's PM, then its Vision's PM, then a person.** The Vision's PM takes a turn only when the Mission serves a Vision whose PM is on; a Mission driven on its own goes from its PM to the person.
2. **PMs classify before they decide.** A hand-on states its kind: `mission_scope`, `irreversible`, `person_approval`, `deadline`, `taste` (what people see or read, with no guide section or Decision covering it) or `direction` (a Vision's end goal, a Mission's Promise or scope, the long-term plan). An answer states its kind too: `routine` (a reversible choice inside the Mission's Promise, such as retrying a Run) or `taste`. Kitman accepts no other answer, and a refused answer passes the turn.
3. **Every PM answer cites its precedent**, which Kitman checks before it accepts the answer: an active Decision the PM can see, an accepted Taste Memory, a section of a Surface's guide in a repository the Mission works in, or a part of the Mission's own text (its Problem, Promise or scope) that is set. A `taste` answer needs a Decision, a Taste Memory or a guide section. A `direction` question always reaches a person: taste can be learned from precedent, direction never.
4. **Every settled decision is a Decision record** on its Mission, or on its Vision when the Vision's PM settled it or it is about the Vision: the question, the choice, who chose (a person, a PM, a default or full auto), why, the kind, the precedent cited, the Decision it replaces, and its write-backs. It builds on the existing `decisions` records, which gain the Mission and Vision scopes. A Question of a Run with no Mission is not logged.
5. **A person's decision is written back.** After a person decides, the PM owning the subject, the Mission's or for a decision across Missions the Vision's, updates the Mission's Problem, scope or Promise and the Vision's description, re-plans the Tasks it affects, and, when the decision generalises, proposes a Taste Memory or files a Task for a guide or ADR change. Each write-back is recorded on the Decision, which the closed decision lists. Without a PM on, nothing is written back and the Decision says so.
6. **A PM's answer can be overturned.** A person who could have answered the Question reopens it in _Needs you_ with the PM's choice marked; their choice records a Decision that replaces the PM's, the PM writes it back going forward (the Run that asked is not rewound), and a `taste` overturn proposes a Taste Memory.

## Consequences

- The PM's answer Step and Kitman's acceptance of it change together; a PM that cannot cite precedent hands on.
- Missions and Visions stay current with what people chose, and PMs answer from the log instead of asking again.
- A person sees every PM answer in _Closed_ with what it stood on, rather than approving them in bulk.

## Rejected alternatives

- **A weekly review of PM answers**: a status digest in disguise, which trains people to approve all.
- **PMs answering direction once they have learned enough**: the end goal is always a person's.
- **A separate decision log beside Decisions**: two records of one choice.
