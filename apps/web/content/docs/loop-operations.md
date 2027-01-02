---
title: Loop Operations Guide
description: Agent guide for Loop catalog, Run inspection, and forking a Loop.
---

# Loop Operations Guide

A Loop is a program built of Steps: the Steps it defines and the Steps Kitman lends, such as an agent's work, a Question or a verification. Its definition declares the Input it takes, the Output it gives, the Agents it runs, the When Clauses that start it and the capabilities it needs. A Run is one execution of a Loop, and the Run page draws the Loop's outline, every Step, branch, repeat and end, with the Run's progress over it.

Use the Loop catalog to inspect whether a Loop is enabled, what can trigger it, and what capabilities it can use. Use the Run inspector to review step status, attempts, waiting or blocked states, safe output, runner attribution, contracts, and package references.

A Loop changes only at its Kit's source. To change a shipped Loop, fork it: the fork replaces one of its Steps and keeps the rest, as the [Kits Guide](/docs/kits#forking-a-shipped-loop) shows, and deploying the fork makes it the Loop its layer runs.

Agents should record implementation evidence, verification, and delivery artifacts in Kitman. Human governance remains explicit for approval, Memory acceptance, and Task completion.

## Intent

Every Run is held to an Intent, seeded when Kitman admits it from what its Loop declares:

- **Goal:** for a Loop that does its Task's work, as Build and Hillclimb do, the launch words, or the Task's title, Promise, description and Out of scope list, or `Run the <loop> Loop` with neither. Any other Loop's Run is held to the goal its Loop declares, `Run the <loop> Loop` when it declares none, and nothing of its Task; launch words replace that goal. Every Loop of the software-engineering Kit but Build and Hillclimb declares a goal about its own job and a done-when list the judge settles from the Run's Output alone, such as Conductor's `status` and `reason`; each normal ending of the Loop, a Deploy that ends `not_deployed` or a Release told to stop after its notes, meets it. A Loop from a Kit built before Loops declared an Intent is seeded from its Task. A Run that pins a private Team's Kit while it is in another Team gets `Run the <loop> Loop` instead of that Kit's declared goal and list.
- **Child Runs:** a Child Run, such as the Review or Conductor a Build calls, is held instead to doing the work its parent's call input asks for and reporting the result in its Output, quoting its parent's current goal and nothing of its own Task. It quotes no goal when its parent was admitted before Runs had an Intent, and then inherits no constraint, or when its parent's goal is private to a Team the Child Run is not in. Launch words given to a Child Run are its goal.
- **Done when:** for a Loop that does its Task's work, the Task's Acceptance Criteria, also when launch words set the goal. Any other Loop's Run has the list its Loop declares, and none when launch words set its goal. A Child Run has none, whatever its Loop declares: its parent's evidence settles them.
- **Constraints:** see below.

Each agent Step's brief states the Intent. While the Run is going, its Delivery Owner amends it on the Run page or with:

```sh
kitman run intent <run> --set-goal "<text>"
kitman run intent <run> --add-constraint "<text>"
kitman run intent <run> --remove-constraint <id>
kitman run intent <run> --corrections off
```

Each amendment is a new version with its author, and `kitman run intent <run>` lists them all. On the Run page's Intent tab, edit the goal or a constraint in place: each save is one new version. An edited constraint takes the old one's place under a new id, so Drift Reports against the old wording stay with it. A constraint a person removed or reworded never comes back. A settled or closed Run refuses amendments. While a Build or Hillclimb Run is going, an edit to its Task's acceptance criteria adds a version whose done-when list is the Task's new list, keeping any amended goal or constraint.

## Steering, pausing and resuming

While a Run is running, send its agent a note from the Run page: the Live tab's box goes to the live agent Session, and the Timeline tab's box goes to the live Session or, with none, the next agent Step. The box shows the note as queued, delivered or failed, and the Timeline lists every steer with who sent it.

A Run whose Child Run asks a Question needs you too. Its Run page asks the Question with its options and recommendation, links to the Child Run, and sends your answer there.

Pause holds a Run and its Child Runs without stopping them: Runners are offered none of their work until you resume it. A Child Run started or resumed meanwhile waits too, and a Child Run you paused yourself stays paused when its parent resumes. Nothing is canceled, so an agent Step already running finishes, its Output and the Run's journal are kept, and steers wait for the next agent Step. Resume lets the Run carry on from where it was held. The Timeline shows who paused and resumed it. With the API, use `runs.pause` and `runs.resume`.

When nothing will move a running Run any more, with no Step, Question, wait, Child Run, verification or Runner claim left, Kitman records a `run.idle` Event for it once. It does the same, even while a Question or a wait is open, for a Run whose program Runners claimed ten times in a row with no new entry in its journal; a program that waits on purpose gives its claim up and is not counted. Whoever may resume the Run can then recover it with `runs.recover` and a reason: Kitman drives it again from its last checkpoint and shows the reason on the Timeline. A Run something occupied since the report, or whose program recorded something again, is left as it is and answers `not_idle`; a paused, failed or finished Run is refused, so resume it instead.

