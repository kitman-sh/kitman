# Keep a Loop as code, built of Steps it defines, and read its outline from the source

- Status: Accepted
- Amended by: [ADR-0104](0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md) (a Loop a model wrote keeps its defined Steps in its own modules, not a Kit, runs in its own sandbox and within its parent's bounds, and its outline is drawn before its Run reaches it) and by [ADR-0118](0118-narrate-domain-data-and-show-a-run-as-the-steps-that-ran.md) (the Run page opens on the Steps that ran, with the outline behind _Show Loop outline_, and a Loop marks its phases with `phase`)
- Date: 2026-11-22
- Amends: [ADR-0050](0050-run-loops-as-effect-programs-on-runners.md) (what static inspection covers), [ADR-0072](0072-draw-a-run-as-the-steps-it-reached.md) (what is drawn before a Run reaches it)

## Context

Loop authoring should give people and agents primitives that compose into any Loop, with the hard parts handled once. A Loop built that way is reliable, efficient, fast and observable by default, and easy to extend. A person should see a Run's whole shape before and while it runs, the way a GitLab pipeline graph shows every job. A Loop must also stay free to decide at run time, so that a Loop, or later a model, can orchestrate other Loops. The owner set three rules. Kitman makes no language of its own, so a Loop is code. No Loop is run at deploy to learn its shape. Two words are enough, as Prefect gets far with flow and task.

Steps meet the bar. Each is named, journaled, replayed, checked against a capability, written through the external-effect ledger where it has an effect, and scripted in `testLoop`. The layer above Steps does not meet it. On `origin/master` when this was written:

- **The hard parts live inside the shipped Loops.** `kits/software-engineering/src/shepherd.ts` was 1,375 lines when the Task was written, and is 1,680 at `8d31fd9dc`. It holds waiting for a pipeline, and running it on a Runner where the forge runs none. It also holds catching up with a target while keeping an approval, fix rounds, and merging when the target's turn comes. Release's `readyToMerge` repeats part of that and leaves out the Runner pipeline. Build holds the review rally in 130 lines, and Hillclimb, Sweep and Tidy each redo part of it. A new Loop gets these behaviours only by calling a whole Loop or by copying one.
- **A fork replaces declarations, not behaviour.** `run` is one closed function.
- **Nobody can see ahead.** ADR-0072 draws a Run "from its journal, never from a declared shape", ending in "Next Steps appear as the Loop reaches them", because "no graph of a Loop exists before a Run". ADR-0050 accepted that: "Static inspection covers what a Loop declares, not every path its code can take."
- **Effect is used for its runtime and little else.** The Loop SDK (`packages/sdk/src/loop` and `packages/sdk/src/program`) and the Kit use Schema, services, Activities and `catchTag`. They use no workflow finalizer, no compensation, no durable race, no `Schedule`, no span and no `Match`. Outcomes are `status` literals returned in an Output, with 13 such schemas in the Kit, instead of typed results. Shepherd is a state machine written as 21 `let`s and 25 loops and `continue`s. Claims are let go by hand. Step names are suffixed by hand for each round, as in `approve:${round}`.
- **Kitman fills Run facts into Input fields by name**, such as `releaseWhen` and `continuing`. An Input's docs are comments, which the stored JSON Schema drops. An Input can be set for a Team only in a Kit's code.
- **Agents do deterministic work**, such as running a deploy script, listing merged ChangeRequests and reading tags (KIT-257, KIT-378).
- **A new host Step has to be edited into about eight places.**

Some of this already fits. A Loop runs as one Effect `Workflow` on a `WorkflowEngine` that the SDK provides as a service. `testLoop` runs the same program on `WorkflowEngine.layerMemory` with scripted results. So the same program already runs under two Layers.

**The source can be read.** On 2026-11-15 a 70-line throwaway script parsed the 14 shipped Loops as they were, with the `oxc-parser` the repository already depends on. It followed helpers in the same file and ran no Loop code. Starting from `run`, it reached all 193 Step calls that have a literal name, and it recorded 159 branches, 17 loops and 8 fan-outs. A full reader has to add what the script missed: Steps named by a helper or a variable, such as Release's `waitFor(at('approved'), …)`, and helpers in other files, such as `verifyHead`.

**An agent's session lasts one Step.** Kitman keeps a Harness session in the Step's checkpoint, and `resumePoint` (`packages/application/src/step-checkpoints.ts`) finds it by the Run and the Step's name only. A parked attempt, or one restarted after a lost login or a failed start, continues the session. A Step retried after its attempt failed starts a new one, because `forgetFailedSessions` clears the stored session; only a stored conversation, which Antigravity resumes from, is kept for the retry, unless the Harness stayed in its error state (KIT-1031). The next Step starts a new session, even with the same agent in the same Run, and so does every Step of a Child Run. What does carry between Steps comes from the Loop's code and from Kitman, not from the session:

- the prompts and Outputs that the code passes on;
- the branch and its commits;
- the answers to every Question in the Run's lineage, its Child Runs included (`lineageAnswers`);
- the lineage's artifacts (`lineageArtifacts`) in each brief.

A Child Run therefore gives up no session that a Step of the same Run would have kept. The session does not decide which parts of Build become Loops. The rule below does.

## Decision

1. **A Loop is code.** ADR-0050 stands: `run` is ordinary Effect, and Kitman adds no second language for control flow. There is no flow table, no edges as data and no builder. ADR-0050 built this, and every Task below keeps it.
2. **Two words: Loop and Step.** There is no third word. They group in two ways, as Prefect's flow and task do:
   - **A Step built of Steps.** A Kit or a Loop defines a Step from other Steps with `step`, and it runs inside the same Run (KIT-408).
   - **A Loop that calls a Loop**, as a Child Run, with `call`. Child Runs already have what such a part needs. A nearer layer replaces a Loop by id. `testLoop` scripts a child's result. A child's Step names and claims belong to its own Run, and the Run graph nests it. `call` exists today; KIT-429 lets a Loop pick the Loop it calls at run time.

   **The rule:** a part that only makes sense inside a Run is a defined Step, such as waiting for a pipeline, catching up with a target or a review rally. A part worth starting alone, or replacing for a Team, is a Loop, such as Land, Deploy and Review. **Where Kitman's own defined Steps live:**
   - in the SDK, when they need only the Steps Kitman lends;
   - in a Kit, when they call that Kit's Loops.

   For Kitman's own Steps the first place wins: one that needs only lent Steps lives in the SDK even when one Loop uses it. A Step that asks one Loop's own Questions or writes its Output, such as Plan's `chosen` and `delivered`, stays beside that Loop, whose vocabulary its outcomes are. One that calls a Kit's Loops lives in that Kit, so the Kit's other Loops share it instead of copying it. A defined Step outside Kitman, in a Team's Kit or a Loop a model writes, lives in its author's Kit, since the SDK is Kitman's package and its author cannot change it.

3. **Outcomes are typed.** A defined Step's results are tagged Schemas, and its expected failures are tagged errors in Effect's error channel. A Loop handles them with `catchTag`, `Match` and plain branches. An error that nothing handles fails the Run, as it does today (KIT-408).
4. **A Layer replaces a defined Step.** The Step's code is the default of an Effect context reference. A fork provides a different one, and a test scripts the Step's outcome (KIT-408).
5. **Kitman reads a Loop's outline from its source** (KIT-427). The build already reads a Package's declarations as data. It will also parse each Loop and record the Steps `run` asks for, and the branches, repeats and ends around them. No Loop code runs. The Run page lays a Run's journal over the outline (KIT-409).
6. **A Loop stays free to decide at run time.** Which Steps run, how often, which Loop it calls and what it waits for may all come from data. The outline shows in full what the code fixes. A part decided at run time shows as one node, which fills in when the Run reaches it. An orchestrating Loop needs nothing more than the SDK gives every Loop: `first` (KIT-428), and calling a Loop picked at run time and reading what it takes and how it can end (KIT-429). A Loop that a model writes is run the way any Loop is (KIT-430).
7. **Resources are scoped.** A workflow finalizer lets a claim go when the Step or Run that took it ends, so nobody has to remember a line that does it (KIT-425).
8. **Repeats are Effect's:** `Effect.repeat` or `Effect.retry` with a `Schedule`, or a loop. The SDK numbers each visit of a defined Step, so no Loop suffixes a Step name by hand (KIT-408).
9. **Run facts come from one typed service.** Inputs are for what a caller chooses (KIT-411).
10. **Inputs describe themselves, and their values are set in layers** (KIT-412, KIT-392).
11. **An agent does judgement.** When a command or the repository can answer a question, that is a Step with no agent (KIT-413, KIT-414, KIT-386, KIT-419).
12. **A Step Kitman lends is declared once,** in the shape a defined Step has: a name, a request and a result (KIT-410).
13. **A Loop calls its agents as functions** (KIT-439). `agent('implementer')` returns a function that runs a Step as that agent: `implementer('fix', { prompt, output })`. It replaces `agentWork`, where the agent is one option among six. The name is a key of the Loop's `agents`. The build therefore reads the call as an agent Step, and refuses a name the Loop does not declare.
14. **Every shipped Loop is built of Steps it defines.** That covers the delivery Steps (KIT-416, KIT-417, KIT-418), Shepherd (KIT-426), Release (KIT-387), the Steps that code-changing Loops share (KIT-431), Build (KIT-432), Review (KIT-433), Plan (KIT-434) and the rest (KIT-435, KIT-436, KIT-437).

### What this amends and keeps

- **ADR-0050.** This amends its consequence "Static inspection covers what a Loop declares, not every path its code can take": static inspection now also covers the outline that a Loop's source fixes. It keeps everything else. A Loop is a TypeScript module and `run` is ordinary Effect. There is no second engine or interpreter. The control plane never imports or evaluates a module, and reading the outline is parsing at build, not evaluating. A fork still spreads a definition, and can now also provide a Layer for a defined Step.
- **ADR-0072.** This amends "no graph of a Loop exists before a Run" and the rule that the graph shows only the Steps a Run has reached, which ends in "Next Steps appear as the Loop reaches them". The outline exists before a Run, and the Run page draws it, with the journal laid over it. It also amends the consequence "Loop authors get no control over how a Run is drawn beyond the names of their Steps": the outline labels a branch with its condition's own text, so how an author writes `run` now shapes the drawing too. It keeps the rule that what happened is read from the journal and only from it. It also keeps its "Not doing: Loop-declared stages": the outline is read from code the author already wrote, never declared beside it.

## Considered and rejected

- **A declared flow: parts, and the edge each outcome takes, as data the SDK runs.** That is a second language beside TypeScript. ADR-0050 deleted one because every new control-flow need became a change to a compiler, an interpreter and a wire format.
- **Running the Loop at build with every outcome its Steps' Schemas allow.** That runs a Package's code at deploy with made-up values, which the owner does not want. The outline is read without running anything.
- **Prefect's way alone.** Prefect draws a run's graph from what the run does. Its only preview, `flow.visualize()`, calls the flow function with the tasks stubbed and draws one path. Nobody sees ahead without running.
- **Inspecting the Loop value at run time.** `run` is a generator, so everything after its first `yield*` stays hidden until it runs.
- **A third word, Stage, for a part between a Step and a Loop.** A Step built of Steps and a Loop that calls a Loop already cover it, and a third word would need its own replay, naming, replacement and drawing.
- **Drawing what is ahead only from earlier Runs.** A new Loop's first Run would show nothing. This may be added later for the parts the reader cannot follow.
- **Another name for `agentWork`, with the agent still an option.** `brief` names the handing over, not the work, and also means "short". In 39 of the 40 places where the shipped Loops name an agent, the name is a literal, so the agent belongs where it is read first.
- **Keeping Loops whole and adding Inputs.** Every new need would grow Shepherd, Release and Build.
- **Hooks registered on a Loop.** They are hidden control flow.

## Consequences

- A defined Step's outcomes must be written as Schemas.
- The reader follows code that is written plainly. A Step reached through a value the reader cannot resolve shows as "decided at run time".
- A branch is labelled with its condition's own text, which reads well only when the code does.
- Shepherd and Build are rebuilt in place while they land every change.
- Step names inside a defined Step change, so a Loop rebuilt this way is a new major version.
- A part's place is chosen by the rule in point 2, not by session continuity, because no session crosses a Step.

## Not doing

- A flow table, edges as data, or a builder for control flow.
- Running Loop code at build or deploy to learn its shape.
- A third grouping word beside Loop and Step.
