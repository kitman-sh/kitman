# Run Loops as Effect programs on Runners

- Status: Accepted; superseded in part by [ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md) (Loops are Packages deployed from CI) and [ADR-0059](0059-run-each-loop-program-in-its-own-process-from-a-self-contained-bundle.md) (each program runs in its own process from a self-contained bundle); amended by [ADR-0073](0073-keep-a-runs-files-in-workspace-scoped-object-storage.md) (a StepAttempt's Harness session is kept as a Run File) and by [ADR-0102](0102-keep-a-loop-as-code-built-of-steps-it-defines-and-read-its-outline-from-the-source.md) (static inspection also reads a Loop's outline from its source)
- Date: 2026-10-08
- Supersedes: ADR-0048; ADR-0045 where Loops compile to a portable LoopDefinition that the control plane interprets; ADR-0011 and ADR-0023 where a LoopRun state machine interprets typed steps
- Amends: ADR-0046 (When Clauses stay declarative Event subscriptions), ADR-0047 Work Units (a Run's orchestration becomes a Work Unit)

## Context

A Loop is authored as a step graph: step keys, schema references, input bindings, data paths and `dependsOn` edges, compiled to a LoopDefinition and run by an interpreter in the control plane. Every new control-flow need, such as a child call, a repetition, a branch on an answer or a list of tickets, becomes a wire-format change, a compiler change, an interpreter change and a UI change. The interpreter already special-cases the Engineering Loop by phase metadata, and agents report results through a marker scraped from terminal output. Web authoring stops at a preview, and the composition work in ADR-0048 is still planned.

Collie went through the same thing. Its workflows were Markdown front matter with `steps:`, `repeat:`, `each:` and `choices:`, until what a workflow could do was only what its interpreter could express. It moved to TypeScript modules run on Effect's own workflow engine and removed the old engine (Collie ADR-0026, ADR-0027). Its workflows became shorter, and forking one became spreading a definition.

Kitman cannot run customer code in its API or worker. Runners already run customer code under leases and fencing, and Effect Workflow already supplies durable execution, replay, deferreds and clocks.

## Decision

- A Loop is a TypeScript module whose default export is `defineLoop({ … })`. That export holds the id, title, Loop Input and output schemas, the declarations, and `run`. The declarations are When Clauses, agents and roles, Outcome, checkout, offers and capabilities, all of them data the control plane reads without running anything. `run` is ordinary Effect code.
- `run` asks for Steps when the work reaches them. `agentWork` has an agent do one named Step and write an Output decoded against a schema. `ask` puts a Question to a human. `call` starts a child Loop and awaits it. `waitFor` waits for an Event, with a timeout. Anything else with an effect outside the program is an Activity of the author's own. Branches, repetition, lists and helpers are TypeScript, and a Step's name is its identity.
- `run` executes only on a Runner. A Run's orchestration is an orchestration Work Unit that one RunnerReplica leases at a time. It runs the program on Effect Workflow, with a WorkflowEngine whose journal is stored by the control plane through the fenced Runner RPC channel (ADR-0052). The journal holds Activity results, deferred results and durable clocks. When the program awaits a Step, a Question, a child, an Event or a clock, the lease is released. When that resolves, another orchestration Work Unit is offered, and any eligible replica replays the program from the journal.
- A Step's agent work is its own Work Unit, a StepAttempt. Its launch is an Activity, and its Output is awaited as a deferred, so the Step runs on a Runner with the harness and sandbox it needs.
- The control plane admits Runs, stores journals, resolves deferreds (answers, Events, child results, Outputs) and fires clocks. It checks each Step against the capabilities the Loop declared and was granted, and keeps Runs, Steps, Questions, evidence and delivery canonical. It never imports or evaluates a module, a schema callback or a predicate.
- A Run is pinned to the module version, by content digest, that it was admitted with. An edit reaches the next Run.
- A Loop's source is stored in Kitman as versions, never read from a repository or a machine's disk. A version is checked on a Runner, which bundles the stored source, extracts the declarations and runs the module's tests, and is identified by its bundle's content digest. Versions resolve in layers: Project, then Workspace, then Marketplace Kits, then Kitman's shipped Loops. The nearer layer wins by id. Kitman's shipped Loops are modules like any other and get nothing a user's module does not. A fork is a new version whose source spreads the definition it forks and replaces only what it names. Agents are versioned in Kitman the same way, and an Agent may extend another.
- Nothing a Run needs lives only on one machine. Its journal, prompts, Outputs, Questions, artifacts, evidence and messages are stored in Kitman, and its code moves through the code host. Each orchestration resume, StepAttempt and verification can therefore run on a different Runner, and what a Runner keeps (checkouts, bundles) is a cache it can rebuild. An agent submits its Output to Kitman through MCP, where it is validated, rather than leaving it in a file on the machine it ran on.
- Running a Loop from your own layer on your own personal Runner needs no approval. Activating it for automatic starts (When Clauses, Schedules), or with provider-write capabilities on a shared Runner, goes through a Proposal.
- Once the shipped Loops run as programs, the rest is deleted: LoopDefinition authoring, the compiler, the typed step builders, the step interpreter with its Engineering special cases, and the result-marker protocol.

## Consequences

- Authors write Loops as Collie authors write workflows. A menu is `ask` in a loop, a review rally is a loop over shared functions, and a fan-out is `call` over a list.
- Graph views become Run timelines. Static inspection covers what a Loop declares, not every path its code can take.
- A Run makes progress only while an eligible Runner is online. A waiting Run holds nothing.
- Replay discipline is part of authoring. An effect outside the program belongs in an Activity, a hold or stop is read outside one, and a launch is separated from the wait for it.
- The Runner serves the SDK and its Effect version to the module it loads, so a module's types describe the runtime it runs on.
- Module bundles need distribution, caching and integrity checks on Runners.
- Loop changes are reviewed as Kitman versions and Proposals, not in the repository's merge requests.
- A Run resumes at every Step and Activity boundary from Effect's journal in Postgres. Inside an agent Step, a StepAttempt checkpoints its workspace to a hidden ref and the Harness's own session to Kitman's asset storage. A retry on another Runner then continues mid-Step where the Harness can resume a session, and otherwise from the last checkpoint with the earlier attempt's SessionUpdates as handoff. S3-backed durable objects may later replace that storage without changing Loops.

## Not doing

- Evaluating user code in the API or worker.
- Keeping a second engine or the LoopDefinition interpreter beside programs.
- A visual or form-based Loop editor.
- Resuming a Run on code edited since its admission.
- Reading Loop or Agent definitions from repository files.