A Run waiting on a `converse` Step is not idle: it waits for the person who started it. They read the Step's prompt, Agent and Output schema with `runs.converse.open`, claim it with `runs.converse.claim`, which gives a lease that `runs.converse.renew` extends, and complete it with `runs.converse.complete` and that lease, with an Output or `ended: true`. A claim while a lease is live is refused unless it takes over, which makes the old lease useless; an expired lease leaves the Step open to be claimed again. `runs.converse.end` ends a Step no session holds.

## Files a Step's agent opens

A Step's agent keeps a file on its Run with the step tool `attach_file`, and opens one another Step or Run made with `run_file({ id })`, such as a page to revise or a screenshot to check. `run_file` saves the file to the Step's temp directory and answers with its path, media type, size and caption, not its contents. It opens the files of every Run under the same root Run, a settled one too, as long as everyone who may read the agent's Run may read that Run. Any other id is not found, and a file that expired, was evicted or was removed is refused with that reason. Each read is audited.

## Reviewing a plan

Before you are asked to approve a plan, a plan reviewer checks each of its tickets: one Promise with its Out of scope list, small enough for one agent session, no design decision left open, and the right blockers. When it has concerns, the planner revises the plan once and the reviewer checks it again. What it still disputes is listed at the end of the plan under **Still disputed**, with the planner's reason when it gave one. Each revision you ask for is checked the same way.

A Plan Run waits for a person to approve each revision of its plan, the first and each one a review or the menu's Refine makes, before it offers to build or file it. Its Run page opens on the **Plan** tab while a revision waits for review or is being revised, and the tab renders the plan as a document. Select any text in it, a line, a sentence or a single word, to comment on that quote; your comments collect into one review, kept in the browser until you send it. **Request changes** sends every comment to the planner with its quote, its line in the plan's Markdown and the revision it is on, and the tab stays open to say the planner is revising. The next revision shows **Changes since revision N**, the diff from the last one, and marks each comment of your review **Addressed**, with how, or **Open**, with why when the planner says why it did not act on it. **Approve plan** lets the Run carry on; until then it waits. A Run started with `implement` approves a revision nobody answers within an hour, or at once when nobody attends the Run, unless the plan reviewer still disputes points of it: that revision waits for a person, its Mission's PM hands it on to one with its reasons, and once a person approves it the menu does not default to Implement now. From the CLI or Code Mode's `runs.answer`, answer the review Question with `{"approve":true}` to approve, or with `{"planReview":{"revision":<n>,"comments":[{"id":"c1","body":"<what should change>"}]}}` to request changes, `<n>` being the revision it asks about; Enter at the CLI's question prompt approves. Kitman refuses any other answer, such as `approve`, `lgtm` or a review of another revision, says what it accepts, and leaves the Question open; at the CLI's prompt you answer again.

### Plan ticket paths

