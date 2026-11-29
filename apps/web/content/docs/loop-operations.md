---
title: Loop Operations Guide
description: Agent guide for Loop catalog, Run inspection, templates, and promotion.
---

# Loop Operations Guide

Loop is the durable automation primitive. A Loop definition declares triggers, guards, steps, contracts, packages, capabilities, and approval policy. Run is one execution of that definition.

Use the Loop catalog to inspect whether a Loop is enabled, what can trigger it, and what capabilities it can use. Use the Run inspector to review step status, attempts, waiting or blocked states, safe output, runner attribution, contracts, and package references.

Templates propose reviewed changes through Kitman’s governance queue. Direct Loops are promoted only after approval. Git-backed Loops are promoted through the provider delivery path, where package changes are reviewed, linked, and merged through the configured repository policy.

Agents should record implementation evidence, verification, and delivery artifacts in Kitman. Human governance remains explicit for approval, Memory acceptance, and Task completion.

## Intent

Every Run is held to an Intent, seeded when Kitman admits it:

- **Goal:** the launch words, or the Task's title, Promise, description and Out of scope list. A Child Run, such as the Review or Shepherd a Build calls, is held instead to doing the work its parent's call input asks for and reporting the result in its Output, naming the parent's Task.
- **Done when:** the Task's Acceptance Criteria. A Child Run has none: its parent's evidence settles them.
- **Constraints:** see below.

Each agent Step's brief states the Intent. While the Run is going, its Delivery Owner amends it on the Run page or with:

```sh
kitman run intent <run> --set-goal "<text>"
kitman run intent <run> --add-constraint "<text>"
kitman run intent <run> --remove-constraint <id>
kitman run intent <run> --corrections off
```

Each amendment is a new version with its author, and `kitman run intent <run>` lists them all. On the Run page's Intent tab, edit the goal or a constraint in place: each save is one new version. An edited constraint takes the old one's place under a new id, so Drift Reports against the old wording stay with it. A constraint a person removed or reworded never comes back. A settled or closed Run refuses amendments.

## Steering, pausing and resuming

While a Run is running, send its agent a note from the Run page: the Live tab's box goes to the live agent Session, and the Timeline tab's box goes to the live Session or, with none, the next agent Step. The box shows the note as queued, delivered or failed, and the Timeline lists every steer with who sent it.

A Run whose Child Run asks a Question needs you too. Its Run page asks the Question with its options and recommendation, links to the Child Run, and sends your answer there.

Pause holds a Run and its Child Runs without stopping them: Runners are offered none of their work until you resume it. A Child Run started or resumed meanwhile waits too, and a Child Run you paused yourself stays paused when its parent resumes. Nothing is canceled, so an agent Step already running finishes, its Output and the Run's journal are kept, and steers wait for the next agent Step. Resume lets the Run carry on from where it was held. The Timeline shows who paused and resumed it. With the API, use `runs.pause` and `runs.resume`.

## Reviewing a plan

Before you are asked to approve a plan, a plan reviewer checks each of its tickets: one Promise with its Out of scope list, small enough for one agent session, no design decision left open, and the right blockers. When it has concerns, the planner revises the plan once and the reviewer checks it again. What it still disputes is listed at the end of the plan under **Still disputed**, with the planner's reason when it gave one. Each revision you ask for is checked the same way.

A Plan Run waits for a person to approve each revision of its plan, the first and each one a review or the menu's Refine makes, before it offers to build or file it. Its Run page opens on the **Plan** tab while a revision waits for review or is being revised, and the tab renders the plan as a document. Select any text in it, a line, a sentence or a single word, to comment on that quote; your comments collect into one review, kept in the browser until you send it. **Request changes** sends every comment to the planner with its quote, its line in the plan's Markdown and the revision it is on, and the tab stays open to say the planner is revising. The next revision shows **Changes since revision N**, the diff from the last one, and marks each comment of your review **Addressed**, with how, or **Open**, with why when the planner says why it did not act on it. **Approve plan** lets the Run carry on; until then it waits. A Run started with `implement` approves a revision nobody answers within an hour, or at once when nobody attends the Run. Words typed in place of a review, in the Inbox or the CLI, reach the planner as one comment on the whole revision.

