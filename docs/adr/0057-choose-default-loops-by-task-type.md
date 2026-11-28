# Choose default Loops by Task Type, and start them when agents pick a Task up

- Status: Accepted
- Date: 2026-10-12
- Supersedes: ADR-0049 where it retires default Loops for kinds of work (they return through Task Types, without TaskProfile)
- Amends: ADR-0053 (a Task's Outcome comes from its Task Type, and handing a Task to agents includes agent pickup)

## Context

Kitman is meant to be a software factory that Loops largely automate. People should mostly create Tasks and mark them ready for agents; Loops do the rest. Different kinds of work need different Loops: a feature or bug goes through Build, an investigation needs research that ends in a report, and a query needs someone to look things up in monitoring.

ADR-0044 let TaskProfiles choose default Loops through Stable Resource References. ADR-0049 retired TaskProfile with the rest of the old tracker. Since then every Task gets Build unless someone picks a Loop by hand, and the only automatic start is a When Clause written into a Loop's code.

## Decision

- **Task Types.** A Workspace keeps a list of Task Types. Each has a name, a colour, an optional Outcome, and an optional default Loop, chosen by Stable Resource Reference (ADR-0044).
  - Every Task has one Task Type. New Tasks get the Workspace's default Task Type.
  - A Task's Outcome is its Task Type's Outcome. Tasks have no Outcome field of their own.
  - Anyone in the Workspace can add, change or remove Task Types.
  - Every Workspace starts with:
    - Feature, Bug, Refactor, Docs and Migration, each with its Outcome and Build as its default Loop;
    - Investigation, with the investigation Outcome and the Research Loop.
- **Agent pickup.** Any Workflow State can be marked for agent pickup. When a Task enters such a state, Kitman starts its Task Type's default Loop for it, admitted in the same transaction as the move.
  - The default workflow gains Ready for agents, in the unstarted category, marked for pickup.
  - Marking a Task ready for agents means moving it there: from a list, the board, a batch, Triage's accept, or a Triage Rule.
  - The Run starts through the same launch as "Start run". When it cannot start, the move still happens and the Task waits in that state. The person who moved it gets an Inbox Notification asking for the missing choice; when a rule or an agent moved it, the Task's assignee does. That happens when the Task Type has no default Loop, or when the Loop needs inputs Kitman cannot infer, such as a repository. Giving the choice starts the Run.
- **"Start run"** on a Task starts its Task Type's default Loop, and its menu offers every other Loop.
- **The Research Loop ships.** A researcher Agent uses the `research` skill from the Matt Pocock Process Kit. It writes a report that cites primary sources, and the report is attached to the Task. It needs no Project.
- **A Run completing is a milestone.** The default workflow maps it to In Review, so a report or a ChangeRequest waits for a person.
- **No label trigger.** The Build Loop is not started by an `agent` Label; agent pickup replaces that. Loops still declare When Clauses on Task Events for their own automation.

## Consequences

- People hand work to agents by moving Tasks, which they already do on lists and boards.
- Changing a Task Type's default Loop changes what runs for that kind of work across every Team.
- A Workspace adds a new kind of work, such as Query, by authoring or installing a Loop and setting it as a new Task Type's default.

## Not doing

- Default Loops per Team or per Project.
- Shipping a Query Loop. A Workspace authors one and sets it as a Task Type's default.
- Filing follow-up Tasks automatically from a research report.
- TaskProfile, TaskLoopBinding, or Loop overrides stored on a Task.