A Plan ticket (and a File Tasks ticket) may include an optional `paths` array of literal repository-relative file paths it expects to change or create. Kitman validates each path (at most 100 entries, no leading `/`, no `..` segments, no trailing `/`, and no glob characters `* ? [ ] { }`) and stores the list on the filed Task as `plannedPaths`. That lets conditional Agent Rules and static Classifiers match `work.paths.planned` on the first implementation Step before any diff exists. See [Route](/docs/choose-and-measure-models/route#planned-file-paths-from-plans).

## Constraints

A Run's constraints come from four places:

- **Launch:** `kitman run start <loop> "<words>" --constraint "<text>"`, repeated for each one.
- **Parent:** a Child Run inherits its parent's current constraints.
- **Repository:** the `constraints` of the `kitman.config.ts` at the head of a Run's base branch, from the first Step whose Runner reads that file. A change to them holds once it merges.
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

When a Run completes, Kitman checks its rules on the last change and runs one final Judgement of the goal, each done-when item and each constraint, except that a Run whose own review settled its done-when list, as below, is judged on its goal and constraints alone. The judge sees the last agent Step's evidence and the Run's own Output, and for a Child Run the input its parent called it with. The Run's Alignment is one of three values:

- `aligned`: every rule passes, every semantic constraint holds on untruncated evidence, everything judged is met, and no report is open.
- `not_aligned`: a `block` report is open or something is not met.
- `unverified`: anything else.

A Loop that declares `reviewsScope`, as Build does and Hillclimb does not, promises that its Output holds its own review's scope as `scope` and the head it delivered as `revision`. When that scope carries the review's record that its scope seat judged the criteria Kitman gave it on that head, and every done-when item is among those criteria, the final Judgement of a top-level Run leaves the done-when list to the review: the judge's brief has no Done when section and asks whether the Run delivered its goal's work at all, with a `goalMiss` of `none`, `nothing_delivered`, `different_work` or `part_undone`, and only a goal `not_met` for nothing delivered or other work counts. A carried or built scope has no record, nor does a Run on a private Team's Task, and such a Run is judged on each item as before.

A top-level Run that is not aligned goes to Needs you and tells its owner once. `kitman run show`, the Run page and its card in My Teams show the Alignment beside the Run's display state; the verdict never changes that state, so a completed Run with nothing missing shows as succeeded whatever its Alignment.

The final Judgement runs after the Run completes, so neither its Step nor the Alignment it sets changes whether the Run shows as succeeded or partial. A judge whose agent never ran, such as one no Harness could start, did none of the Run's work either, so its failure leaves the Run succeeded too; a judge that ran before the Run settled and then failed still makes it partial. When the Runner running it is full and another Run's work waits for it, the Judgement gives up its slot, is skipped, and the Run's Alignment is `unverified`.

A judge can only read its brief and submit its Output through Kitman MCP, and only Claude Code and Pi can run an agent with its own tools taken away. Kitman routes a judge only to those Harnesses: it drops the judge Agent's choices on any other, and a Runner claims a choice that names no Harness only on one of them. When no choice is left, as when a Workspace routes `judge` only to Codex or Antigravity, the Judgement is skipped, naming the routing rule that chose them, and the routing preview shows the judge unavailable. A final Judgement no online Runner can take, on the Harnesses and models it offers once its settings take some away, is skipped too.

## Tokens

Each attempt of an agent Step records the input, output and cached tokens its Harness reported in its session: Claude Code, Codex, OpenCode, Pi and Antigravity do. Input counts tokens read fresh or written to the cache; cached counts tokens read from it. Claude Code's and OpenCode's subagents have sessions of their own, and their tokens count with the attempt that ran them. An attempt parked on a Question and resumed adds both parts, and one that ran past its time budget or whose Run was stopped still records what its Harness spent. An attempt whose Harness wrote no usage records that it reported none. `runs.show`, `kitman run show` and the Run page give the Run's total with its Child Runs at any depth, and the Run's own. The total follows the branches the reader may read: a Child Run they may not read is left out with every Run below it. `runs.show` gives that total's counts as decimal digit strings, since one can pass what a JSON number holds exactly. `runs.show` and `kitman run show` also give each Step's. `runs.show` also gives the Harness each started attempt launched on and the model it ran: the one its Harness's session named, else the one its launch named. A session's name that is not a bare model identifier, or that holds a credential or one of the Run's Secrets, is not stored. An attempt left to its Harness's default model whose session named none gives no model. With no usage reported anywhere in the tree, both totals say none was reported.

## Automatic starts

A Loop's When Clauses start Runs from Events. `kitman loop show <loop>` and the Loop's page list each one by its name, with its Event and filter, and each Input field the Loop takes, with its description, type, whether it is required and its default. A Team turns each When Clause on or off on the Loop's page, under Starts when, or from a terminal:

```sh
kitman loop show conductor
kitman loop when conductor change_request.pipeline on
kitman loop when release change_request.ready off
kitman loop starts
```

Two of the software-engineering Kit's starts are off until a Team turns them on:

- Conductor, when the forge fails the pipeline of a ChangeRequest that delivers a Task. It starts one Run for that Task. A repeated delivery starts nothing more, and neither does a failure while a Conductor still works the branch.
- Release, once per head, when such a ChangeRequest is approved at that head, by the forge or through Kitman, and its pipeline passed there, while no Run works it. A ChangeRequest a Build lands through Conductor is merged and released by that Conductor instead. Release asks before it publishes, unless the Team delivers in full auto. It ends without releasing under `drain` or `manual`. It releases under a `merge` release trigger, and for a Task in no Mission under a `milestone` or `mission` trigger too, as such a Task releases on merge. For a Task in a Mission under `milestone` or `mission`, and for any Task under `manual`, each Run it starts ends `not_due`, so leave it off where Release does not run on merge.

Turning a start off stops new Runs from it. Runs it already started go on. `kitman loop starts` lists what each Event started, or why it started nothing.

## Schedules

Schedules start Runs at set times, and they come from Kits. There are two ways to get one:

- **Turn on a Loop's offered Schedule.** A Loop can offer one, such as Hindsight's weekly run. Its page shows a switch for it under Starts when; turning it on schedules it for the Workspace, and its Runs act for whoever turned it on. When a Team has no Schedules, its Schedules page lists the Loops that offer one. Installing or deploying a Kit never turns an offered Schedule on.
- **Turn a Schedule on for a Team and repository.** A Loop whose `schedule` declares `scope: 'team-repository'` turns on once for each Team and repository: `loops.setSchedule(workspaceId, loop, { on: true, teamId, repoBindingId })` names a Team of the Workspace and a repository attached to it, and each scheduled Run starts in that Team on that repository. Turning it off with the same Team and repository stops that one alone. The Loop's detail and the Loops list show each place it is on, with its Team, repository, who turned it on and its next run.
- **Declare it in a Kit.** A Kit's `defineKit` can declare Schedules, each naming a Loop, a rule and a timezone. Deploying the Kit creates them, and the Kit owns them: a rename in the web lasts until its next deploy.

The Loop's detail (`loops.show`) and the Loops list (`loops.listPrograms`) return every Schedule of a Loop you may see as `schedules`, each with its rule, its timezone and the rule in words, such as "Every Monday at 09:00":

- An `offered` one is `offered` until someone turns it on, then `on` or `off` once for the Workspace or for each Team and repository. Switch it with `loops.setSchedule` and the same Team and repository. A Schedule for the Workspace is offered only by a Kit of the Workspace; a Team's own Kit offers one for its Team and repositories. When the Loop stops offering it there, it stays listed while it is on, and the same call turns it off.
- A `team` one is a Team's own, `on` or `off`. Switch it with `schedules.setEnabled({ scheduleId, enabled })`, which publishes a new version of it and takes the same access as publishing one for that Team. A person or their agent can switch it, an autonomous agent cannot, and its Runs then act for the person who turned it on. A Kit that owns it turns it back on at its next deploy.

Schedules with no Loop to start are in `schedules.listUnbound(workspaceId)` instead:

- A Team's from before Schedules named a Loop, which starts nothing until it is published with one.
- One whose Loop its Team, or the Workspace, no longer has, such as after a Kit deploy removed it. It names the Loop as `loopId` and starts nothing. Switch a Team's own with `schedules.setEnabled`; one marked `offered` turns off with `loops.setSchedule` and the same Team and repository, and is then no longer listed.
- Those a Vision's catalog measures record on, which only the measure's settings change.

The Schedules page and a Loop's page show each daily or weekly time in your own time zone, and in UTC when you hover it. A cron rule is read in its Schedule's timezone, so it is shown as written, with that timezone.

## Input Defaults

An Input Default gives a Loop's Input fields values for its Runs in the Workspace, a Team or a Mission: for every Run of the Loop there, or only for those one When Clause starts, by its name. "This Mission's Milestones cut a prerelease", "this Team's Builds take five review rounds" and "this Team's alerts fix themselves" are each one Input Default, with no fork of the Loop. Any field the Loop's Input declares can have one.

A Run takes each field from the first of these that sets it:

1. the Run's own Input, from whoever started it, the Event's bound fields, or the parent Run that called it;
2. its Mission's default for the When Clause that started it, then its Mission's for the Loop; the Mission is the one the Run's own Input names in `missionId`, else its Task's;
3. its Team's, the same way;
4. the Workspace's, the same way;
5. the `values` the Kit gives the When Clause;
6. the schema's default.

A default for one When Clause reaches only the Runs that clause starts, never one a person, a Schedule, another clause or a parent Run started; a Run started from another Run's offered action takes that Run's own Input, not the defaults it took. A Loop-wide default fills a required field for a person's start too, so they need not give it.

A Loop whose Input declares `missionId`, such as Plan, takes the defaults of the Mission you name there, whether or not its Task is in it: `kitman run start plan --input missionId=<mission id>` takes what that Mission sets, and a When Clause that Mission turned off starts nothing. A Mission of another Workspace, or a private one the person the Run acts for is not in, gives no Mission default, not even its Task's Mission's. A `missionId` that itself comes from an Input Default does not choose the Mission.

A Release that names no Task takes its Mission's defaults only when Kitman's own `release.due` Event started it. The Run page and `kitman run show` name the layer each Input field came from.

Set them on the Loop's page under Input Defaults, picking the layer, on a Mission's page, or in Settings > Delivery and releases for the selected Team. The form shows each field's description and, under it, the value it inherits and the layer that sets it; leave a field empty to inherit. From a terminal:

```sh
kitman loop input firewatch --team OPS autoFix=true
kitman loop input release --mission 'Release flows' --when milestone prerelease=rc
kitman loop input build --team KIT maxRounds=5
kitman loop input build --team KIT maxRounds=
kitman loop input firewatch --team OPS --when monitoring-alert --off
kitman loop input build --clear
```

`<field>=<value>` reads the value as JSON when it parses, such as `5`, `true` or `["a"]`, and as text otherwise; `<field>=` removes the field, and `--clear` the whole entry. With no change it prints what the layer sets and inherits. `--off` turns the named When Clause off for that layer and `--on` back on, so a Team or Mission stops one automatic start without forking the Loop; another Team's starts go on. Each When Clause entry says whether the clause starts Runs at that layer, and what stops it: this layer's off, a lower layer's, or the Team's switch under Starts when, which an opt-in clause needs turned on. The Starts when switches say the same the other way round: a clause an Input Default turns off for the Team or the Workspace starts no Runs whatever its switch, and its switch, `kitman loop show` and `kitman loop when` name that layer. A When Clause given a name after it had settings, as Release's `milestone` and `mission` that replaced the unnamed `release-due`, takes, at each layer, the settings that layer keeps under its Event's name until that layer gives it its own. The first change to it at a layer that keeps only the old entry moves that entry to each clause that replaced it first. Code Mode reads and sets the same with `loops.inputDefaults.get`, `loops.inputDefaults.set` and `loops.inputDefaults.clear`.

Kitman checks a default against the Loop's Input schema when it is set, and refuses a field the Input does not declare or a value its schema refuses. A Kit deploy can change the schema under a default that was valid: a Run that would take such a default starts nothing, and its Event says why, as `kitman loop starts` shows; the settings page marks the default and the reason until someone changes or clears it. A default for a When Clause a later Kit version drops, or for a Loop that no longer resolves, can still be cleared.

## Landing a branch

The Land Loop delivers one branch into another, such as a release branch or `develop` into the default branch, without opening the ChangeRequest by hand. `kitman run start land --input source=release/next` opens the ChangeRequest from `release/next` into its target, or continues on the one already open, and Conductor takes it from there: it merges once the ChangeRequest is level, green and approved, asking first unless the Team delivers in full auto. A Schedule or a When Clause can start it too.

- **`target`**: where to deliver it. Left out, it is the branch `source` delivers into when `source` is a Milestone's or a Mission's target branch, else the repository's default branch.
- **`hold`**: gets the ChangeRequest level, green and approved and stops as `ready`, merging nothing.
- **`title`**: the ChangeRequest's title, `Land <source> into <target>` when left out.

The ChangeRequest's description lists the merged ChangeRequests it delivers, by their forge references such as `!12`, and names no Task: people outside your Workspace may read the forge. The Run ends `landed` with the merge revision, `ready`, `nothing` when the branches do not differ, `elsewhere` when another Team's Run holds that ChangeRequest, `busy` naming the Run that still works the branch, such as an earlier Land's Conductor waiting for approval, or `needs_you` with Conductor's reason. None of these fails the Run.

Land also keeps a Milestone's or a Mission's target branch mergeable without anyone starting it. The first ChangeRequest merged into the branch, while the forge has no ChangeRequest open delivering it, records `delivery.missing`, and Land opens that ChangeRequest and gets it level, green and approved without merging it. When the forge says that ChangeRequest conflicts, `delivery.conflicted` starts Land again on it, held, to merge the base in and settle the conflict, once per conflicting head. A branch that is only behind starts nothing. Neither start merges, whatever an Input Default sets for `hold`. A conflict Land cannot settle lands in the Mission lead's Inbox as an item of the Mission, naming the files when the lead may read the Team that ran it. Turn either start off for a Team under Starts when on Land's page (`open-delivery` and `level-delivery`), or with an Input Default for that clause.

## How Conductor lands ChangeRequests

Start a Conductor for each ChangeRequest. They fix pipelines, settle conflicts and answer review comments side by side, and line up to merge. What happens at the front of the line depends on your forge:

- **The branch has a GitHub merge queue, or the GitLab project uses merge trains.** Conductor puts the ChangeRequest in it and watches. If the queue throws it out, Conductor names the checks that failed there where GitHub says, merges the branch in and fixes what broke, and stops for you when the same commit is thrown out twice.
- **It has neither, and one ChangeRequest is ready.** Conductor merges it at once.
- **It has neither, and several are ready.** Conductor checks up to eight of them together on the branch `kitman/train/<target>`. When they pass, all of them merge without a pipeline each. When they fail, it finds the one that breaks them, comments the evidence on it, merges the ones before it and tries the rest again.

Conductor never merges or queues a draft, and never marks one ready. It gets the draft green and approved, then stops and says a person marks it ready. One made a draft later, such as while its train is checked, stops the same way. Do that, then start Conductor on it again.

Conductor never runs on a Runner what your forge's CI runs. For it to check several ChangeRequests together, let your CI run on pushes to `kitman/train/**`:

```yaml
# .github/workflows/ci.yml
on:
  pull_request:
  push:
    branches: [main, 'kitman/train/**']
```

Without that, ChangeRequests land one at a time. A repository whose checks run on a Runner needs nothing.

## Holding a merge turn

Conductor merges into a branch, or puts a ChangeRequest in its merge queue, only while it holds that branch's merge turn, the claim `merge:<RepoBinding id>:<branch>`, so ChangeRequests for one branch land in order, oldest first. A Conductor started with `hold`, which keeps a ChangeRequest level, green and approved without merging it, never takes the turn. Once a release candidate is cut, a person can hold that turn by hand so the branch stops moving while the candidate stabilises:

```sh
kitman claim hold merge:<RepoBinding id>:release/0.14.0 --reason "0.14.0-rc.1 is cut; fixes only"
kitman claim list
kitman cr merge-through <ChangeRequest id or URL>
kitman claim release merge:<RepoBinding id>:release/0.14.0 --reason "0.14.0 shipped"
```

Kitman names the resource you type as Conductor names it, lowercased, with each run of characters other than letters, digits, `.`, `_`, `:` and `-` made `-`: `release/0.14.0` is held as `release-0.14.0`, and `kitman claim list` shows it so. **Settings → Delivery and releases → Merge turns** holds and lets go of a repository branch's turn without typing the name, and the Code Mode MCP's `claims.hold`, `claims.release` and `changeRequests.mergeThrough` do the same.

While a person holds the turn, a Conductor that reaches an approved, green, mergeable ChangeRequest into that branch waits for the turn instead of merging, whether its Team is gated or in full auto. Its Run page says who holds the turn, since when and why. A Run already holding the turn when the hold is placed keeps it until it lets go, and nothing after it gets the turn. `kitman claim list` shows the hold as the person's, with why and how many Runs wait.

`kitman cr merge-through` lets one ChangeRequest through: its Conductor takes the turn, merges and lets go, while the turn stays held for every other Run. Letting the hold go with `kitman claim release` gives the turn to the oldest waiting Run, and the rest follow one at a time as each lets go. A Run whose program died, such as one that crashed on every try or stopped recording progress, does not keep the turn: it goes to the next Run too, once any hold allows it. A Loop of your own is let through when its `claim` names `changeRequestId`, which must be the Run's input `changeRequestId`: Kitman refuses a claim for any other ChangeRequest, held or not. Holding, letting through and letting go are each audited with who did it. Kitman adds no freeze setting: a Team that wants a branch held when a prerelease is cut holds it from its own Loop or by hand.

## The command that builds a repository's images

A repository names the command that builds and pushes its images as `build` in its `kitman.config.ts`, with the platforms it builds for:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: {
    build: {
      command: 'scripts/build-images',
      directory: 'ops',
      platforms: ['linux/amd64', 'linux/arm64'],
      emulate: true
    }
  }
})
```

- `platforms` lists `linux/amd64`, `linux/arm64` or both. It is what makes `build` the command that builds images: a `build` without it is an ordinary command, like any other name.
- `emulate: true` lets a Runner of another architecture [build a platform under emulation](#building-for-one-platform). It is false when left out, and needs `platforms` beside it.
- `directory` is a path from the config's directory, where the command runs. Left out, it runs in the config's directory.

A config that extends another replaces its `build` whole, and `kitman validate` prints the command with its platforms. Kitman does not yet start `build` for a Release.

A Loop's `command` Step that names a `build` with `platforms` runs it in an Environment, whatever the Runner's setting for checks, so its Runner needs `vm` as a sandbox: any other refuses it by name.

### Building for one platform

A `command` Step builds a release tag's images for one of the `platforms` when it names the two in `tag` and `platform`:

```ts
export const buildForArm64 = (tag: string) =>
  Effect.gen(function* () {
    const { digests, platforms, release } = yield* releaseBuild('before', { tag })
    const revision = release?.commit

    if (revision === undefined || !platforms.includes('linux/arm64') || digests['linux/arm64'] !== undefined)
      return digests

    const built = yield* command('build-arm64', { run: 'build', args: [tag], revision, tag, platform: 'linux/arm64' })

    if (built.status !== 'exited' || built.exitCode !== 0)
      return yield* new StepFailed({ step: 'build-arm64', reason: `The build ended ${built.status}` })

    return (yield* releaseBuild('after', { tag })).digests
  })
