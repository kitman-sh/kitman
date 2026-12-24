# Design before the tickets, and approve the design in Kitman

- Status: Accepted
- Date: 2026-12-23

## Context

Plan writes its spec and its tickets together, so a new screen is first seen once it is built. A person then asks for changes to finished work. KIT-127 proposed a Design Loop that made two or three previews, asked for a choice and then called Plan. That puts the design before the architecture it has to fit, and leaves Plan unable to ask for one.

A design can be shown as a claude.ai artifact, which is pleasant to view and comment on, but only Claude Code can publish one and Kitman cannot see who approved it.

## Decision

1. **Plan calls Design.** The planner writes the spec and says whether its UI work is `none`, `minor` or `needs_design`, with a reason. Unsure means `needs_design`. Design runs as a Child Run between the spec and the tickets, and can also be started on its own.
2. **Planner and designer agree on the spec first.** The designer lists what a good design needs, once. The planner accepts, adapts or declines each need with a reason. They go on while a round settles something. A need still open after a round that settled nothing goes to a person with both positions. In Plan's file mode the planner's position stands and the design approval shows the open need.
3. **One proposal, unless variants are asked for.** It is a single self-contained HTML file with every affected screen, on desktop and mobile, in its empty, loading and error states.
4. **The Run File is the design.** The claude.ai artifact is a private copy for viewing and comments. Nothing reads it as the source, and a design is complete without one.
5. **Approval is a Question in Kitman:** approve, request changes, or continue without a design. It never has a timeout or a default answer.
6. **Who approves is the Design Loop's `approval` Input:** `person` (the default), `pm` or `auto`. A Workspace, Team or Mission sets it with an Input Default. In `pm`, a PM that cannot answer hands on to a person.
7. **In Plan's file mode only the design approval may wait for someone.** Every other Question is still refused.
8. **An approved design changes only through another approval,** which shows what changed. Changes to tickets alone do not reopen it.

## Consequences

- A plan that needs a design waits for a person by default, also when a PM started it unattended.
- Each ticket that changes UI carries the approved file and names its screens, so Tasks, Builds and Reviews read the same design.
- Plan costs more agent Steps when it needs a design, and the same as before when it does not.
- KIT-127 is replaced by this decision.

## Rejected alternatives

- **Design calls Plan**, as in KIT-127. The design would be made before anyone decided what the system can do.
- **Approving on claude.ai.** Kitman could not tell who approved which revision, and a Workspace without Claude Code would have no approval.
- **Two or three proposals every time.** One that the planner and designer agree on costs less to make and to judge.
- **A new settings store for the approval mode.** Input Defaults already resolve per Mission, Team and Workspace.
