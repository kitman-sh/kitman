# Replace the personal Inbox with a Decision Inbox

- Status: Accepted
- Date: 2026-12-20
- Supersedes: [ADR-0055](0055-replace-the-board-with-a-personal-inbox.md)
- Amends: [ADR-0034](0034-correlate-loop-questions-with-durable-waits.md) (a Question carries the decision schema below and a conversation)

## Context

ADR-0055 made the Inbox a stream of stored Notifications. The 2026-12-19 UX audit found 508 of them for one person, 347 about one Runner, with about nine decisions buried among them; the Review queue repeated the decisions in a second list, and three-week-old Questions stayed at its top. Questions themselves are a prompt and option strings, so a person reads a merge, a release and a design choice as the same grey box, and cannot ask the Run why before choosing. The design brief in `docs/design/decision-inbox/` settles what replaces it: people decide, agents do the rest.

## Decision

1. **The Inbox holds decisions only.** _Needs you_ lists the open Questions a person may answer whose PM turns have ended (ADR-0121), and the Proposals waiting on their decision. _In progress_ lists the top-level Runs the person is the Delivery Owner of that have not settled, each with its Projected Status and its action (a failed Run offers Retry there). _Closed_ lists what was settled: by them, and by PMs on their behalf with the precedent each cited. There are no event Notifications, no My Teams view and no Review queue page.
2. **A Question carries the decision schema**, which every Loop and agent that asks a person emits and which the Inbox alone renders:
   - the question, and its options, each with an id, a label, its consequence in a sentence, an optional preview block, and an optional action label (_Merge #1152_);
   - the asker's recommendation, an option id, and why;
   - a body of typed blocks the asker composes: `image` (a Run File), `table`, `chart`, `before-after` (pairs of Captures), `diff` (a ChangeRequest and its paths) and `artifact` (an HTML Run File rendered in a sandbox with no scripts reaching Kitman);
   - what happens if nobody answers: `{ waits: true }`, or for a reversible choice `{ applies: optionId, on: time }`, which Kitman refuses on a human-only Question and on a kind that is irreversible or a person's approval;
   - the option a full-auto Team settles on at once (`auto`), or at once while nobody attends the Run (`unattendedAuto`), each an option id and never on a human-only Question; what full auto relies on, such as the approval and the head, is a block in the body; an `unanswered` rule applies only to a Question no full-auto option settled;
   - the Tasks it holds, which Kitman computes: the asking Run's open Task, the open Tasks that depend on it through blocking relations, and any open Task the asker names;
   - the Run it waits on: the Run that asked.
     An answer is an option id or a structured answer its declared schema decodes. A Question with neither options nor a schema is refused when it opens; free-text answers are gone.
3. **A decision is a conversation with the Run that asked.** A person's reply is words for the asker, never an answer. An agent that asked mid-Step answers it from its parked session; a Question a Loop's own code asked runs one reply Step in the asking Run, with the Agent its `ask` names (the Kit ships a default), the decision, its blocks and the thread. A reply from the asker may add a drafted option, marked as drafted from the person's reply; a Question accepts drafts only when its asker can act on one: always for an agent, and for a Loop's code only when its `ask` declares a drafted-answer schema, which delivers the drafted option as its own typed answer. The PM of the Run's Mission reads the thread.
4. **Ranking is the Tasks a decision holds, then its age.** A Proposal holds no Tasks.
5. **Decisions close themselves** as _No longer needed_, with a typed reason, when the Run that asked ends, when a later Run replaces it on the same Task, or when the asker withdraws it.
6. **Acting is one named action.** The person's answer from the Inbox settles after their own undo window, a personal setting; undoing within it cancels the answer.
7. **Push and the desktop app follow decisions.** Web Push and the desktop app's alerts fire only when a decision reaches a person. Kitman stops writing event Notifications and deletes the stored ones in one migration.

## Consequences

- Every asking Loop in the software-engineering Kit, the agent `ask` tool, the CLI and the desktop app change in one Kit release; the old Question shape is deleted, not kept beside the new one.
- A Loop asks in the decision schema over Runner protocol 7. Once the old shape is deleted, a Kit bundle built before protocol 7 that asks is refused with `KitOutdated`, naming the Kit release to update to, so its Step fails clearly and a retry runs on the current Kit; Questions such bundles left open close as _No longer needed_.
- Mentions, comments, assignments and state changes are read on the Task and in My work, and are no longer pushed.
- A reply to a code-asked Question costs one agent Step in the asking Run.

## Rejected alternatives

- **An event feed with filters**: it is the Inbox the audit found unmanageable.
- **Free-form HTML per decision**: it brings back the inconsistency the audit found; the `artifact` block is the sandboxed escape hatch.
- **The PM relays replies to the Run**: one more hop, and detail is lost.
- **Keeping mentions as pushes**: a second channel to keep, for events a decision asks better.
