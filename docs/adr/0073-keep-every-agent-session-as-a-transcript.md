# Keep every agent session as a Transcript

- Status: Accepted
- Date: 2026-10-24
- Amends: [ADR-0007](0007-use-kitman-owned-agent-session-ui-with-normalized-harness-events.md), where the harness boundary exposes no raw transcripts by default

## Context

People hand Tasks to agents and need to follow what an agent does while it works, steer it, and later understand why a Run went the way it did. Today Kitman keeps an agent's progress updates, Outputs, checks and steers, while the session itself stays in herdr on the Runner, where only the Runner's owner can open it. Nobody else can watch an agent work, and once the Runner is gone the session is lost. That also rules out Loops that learn from past sessions: retrospectives on why a Run failed, and improvements to Kitman, its harnesses, Agents and Kits.

Kitman can be self-hosted, so a company that wants its sessions kept in its own infrastructure can have that.

## Decision

- **Every StepAttempt's agent session is kept as a Transcript.** A Transcript is the normalized `AgentEvent` stream of ADR-0007: messages, tool calls and their results, files read and changed, Questions, steers and lifecycle events. It is never the terminal's raw bytes.
- **The Runner streams it as it happens.** Kitman relays the Transcript live to people watching the Run and stores it in the same order, so following live and reading back later show the same thing.
- **Secrets are removed before anything is stored or relayed.** The values of the Secrets a Work Unit received are redacted from the stream, the same way a Run's Outputs are.
- **Seeing a Transcript takes seeing its Run and reading its repository's content.** A Transcript holds source code, so it follows CodeHostContentAccess: people who can see the Run but not read its repository see the Run's progress, not its Transcript.
- **A Transcript lasts as long as its Run**, unless the Workspace keeps them for a shorter time. Deleting a Run, or erasing a person's data, deletes its Transcripts.
- **Loops may read Transcripts** through the API, with the same authorization as a person, so a Loop can review past Runs and propose improvements as Memory, Proposals or Tasks.

## Consequences

- The web, CLI and TUI render one Transcript view, live and afterwards, and the steer box sits under it.
- Storage grows with every agent minute; the Workspace's retention setting bounds it.
- Kitman stores source code that agents read, in the Transcript. A Workspace that must not keep it on Kitman's hosted service shortens retention or self-hosts.
- EvidenceRefs and RunResults still never inline a Transcript; they reference it.

## Not doing

- Recording the terminal itself, or a harness's private session files.
- Showing a Transcript to someone who cannot read its repository.