```

- Only a Runner that builds for that CPU architecture gets it: `linux/arm64` one on an arm64 machine, `linux/amd64` one on an x86_64 machine. Each Runner with Environments finds out as it starts whether Docker builds an image in one, and `kitman runner doctor` shows its architecture as `dockerBuild`, or why it gets no such build. While no online Runner has the architecture, the Run waits and says which one is missing.
- The Step names the `tag` and, as `revision`, the commit of its Release. Kitman refuses it before any Runner gets it when it has no Release of the tag, or when that Release's commit is another one or not known yet.
- The command reads its platform in `KITMAN_BUILD_PLATFORM`, as in `docker buildx build --platform "$KITMAN_BUILD_PLATFORM"`.
- The command pushes each image by digest, and writes the digests to the file `KITMAN_BUILD_DIGESTS` names: a JSON object from image name to digest, as in [the script below](#the-digests-of-a-build). A command that exits 0 and leaves no such file, or one Kitman cannot read, fails the Step, which says what is wrong with it.
- The command and its `platforms` come from the `kitman.config.ts` at the Step's `revision`, not from the base branch, so an older tag builds as it did then. A `platform` that file does not list fails the Step by name, and any command but `build` is refused one. The Run's constraints are still the base branch's, and the hosts it may reach are those the base branch lists, or the default branch for a build that pushes.
- Kitman keeps the digests on the tag's Release, for that platform, with the Run that built them. Two tags on one commit, such as `1.4.0-rc.1` and `1.4.0`, are built apart and keep their own. Kitman never overwrites the digests a platform has: a second build of it succeeds and changes nothing there.
- `releaseBuild` reads the platforms in the tag's own `kitman.config.ts`, the commit the tag names now, its Release, and the digests kept there. When that config does not evaluate, such as one written for an earlier SDK, `configError` says why and `platforms` is empty.
- The build pushes no change to the Run's branch.
- A build whose Runner stops ends `interrupted`, as any command does.

With `emulate: true` on the Step as well as on the `build`, an x86_64 Runner may take a `linux/arm64` build too. That is the only combination Kitman has found to work, so `linux/amd64` always waits for an x86_64 Runner. The Step fails when the `build` at its revision does not have `emulate: true`. An Environment does not emulate by itself, so the build's own command turns it on first:

```sh
docker run --rm --privileged --pid=host alpine \
  nsenter -t 1 -m -- mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc
