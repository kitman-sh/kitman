# Let an agent Step run until it finishes

- Status: Accepted
- Date: 2026-11-06

## Context

The Runner stopped every agent Step that declared no `timeout` at 30 minutes. The limit measured nothing about the work: an agent making progress was stopped like a hung one. KIT-158, a dependency upgrade across every package, failed this way with its work nearly done, and Hillclimb needed a one-hour budget only to lift the limit.

## Decision

- Elapsed time ends an agent Step only when its Loop sets `timeout`.
- A Loop sets one when it has somewhere better to send work that overruns: Errand hands it to Build, and Shepherd hands it to a person.
- Stopping a hung agent stays with the checks that look at the agent: no progress in its session, a lasting block, or idling past its reminders.
- An agent that waits for a command it started is not hung (KIT-1500, 2026-12-29). Its session gains nothing meanwhile, so the no-progress check holds off while such a command runs, and counts its 20 minutes again from when the command ends.

## Consequences

- A long Step finishes in its Run, so no agent time is spent recovering it.
- An agent that keeps working without getting anywhere is no longer stopped by the clock, and spends tokens until someone stops it or its Loop's `timeout` ends it.
- A command that never ends, such as a server the agent left running, keeps the no-progress check from stopping an agent whose model request then hangs. The Loop's `timeout` ends that Step; one with no `timeout` holds its slot until someone stops the Run.
- A Harness whose session Kitman does not read has no stall check, so a hung request there holds its slot until someone stops the Run.