## Constraints

A Run's constraints come from four places:

- **Launch:** `kitman run start <loop> "<words>" --constraint "<text>"`, repeated for each one.
- **Parent:** a Child Run inherits its parent's current constraints.
- **Repository:** standing constraints, added with `kitman constraint add "<constraint>"` from a checkout of the repository (or under Settings > Standing constraints) and listed or removed with `kitman constraint list` and `kitman constraint remove <constraint>`. A change applies to the next Run admitted, not to Runs already going.
- **Plan:** a Task filed from a plan ticket carries each of the plan's out-of-scope items as `Out of scope: <item>`.

`rule:protected_paths:<glob>[,<glob>…]` is a rule: Kitman checks it without a model, and it keeps the change out of those paths (`rule:protected_paths:db/released/**`). Any other text is a semantic constraint that the shipped `judge` Agent checks.

## Drift Reports and dismissal

Oversight checks rules after each agent Step whose Output Kitman accepts, against the Run's whole change so far. It also has the judge check semantic constraints there. A breach opens a Drift Report that cites paths and lines. A report whose breach is gone is resolved `verified`. The Run's Delivery Owner dismisses a report they judge wrong:

```sh
kitman run drift <run>
kitman run drift <run> --dismiss <constraint> --reason "fixtures, not released migrations"
```

## Corrections

When a check finds a breach, Kitman steers the Run with a Correction: a fixed one-line note that names the constraint and the cited places and tells the agent to fix it or say why it cannot. It never carries the judge's words. A constraint gets at most two Corrections per Run. A further breach is escalated: the owner is told once (`drift_unresolved`), and the card stays in Needs you until the report is dismissed or verified. The same happens to a breach on a foreground Run, and to any report still unresolved when the Run completes. Switch Corrections off with `kitman run intent <run> --corrections off`, and every breach then escalates straight away.

## Alignment

When a Run completes, Kitman checks its rules on the last change and runs one final Judgement of the goal, each done-when item and each constraint. The judge sees the last agent Step's evidence and the Run's own Output, and for a Child Run the input its parent called it with. The Run's Alignment is one of three values:

- `aligned`: every rule passes, every semantic constraint holds on untruncated evidence, everything is met, and no report is open.
- `not_aligned`: a `block` report is open or something is not met.
- `unverified`: anything else.

A top-level Run that is not aligned goes to Needs you and tells its owner once. `kitman run show`, the Run page and its card in My Teams show the Alignment.

The final Judgement runs after the Run completes, so its Step does not change whether the Run shows as succeeded or partial. Only the Alignment it sets counts. When the Runner running it is full and another Run's work waits for it, the Judgement gives up its slot, is skipped, and the Run's Alignment is `unverified`.

## Tokens

Each attempt of an agent Step records the input, output and cached tokens its Harness reported in its session: Claude Code, Codex, Pi and Antigravity do. OpenCode names the model it ran but no tokens. Input counts tokens read fresh or written to the cache; cached counts tokens read from it. Claude Code's subagents write their own session files, and their tokens count with the attempt that ran them. An attempt parked on a Question and resumed adds both parts, and one that ran past its time budget or whose Run was stopped still records what its Harness spent. An attempt whose Harness wrote no usage records that it reported none. `runs.show`, `kitman run show` and the Run page give the Run's total with its Child Runs at any depth, and the Run's own. The total follows the branches the reader may read: a Child Run they may not read is left out with every Run below it. `runs.show` gives that total's counts as decimal digit strings, since one can pass what a JSON number holds exactly. `runs.show` and `kitman run show` also give each Step's. `runs.show` also gives the Harness each started attempt launched on and the model it ran: the one its Harness's session named, else the one its launch named. A session's name that is not a bare model identifier, or that holds a credential or one of the Run's Secrets, is not stored. An attempt left to its Harness's default model whose session named none gives no model. With no usage reported anywhere in the tree, both totals say none was reported.