docker run --rm --privileged tonistiigi/binfmt --install arm64
```

An emulated build is slow. Kitman's own images needed 8 GB of memory and more than 20 GB of disk.

### The digests of a build

Docker's default builder does not push by digest, so a build for one platform makes one that does:

```sh
docker buildx create --name digests --driver docker-container --use
docker buildx build --platform "$KITMAN_BUILD_PLATFORM" --metadata-file built.json \
  --output type=image,name=registry.example.com/acme/app,push-by-digest=true,name-canonical=true,push=true .
digest=$(sed -n 's/.*"containerimage.digest": "\([^"]*\)".*/\1/p' built.json)
printf '{"app":"%s"}' "$digest" >"$KITMAN_BUILD_DIGESTS"
```

The file is at most 256 KiB. The names are your own: a build of several images gives each one.

### Pushing the images

Name in `sandbox.registry` the [Registry Connection](/docs/cli) the build pushes with. The build can then `docker push` and `docker buildx build --push` with no login of its own:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  sandbox: { registry: 'images' },
  commands: { build: { command: 'scripts/build-images', platforms: ['linux/amd64'] } }
})
```

- The build pushes to one repository: the connection's path prefix. A connection without one is refused, so add it again with `--path-prefix`.
- Only merged code pushes. The build runs at a commit the default branch holds, with that branch's command line, or for one `platform` with the command line of its own commit, and is refused at any other commit, for a connection that branch does not name, or with an `env` its Step sets; use `args`. So a Loop cannot push a preview image of a change under review.
- The credential never enters the Environment. Docker's config there holds a reference that works only for that repository's paths at that registry. The Runner's Egress swaps it for a short-lived token of the registry, and refuses it anywhere else, for another repository and for a request for another token.
- Only the build gets the reference: no agent Step, check or other command does.
- The registry's host is allowed without listing it. One at a private address still needs its entry in `sandbox.network`.
- The Step's result lists each manifest the registry took, in `images`, with its repository, tag and digest. A build that runs past its limit has no result, so its failure names them.

