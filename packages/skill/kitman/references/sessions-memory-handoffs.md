# Sessions, Memory, And Handoffs

## Sessions

A Session captures who worked on a Task and the summary needed for later context and handoff. Humans, delegated Agents, and autonomous AgentIdentities can all produce SessionUpdates.

When `sessionId` is optional, you may omit it on the first update, decision, blocker, or handoff. Kitman can create or resolve the active Session and return a `sessionId`. Reuse that `sessionId` for the rest of the Session.

Do not reuse a `sessionId` after handoff generation ends the Session unless you are intentionally starting a new Session and Kitman returns that id again.

## SessionUpdate Quality

Use SessionUpdates to preserve information future agents and humans will actually need.

Good updates:

- Finding: "The failing import path is generated from the workspace package export map, not from tsconfig paths."
- Decision: "Keep validation local and deterministic; do not call Kitman Cloud from example validation."
- Blocker: "Pi has no verified built-in MCP client path; direct Pi transcript depends on a future extension."
- Test result: "Ran `bun packages/skill/kitman/scripts/validate-examples.ts`; all Code Mode example blocks passed validation."
- File reference: "Changed `packages/skill/kitman/scripts/validate-examples.ts` for example drift checks."

Poor updates:

- "Still working."
- Full raw terminal output.
- Full source file contents.
- Secrets, tokens, private customer data, or copied logs.
- Guesses stated as fact.

## Decisions

Use the decision-recording operation for explicit decisions that affect future work. Include rationale when the reason is not obvious.

Record a decision when:

- There were multiple plausible implementation paths.
- The choice constrains future agents.
- The decision explains why a non-goal stayed out of scope.
- The decision preserves privacy or safety boundaries.

## Blockers

Use the blocker-recording operation when progress cannot continue safely or honestly.

Useful blocker content includes:

- What is blocked.
- Why it is blocked.
- What evidence proves the blocker.
- The smallest action that would unblock it.

Keep severity proportional. Use `high` for milestone-blocking issues, `medium` for meaningful scope limitations, and `low` for minor follow-up constraints.

## Memory Proposals

Agents propose Memory; humans approve or reject it. A Memory proposal should be reusable, concise, and sourced when possible.

Propose Memory for:

- Repository conventions that future work should follow.
- Architecture constraints discovered during work.
- Stack-specific rules that are not obvious from code.
- Durable access or workflow constraints.

Do not propose Memory for:

- Temporary task state.
- One-off implementation details.
- Secrets or credentials.
- Raw logs or full command output.
- Source file contents.
- Claims with low confidence unless the uncertainty is explicit and useful.

## Handoffs

A handoff is the stop-work artifact for a Session. It should let another human or Agent continue without re-reading the whole conversation.

Include:

- Summary of completed work.
- Current status and why.
- Files or areas touched, if known.
- Verification evidence and commands run.
- Decisions made.
- Blockers and open questions.
- Recommended next steps.

Keep handoffs concise. Link to durable artifacts or mention file paths instead of embedding raw logs, long diffs, or source excerpts.