## Automatic starts

A Loop's When Clauses start Runs from Events. A Team turns each one on or off on the Loop's page, under Starts when, or from a terminal:

```sh
kitman loop show shepherd
kitman loop when shepherd change_request.pipeline on
kitman loop when release change_request.ready off
kitman loop starts
```

Two of the software-engineering Kit's starts are off until a Team turns them on:

- Shepherd, when the forge fails the pipeline of a ChangeRequest that delivers a Task. It starts one Run for that Task. A repeated delivery starts nothing more, and neither does a failure while a Shepherd still works the branch.
- Release, once per head, when such a ChangeRequest is approved at that head, by the forge or through Kitman, and its pipeline passed there, while no Run works it. A ChangeRequest a Build lands through Shepherd is merged and released by that Shepherd instead. Release asks before it publishes, unless the Team delivers in full auto. It releases only under a `merge` release trigger: under a `milestone` or `project` trigger each Run it starts ends `not_due`, so leave it off there.

Turning a start off stops new Runs from it. Runs it already started go on. `kitman loop starts` lists what each Event started, or why it started nothing.

## Agents and effort

Kitman ships the Agents `implementer`, `planned-implementer`, `reviewer`, `plan-reviewer`, `planner`, `releaser`, `investigator` and `judge`. The `reviewer` runs on Pi with GPT-6.2 Sol, then Claude Opus at `medium` effort; the `plan-reviewer` runs on the same, with Opus at `high` effort; the `planner` runs on Claude Fable 5.2 at `high` effort; and the `implementer` runs on Claude alone, waiting out a known quota reset rather than falling back to Pi. The `planned-implementer` extends `implementer` at `low` effort: Build runs it for the first implementation of a Task that plan review passed, and `implementer` at `medium` for everything else. The implementers and the others name no model, so a Step runs on whatever model the Runner's harness is logged in to. A Workspace or Team overrides one, such as its harness, model or effort, by declaring an Agent of the same id that extends it, in a Kit it deploys. Each declaration is a layer over the Agent it extends:

```ts
export default defineKit({
  agents: {
    reviewer: {
      extends: 'reviewer',
      instructions: `## House rules
Never approve a migration that edits a released one.`,
      effort: 'high'
    }
  }
})
```

A declared Agent replaces only the fields it names. Its instructions merge by `## ` heading:

- A section it names replaces the parent's section with that heading.
- A new heading is appended.
- Any text before its first heading replaces the parent's.

An Agent can list fallbacks for a Runner that does not offer its Harness:

```ts
export default defineKit({
  agents: {
    reviewer: {
      extends: 'reviewer',
      harness: 'claude',
      effort: 'high',
      fallbacks: [
        { harness: 'codex', model: 'gpt-5.5' },
        { harness: 'pi', effort: 'medium' }
      ]
    }
  }
})
```

A Step launches the first choice the claiming Runner offers, and the Run page's Step view shows the choices it skipped and why. A Step that ran on a later choice than its first is marked on the Run page and in `kitman run show` with the Harness and model it ran on and why its first choice was passed over. The mark follows the latest attempt whose Harness started, which its Runner shows by reporting what the Harness spent or its agent by submitting an Output. A claim alone does not move it: a retry on the first choice clears it once its Harness starts, and an attempt given back before its Harness started, one whose Harness failed to start, and a base sync the Runner found up to date ran no agent and are not marked. A fallback with no effort runs at the Agent's effort, and one with no model runs on the Harness's own model. An Agent that extends another inherits its fallbacks; naming `fallbacks` replaces them, and `fallbacks: []` clears them.

Effort (`low`, `medium`, `high` or `xhigh`) is recorded on each StepAttempt. `kitman agent list --team <team>` shows each Agent merged as that Team's Runs resolve it, with the layer each field came from, so a Team Kit's override reads `claude (team)`. Without `--team` it uses the active Team, or only the workspace layer when there is none, and its first line says which.