Some builds do not work this way:

- A tool must read `registrytoken` from Docker's config, as Docker and Buildx do. One that only logs in with a user name and a password cannot push.
- The build cannot pull from another repository of the same registry host. With a connection for Docker Hub, take base images from another registry.
- A registry that takes uploads at an address outside the repository's own paths is refused there.
- A `build` with `platforms` cannot name further `repositories`.

## A change to the repository's gate

No agent approves a ChangeRequest that changes a repository's `kitman.config.ts`, an `extends` pin in it, or a file any repository config on the target branch extends or imports, because those files decide the repository's checks, their Secrets and its network. Kitman refuses such an approval from any Run, in full auto too, and carries only a person's approval across a base sync onto such a change; Conductor stops as `needs_you` with that reason, so a person approves and merges it. Kitman refuses too when it cannot read enough to tell: the forge cannot list the change's or the repository's files, or the configs use more than 256 files. Review names each changed task-runner or toolchain file, such as `mise.toml`, a `justfile`, a `Makefile`, a package.json's `scripts` or `.devcontainer/`, in a finding starting `Gate change:`.

## Backporting a merged change

The software-engineering Kit's Backport Loop moves a merged ChangeRequest's change to another branch, such as a fix on the default branch that `release/1.x` needs too. From a checkout of the repository:

```sh
kitman run start backport !123 --input branch=release/1.x
```

The Run starts from `release/1.x` and cherry-picks the change of `!123`. A change that applies cleanly starts no agent; one that conflicts has an agent settle the files. It verifies the result and opens a ChangeRequest into `release/1.x` that names the original and is linked to the original's Tasks. Conductor then reviews and lands it like any other ChangeRequest: in a gated Team a person merges it, and in full auto Conductor merges it once it is approved and green. When `release/1.x` already has the change, the Run ends as nothing to do. When the agent cannot settle a conflict, it ends as a conflict and opens nothing. A ChangeRequest that is not merged, or that a Revert took back out, is not backported.

After each merge, Conductor offers a Backport for each other live branch of the repository. A live branch is the target branch of an open Mission or Milestone with your Team's Tasks in the repository, or a branch other than the default one that a Release was cut from since it last merged into the branch the change merged into. A merge into a Mission's or Milestone's branch, or into a branch with an open ChangeRequest of its own, offers none: that branch's own merge does. Branches of private Missions and Teams you cannot see are left out. Each offer is an action on the Conductor Run, **Backport to release/1.x**, and none starts unless you take it. To backport to a branch on every merge, set Conductor's `backportTo` for your Team:

```sh
kitman loop input conductor --team KIT 'backportTo=["release/1.x"]'
```

Conductor then starts a Backport for each live branch the list names, and still offers the others. In a gated Team each one stops as ready once it is approved and green, so Conductor does not wait for its merge, and a person merges it afterwards; when Conductor was told to merge, it merges each backport too. A Backport's own Conductor offers no more backports.

## Reverting a merged change

A branch is released as a whole, so one Task that turns out wrong holds back everything else on it. The Revert Loop takes that Task's merged ChangeRequest back out of the branch it merged into, without reverting by hand. Start it from a terminal in the repository, with the ChangeRequest's number and, after it, why:

```sh
kitman run start revert !123 "it locks people out of sign-in"
```

or with **Revert** beside a merged change under "Where it is" on the Task page, which asks why before it starts and is offered on a Task of the change's own Team. The Run starts from the branch the ChangeRequest merged into and works for no Task. A change already in a full version can still be reverted; the Run, its Questions and the revert's ChangeRequest say which version shipped it.

The Runner reverts the change as one commit. Where later changes conflict with it, the agent settles what it can and names the later ChangeRequests that changed those files; the Run then asks before it goes on, and with no default it waits for a person, in full auto too. Files the agent could not settle end the Run with the branch as it was, naming them, and it asks a person to revert by hand. Verified, the revert opens as a ChangeRequest titled `Revert !123 <title>`, which names the original but none of its Task keys, and Conductor reviews and lands it. Merged later by a person instead, it counts the same.

Once it lands, each Task the original delivers moves back to its Team's first started state, with a note on the Task saying which ChangeRequest reverted it, why, and who asked. Its Milestone and Mission are open again, so they record no `release.due` until they close again, and then release again: under the `mission-version` Version Scheme, once the Mission's close was released, as the next patch version. The original shows as taken out by a revert on the Task, and the Releases that contain it say it was reverted, and in which later Release.

## Agents and effort

Kitman ships the Agents `implementer`, `planned-implementer`, `reviewer`, `plan-reviewer`, `planner`, `releaser`, `investigator` and `judge`. The `reviewer` runs on Pi with GPT-6.2 Sol, then Claude Opus at `medium` effort; the `plan-reviewer` runs on the same, with Opus at `high` effort; the `planner` runs on Claude Opus at `high` effort; and the `implementer` runs on Claude alone, waiting out a known quota reset rather than falling back to Pi. The `planned-implementer` extends `implementer` at `low` effort: Build runs it for the first implementation of a Task that plan review passed, and `implementer` at `medium` for everything else. The implementers and the others name no model, so a Step runs on whatever model the Runner's harness is logged in to. A Workspace or Team overrides one, such as its harness, model or effort, by declaring an Agent of the same id that extends it, in a Kit it deploys. Each declaration is a layer over the Agent it extends:

```ts
import { defineKit } from '@kitman-sh/sdk/loop'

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
import { defineKit } from '@kitman-sh/sdk/loop'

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

A Step launches the first choice the claiming Runner offers, and the Run page's Step view shows the choices it skipped and why. A Step that ran on a later choice than its first is marked on the Run page and in `kitman run show` with the Harness and model it ran on and why its first choice was passed over. The mark follows the latest attempt whose Harness started, which its Runner shows by reporting what the Harness spent or its agent by submitting an Output. A claim alone does not move it: a retry on the first choice clears it once its Harness starts, and an attempt given back before its Harness started, one whose Harness failed to start, and a base sync the Runner found up to date ran no agent and are not marked. A fallback with no effort runs at the Agent's effort, and one with no model runs on the Harness's own model. An Agent that extends another inherits its fallbacks; naming `fallbacks` replaces them, and `fallbacks: []` clears them. `fallbacks` are Kit candidates that an Agent Rule setting `candidates` can replace, and `defineKit` overrides still work as the Kit layer before Workspace and Team Agent Rules. See [Choose and measure models: Override](/docs/choose-and-measure-models/override) to override Agents with Model Profiles and unconditional Agent Rules, and [Choose and measure models: See](/docs/choose-and-measure-models/see) to inspect Choice Records, **Why this model**, Review finding fates, and Agent performance reports.

Effort (`low`, `medium`, `high` or `xhigh`) is recorded on each StepAttempt. `kitman agent list --team <team>` shows each Agent merged as that Team's Runs resolve it, with the layer each field came from, so a Team Kit's override reads `claude (team)`. Without `--team` it uses the active Team, or only the workspace layer when there is none, and its first line says which.
