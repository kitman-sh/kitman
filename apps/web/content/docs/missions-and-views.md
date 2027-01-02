---
title: Missions and Saved Views
description: Plan cross-Team work in Missions with Milestones, and save the ways you look at Tasks.
---

# Missions and Saved Views

## Missions

A Mission is a deliverable that spans Teams, such as a launch or a migration. Find them under **Workspace → Missions**. Anyone in the Workspace can create, edit or delete one.

A Mission has a name, a description, a lead, a status (planned, active, paused, completed or canceled) and a target date. Inside it, ordered Milestones mark the stages toward the deliverable, each with an optional target date.

Put a Task into a Mission, and into one of its Milestones, from the Task's properties. Its progress is worked out from its Tasks' states: completed Tasks over all Tasks, leaving out canceled and duplicate ones. The Mission shows it overall, per Milestone and per Team, so nobody updates progress by hand.

Every read of a Mission gives its status in `projectedStatus`, with `since`, when it became that, or `null` when Kitman does not know. A planned, paused, completed or canceled Mission reads as that. An active one reads:

- **No Tasks yet** while it holds none.
- **Ready to complete** once a Mission with a gate Task is done, as completing it checks, or once every Task of one without is closed, each completed Task's changes in a full version. `action` then offers to complete it.
- **On track**, **At risk** or **Off track** as its latest Update says, otherwise, or **No update** before its first. `reason` counts its Tasks done and those waiting for a Release.

`kitman mission show <mission> --json` and Code Mode's `missions.list`, `missions.get`, `visions.list` and `visions.get` read the same.

Deleting a Milestone or a Mission takes its Tasks out of it; the Tasks stay.

A Mission's name never states a version. A Mission planned for a release keeps its planned version apart from its name, a full semver version such as `0.11.0` that its lead or a Workspace admin sets with `kitman mission update <mission> --planned-version 0.11.0`; Release reads it, as [when a Mission releases](#when-a-mission-releases) describes.

A Vision is an outcome your work should make hold for the people it serves, such as a goal for a quarter. Find them under **Workspace → Visions**. It groups the Missions that achieve it, and each Mission serves at most one Vision. Its measures show whether it holds: `kitman vision measure list|add|record` reads, adds and records them, and Code Mode's `visions.measures.*` does the same. Only its owner or a Workspace admin adds, changes or removes a measure, themselves or [through their own agent](/docs/reference/mcp#what-it-may-decide-for-you). A [PM](#a-visions-or-a-missions-pm) can drive a Vision's Missions, or a Mission that serves no Vision, for you.

### Coming from Linear

Kitman's words for Linear's:

- **Projects became Missions.** A Linear Project is a Kitman Mission: a deliverable with a lead, a status, a target date and Milestones, whose Tasks may come from any Team. A Project Update is a Mission Update.
- **Initiatives became Visions.** A Linear Initiative is a Kitman Vision, which groups the Missions that achieve it. Its measures say whether it holds.
- **A Mission serves at most one Vision.** Where a Linear Project could sit in several Initiatives, a Mission sits in one or none.
- **A Mission's version is its planned version, not its name.** Do not name a Mission `0.11.0`: set its planned version, and name it for what it delivers.

### A Vision's or a Mission's PM

A PM is the Agent that drives a Vision, or a Mission that serves no Vision, to done for the person who turned it on. Turn it on with `kitman pm on <vision|mission>`, and off with `kitman pm off <vision|mission>`:

```sh
kitman pm on Growth      # starts one PM Run, owned by you
kitman pm show Growth    # its state, spend and actions
kitman pm shape Growth   # asks an active Vision's PM to propose Missions
kitman pm off Growth     # ends its PM Run and the Child Runs driving its Missions, as abandoned
```

Only a person turns a PM on or off, themselves or [through their own agent](/docs/reference/mcp#what-it-may-decide-for-you): a Vision's owner, a Mission's lead, or a Workspace admin, and only on a Vision or Mission they can see. A private one is hidden even from a Workspace admin who is not its member, so they cannot act on it. Every other agent is refused: one in a Run's Step, a PM, a Loop or an autonomous one. The person who turns it on owns its PM Run and is its Delivery Owner, and the PM acts with their authority and none that only a person holds. A Vision or Mission has one PM at a time, so turning on a second is refused with the PM Run it already has, and a completed or canceled one cannot have a PM.

`kitman pm shape <vision>` asks a Vision's PM to propose, ranked, the Missions it judges serve the Vision's measures. Its owner or a Workspace admin who can see the Vision asks, themselves or through their own agent, and a paused PM reads the ask once it resumes. The PM also tries to shape when it starts, when the Vision becomes active, when one of its Missions completes, and when a measure moves away from its target and ends off target, including a move that crosses the target. It proposes only while the Vision is active: `shape` on a planned Vision is accepted, but its PM proposes nothing until the Vision is active. Each proposal waits for a person to accept it, themselves or through their own agent, before its Mission is planned.

When the Plan Run of a Mission you accepted fails because its Runner stopped, or because its plan review did not converge, the PM plans it again itself and asks nobody. `kitman pm show` lists the new Plan Run as a `planned_again` action, with the failure it answers. It asks the Mission's lead whether to plan it again, and says why it failed, once a Plan Run fails for the same cause as one before it with no fewer concerns open, and at once after any other failure, such as Plan refusing its Input. A PM turned on again also asks before it plans again after the failure of a Plan Run an earlier PM started, as the lead may have decided to plan the Mission themselves.

Plan keeps its plan and the concerns still open on it as it goes, so planning again goes on from the last plan kept, by the failed Plan Run or by the one it went on from, whatever made it fail. It files nothing before plan review holds no concern. When no plan was kept it starts over from the accepted Proposal. The Question says which, or that the PM may not read what was kept. Neither the action nor the Question repeats the failure's summary or the concerns, as the lead may not see the Plan's Team: whoever can read the Plan Run finds them there.

`kitman pm show <vision|mission>` is for anyone who can see the Vision or Mission; [reading what a PM did](#reading-what-a-pm-did) says what it shows. Add `--json` to any of them for the data.

The matching Code Mode operations are `visions.pm.start`, `visions.pm.stop`, `visions.pm.show` and `visions.pm.shape` for a Vision, and `missions.pm.start`, `missions.pm.stop` and `missions.pm.show` for a Mission. `start` takes an optional `idempotencyKey`, so a retry returns the PM Run the first one started. From an agent session, such as `kitman mcp`, `start`, `stop` and `shape` take `personsWords`: what you said in that conversation that decided it. Without it they are refused. In a talk-to-pm conversation, `visions.pm.shape` asks that conversation's own Vision's PM without it, and the rest are refused.

#### What a PM drives

The PM sees and acts as its Delivery Owner, the person who turned it on. It drives only the Missions they can see: a private Mission they are not a member of is left out, and stays out when it becomes active later.

A Vision's PM is one PM Run for the Vision. It starts one Child Run for each of the Vision's active Missions it can see, and one for each Mission that later becomes active, or joins the Vision already active. A Mission in a Vision has no PM of its own: `kitman pm on` refuses it and names its Vision, whose PM drives it, and `kitman pm show` on it shows its Vision's PM.

A Mission's PM is for a Mission that serves no Vision: one PM Run that drives the Mission as one Child Run, and ends once the Mission completes or is canceled.

Each Child Run follows its Mission's status: pausing the Mission pauses it, resuming the Mission resumes it, and canceling the Mission, or moving it out of the Vision, stops it. Pausing the Vision or Mission the PM was turned on for pauses the PM itself, and completing or canceling it ends the PM.

When a Child Run fails, the PM starts another for the same Mission, which reads on from the last Event the failed one dealt with. When that one fails the same way without getting any further, or a third one in a row gets no further, the PM stops starting it and asks its person once, with the cause: wait for a new version, or start it again now. It starts it again by itself once a newer version of `pm-mission` is released, which it looks for every 30 minutes, and then withdraws its Question. When Kitman refuses to start that version, it records `child_not_started` with why, and waits for the next one. A Child Run that ended because its Mission completed or was canceled, or that a person canceled, is not started again. A Question that went to a person while the Mission had no running PM, and is still open, gets the PM's turn once it has one again.

A PM keeps up with its Kit without being turned off and on. When a release changes the `pm` or `pm-mission` Loop, the PM Run or Child Run running it moves to the new version at its next turn, the next time an Event wakes it, such as a Question asked in its Mission. It keeps its Run, the Steps it already took and its actions, and records a `loop_moved` action. A Run waits for its next turn while a Runner is in the middle of one, and one on a dev version stays on it.

A Child Run keeps its Mission's work moving, as far as its Delivery Owner may: it retries a failed Build once, unless only a person can resolve why it failed, and records `handed_on` with the reason that a Task whose Build fails again needs [diagnosis](#when-a-task-does-not-converge), except that a Build failing again on its infrastructure, such as herdr-core refusing its pane, is retried again up to its third attempt; when the landing of a Task stops, because a Build, Conductor or Land ended partial or a Conductor or Land failed, it [picks the next move itself](#when-a-landing-stops); when a Run of another Loop, such as a Review, ends partial, it asks a person; once the Task of a partial Run is Done or canceled, it asks and starts nothing, and records `not_needed` with why, as the PM Run does for a Run its Runner's host stopped, and an answer a person gives after that is recorded and not carried out; it tries to move the Mission's gate Task to pickup once it is ready, and records the reason as `gate_not_started` when Kitman refuses; once every Task of a Mission with its own target branch is done, it starts one Land of that branch into the branch it delivers into, in each repository where the Tasks' work merged into it, directly or through a Milestone's branch, and it is not already the default branch, and records `land_started`, saying it starts no Release when the release trigger there, its Mission's, the Team's of the Task merged there last or its Workspace's, is manual; a held ChangeRequest from the branch that no Land is working does not stop it, as the Land continues on it, in the Team that holds it, and merges it; when that Team is one its Delivery Owner cannot see, the Land ends partial and the Child Run asks a person; it records `land_not_started` instead, with why, where an unfinished Land of the branch its Delivery Owner may see already delivers it, whoever started that, when Kitman refuses the Land, or when Kitman knows no repository its Delivery Owner may see where the work merged; and it checks the Releases and Deploys of the Mission's work its Delivery Owner can see. A Release of a Task in a private Team they are not in stays hidden from it.

#### When a landing stops

When the Run that lands a Task's work stops short, the PM's agent reads why and picks the next move. It records the move with the cause it acted on, and asks nobody:

- **Again**: it starts a new Conductor on the ChangeRequest with a steer, such as only signing off one commit, and records `conductor_started`.
- **Fresh merge**: it does the same, but the Conductor merges the base branch in before anything else.
- **Rebuild**: it builds the whole Task once more, once ever, and records `narrowed`. When that build does not land either, it takes the Task over or parks it, as for [a Task that does not converge](#when-a-task-does-not-converge).
- **Wait**: the cause is outside the Task's own code. It records `waiting` with what it waits for: a Runner on a newer Kitman, as for a `kitman.config.ts` key the Runner does not know, another Task to be Done, or the base branch to move. It looks again every hour, and at once when that Task changes state, and tries again only when the cause is gone, from a fresh merge when it waited for a Task or the base branch. It waits until every Runner online for the Task's Team runs the version that knows the key, or, when it cannot tell which that is, a version newer than any ran when it began. It parks the Task instead when it cannot read what it would wait for, when the other Task is canceled, parked or waits for this one, and after a week.
- **Park**: it moves the Task to Backlog with a note that says what is needed, and records `parked`.

It never makes the same move twice for the same cause while the ChangeRequest's head and its base branch are unchanged, and a fresh merge with nothing to merge in counts as trying again: it parks the Task instead. A head it cannot read counts as unchanged. Several stopped Runs of one Task count as one, and it follows the latest. A Task that is Done or canceled needs nothing, and it records `not_needed`.

It asks a person only when the next move cannot be undone, such as a merge it may not make, changes the agreed scope, or spends beyond what it may. The Question names that one decision, and you agree to it or choose **Park it**. Only a person, not an agent, can answer one about a merge or a change of scope. Once you agree, the PM carries it out: Conductor merges the ChangeRequest and head you were asked about, or a head its own catch-up pushed from it; the PM drops the criteria the Question lists from the Task; or the landing goes on as the Question says. It parks the Task when nobody answers, and asks for no merge while it cannot read the ChangeRequest's head. A Run of the Task that stops while a Question about it is open is followed once that Question is settled.

When Kitman refuses to park the Task, the PM asks how the work should go on.

When the Task's Team is private and someone who can read the PM's Run is not in it, no agent reads why. The PM starts one Conductor, and parks the Task when that stops too. A PM that is turned off and on again does not remember what it waited for: start a Conductor on the ChangeRequest yourself once the cause is gone.

#### Who releases and deploys

A Team that delivers in full auto is asked nothing about most releases, whatever its release trigger: approving a release, releasing a merge and going on to the next Deploy Target take their full-auto answer at once, before the PM has a turn. So a `manual` trigger keeps Kitman from starting a release by itself, but does not make a started one wait for a person; `gated` delivery does. In such a Team the PM mostly decides what follows a failed deploy, which has no full-auto answer.

Whether the PM decides a release Question it does get follows the settings of the work, read again right before it answers:

| Delivery of the Team | Release trigger that applies | Approving a release, releasing a merge, going on to the next Deploy Target, and what follows a failed deploy |
| -------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `auto`               | any but `manual`             | The PM decides, production included                                                                          |
| `auto`               | `manual`                     | A person decides                                                                                             |
| `gated`              | any                          | A person decides                                                                                             |

A Question about a deploy that would take live work away from its target is always a person's to decide, as is every Question of a rollback. So is a release whose settings Kitman cannot read. A release that ships the work of several Teams, in one repository or several together, is the PM's only when it is for all of those Teams, also one whose Tasks the release does not show. The reason the PM records names the setting that decided. Merging into the default branch stays a person's to decide, unless the Mission has a delivery grant.

Where a person decides by these settings, the Mission's delivery grant lets the PM decide up to its ceiling:

| Grant up to | What the PM decides                                                                                         |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `merge`     | Merging a ChangeRequest, into the default branch too                                                        |
| `tag`       | That, approving a release and releasing a merge                                                             |
| `deploy`    | That, and going on to the next Deploy Target when the grant names it; for any other target a person decides |

Under a `manual` release trigger nothing else starts a release, so with a grant up to `tag` or `deploy` the PM starts one itself each time a Conductor merges the Mission's work into the default branch, at that merge and once for each. It starts none for a merge a release already holds, and records `release_started`, or `release_not_started` with why when Kitman refuses it. How far that release deploys follows the grant and the order of the repository's Deploy Targets:

- Up to `tag`, it publishes and deploys nothing.
- Up to `deploy`, it deploys through the targets in order, as far as the grant names each one. With no order set, it deploys to the one target the grant names.
- When the grant leaves out the first target, or names several and the repository sets no order, or Kitman cannot tell the PM the repository's order, it publishes and deploys nothing, and the PM records why. Start the deploy yourself.

The grant ends with the Mission. A merge that itself completes the Mission, such as its gate Task's, can come too late for the PM to release it. Start that release yourself.

The PM reads the grant again right before it answers, so a Question goes to a person when the grant was ended or expired meanwhile. No grant covers a deploy that would take live work away, what follows a failed deploy, or a rollback. A merge of work with tests Kitman never ran is a person's to decide, with a grant or without.

#### When a Task does not converge

A PM diagnoses a Task whose Build fails again after its retry, or whose Run goes idle again after its recovery. Its pm agent reads the Task, its Runs and your standing orders, and each step below happens at most once for a Task, also when the PM restarts:

1. It narrows the Task: it may move some acceptance criteria to a new, related Task in the same Mission, and starts one Build of the rest, with purpose `pm:narrowed` and a steer. It records `narrowed`.
2. When that Build fails too, it takes over a Task a person created or is assigned to, with one Build as its own Child Run, purpose `pm:takeover`, and records `took_over`.
3. Any other Task, and one whose take-over fails, it parks: it moves it to Backlog with a note and the `Parked by PM` Label, and records `parked`. It leaves a parked Task alone until someone moves it out of Backlog, which removes the Label.

It parks a Task at once when nothing it can build would help, or when Kitman itself looks at fault, naming the Runs that show it.

It asks the Mission's lead instead when the decision is theirs, with a recommendation and why. Dropping an acceptance criterion, or splitting off work the Mission leaves out of scope, changes the Mission's scope, so only a person answers that. The Task waits until the Question settles, and is parked when it is canceled or settles with nobody answering. A standing order such as "never park Tasks labelled release-blocker" makes a diagnosis ask, or narrow a Task it has not narrowed before, instead of parking. It does not hold back step 3, which diagnoses nothing.

A diagnosis may also return a lesson: one thing later work on the Mission, or its Vision, should know. The PM proposes it as Memory, records `lesson_proposed` with the Memory's id, and whoever reviews that Memory accepts or rejects it, as with any [standing order](#standing-orders) an agent proposes. A lesson about the Vision is proposed about the Mission instead when someone who sees the Vision may not read the Mission or the PM's Run. While the same lesson still waits for review it proposes nothing and records `lesson_already_proposed`; when Kitman refuses it, as for a Vision the Mission does not serve, it records `lesson_not_proposed`.

For a fault of Kitman's, the PM first files a blocker Task in the Mission's Backlog, `Kitman bug: <error class>`, that blocks the Task it parks, and records `blocker_filed`. Later Tasks parked by the same fault are blocked by the same one. Its note holds the evidence and the cause the PM suspects, which is never sent; for a Task or Run that someone who can read the blocker may not see, it says only that they are withheld.

- When your Workspace lets its agents send Kitman bugs, the PM sends the evidence as Kitman Feedback and records `feedback_sent`.
- Otherwise it asks the Mission's lead to send it, recommending **Send**, and records `asked`. On **Don't send** nothing is sent, and the blocker and its Tasks stay until a person acts.
- When no Run it names ended failed, or your Kitman sends no Feedback, nothing is sent: the PM records `feedback_not_sent` with the reason, and the blocker's note says that it waits for a person.

Once the Kitman you run contains the fix, the blocker is completed and the PM moves each Task still parked behind it to its Team's pickup state, recording `rebuilt_after_fix`. Pickup then builds it. A Task someone already moved out of Backlog is left alone.

When a Task's Team is private and someone who can read the PM's Run is not in it, the PM shows nothing of the Task and does not diagnose it: it asks the lead whether to rebuild it, take it over or park it.

#### Standing orders

Steer a PM with standing orders: Memory about its Vision or Mission, such as work it must never touch.

To steer it now, send a steer to its PM Run or a Mission's Child Run from the Run page or with `runs.steer`. A steer to one waiting on Events starts its turn at once: its pm agent reads the steer, the Run records a `steered` action, and it then answers or hands on each Question in those Missions it has the first turn on, with the steer in front of it.

```sh
kitman memory add "Grow through referrals before paid ads" --vision Growth
kitman memory add "Ship behind a flag" --mission Launch
kitman memory list --vision Growth
```

A person who reviews that Vision's or Mission's Memory, and can see it, has theirs accepted at once:

- for a Vision, its owner or a Workspace admin;
- for a Mission, its lead, its Vision's owner, or a Workspace admin when the Mission has a lead;
- for a Mission with no lead, a Workspace admin only when its Vision's owner cannot review it, because the Mission serves no Vision, or its Vision's owner has left the Workspace or cannot see the Mission. Otherwise the Vision's owner reviews it, and an admin's standing order is proposed.

Anyone else's, and every agent's, the PM's own included, is proposed, and waits for one of those people to accept it with `kitman memory approve <memory>`. Code Mode's `memories.create` does the same. A proposal that says what an open one about the same Vision or Mission says, letter case and whitespace aside, stores nothing: it answers `already_proposed`, and tells nothing of the open one.

A Run in a Mission or Vision gets its accepted standing orders in its brief, under **Standing orders for** the Mission's name and then the Vision's, newest first. A proposed one is left out. So is one about a private Vision or Mission, unless everyone who may read the Run, and each Run above it, can see that Vision or Mission: a Run for a Task in a Team the whole Workspace sees gets none of a private Mission's standing orders, even when the person who started it is a member.

#### Taste Memories

Memory has a kind: a `rule`, which agents follow, or a `taste`, what people prefer in what people see or read. Memory is a rule unless it says otherwise, and only a rule is a standing order.

```sh
kitman memory propose "Plain words over icons" --scope-type workspace --scope-id <workspace> --kind taste
kitman memory list --kind taste
```

A PM Run and its Child Runs get the accepted Taste Memories of the Workspace, of their Mission and of its Vision in their brief, under **Taste Memories**, each with its id and what it is about. A proposed or rejected one is left out, and one about a private Vision or Mission follows the same rule as its standing orders.

#### Mission Updates and the PM

A Mission's PM drafts an Update when the Mission's health is no longer the one it last reported, when a Milestone closes, and when the Mission completes. It has no weekly or other fixed rhythm: with nothing to report, it drafts nothing. Its first Update for a Mission gives the health it starts from.

Kitman computes the health; no agent chooses it:

- **off track** once the target date has ended, in UTC, before the Mission completed;
- **at risk** while a Task carries the `Parked by PM` Label, or when the forecast reaches past the target date;
- **on track** otherwise.

The forecast gives each open Task the median time the Mission's completed Tasks took from their latest move into a pickup state to done. While none of them has, it goes by the Tasks completed in the open Tasks' Teams since the Mission became active; with none there either, or with no target date, there is no forecast. The PM also wakes when time alone would change the health, so a target date that passes in a quiet week is still reported. Setting, moving or clearing the target date wakes it too.

When the forecast first passes a target date, the PM asks the Mission's lead how to go on, once for that date, and recommends an answer:

- **Cut scope**: you cut Tasks from the Mission, and the forecast follows. The PM cuts none itself.
- **Keep going**: nothing changes.
- **Move the target date**: the PM sets the date in the option, or the later date you answer with instead, such as `2027-01-10`. It is offered only when the person who turned the PM on leads the Mission or administers the Workspace, since the PM acts as them, and only a person can answer that Question, not an agent. Otherwise the Question says so, and the lead can move the date on the Mission page.

If Kitman refuses to move the date, because that person no longer may or the date changed since the PM asked, the Run page and the Inbox item show **Not applied** with the reason. The PM does not ask about the same target date again, also after it restarts; a new target date it can ask about once. If the PM is turned off before anyone answers, its Question is canceled, and the next PM asks again.

The Update for a completed Mission ends with every Task of it: released, with its Release's tag; done, not released; done, release unknown, when Kitman cannot tell whether a Release has it; or not done, and why, such as canceled, duplicate or parked with the PM's note. A Task in a private Team that not everyone who may read the PM's Run can see is named by its id only, and a Release of such a Team by no tag. A long report drops titles, then lists the Tasks' keys by reason, and then shortens the notes; only with too many Tasks to name, around a thousand, does it count them instead. A note you send the PM's Run while it writes an Update waits for the PM. When Kitman cannot read the Mission or refuses the draft, the PM's Run page says the Update was not drafted and why, and the PM goes on.

You can also run the Mission Update Loop (`mission-update`) yourself. Start it for a Mission with `kitman run start mission-update --input missionId=<mission-id>`, or schedule it, say weekly, in a Team's own Kit. It reads the Mission's newest Runs and Task changes since its latest Update, tells its writer how many older ones it left out, and drafts the next one with the health computed the same way, or drafts nothing when nothing happened. Either draft reaches the Inbox of whoever comes first, among those who can see the Mission, of its lead, its Vision's owner and the person who started the Run. They post it as it is, edit its health or note first, or discard it; the posted Update shows who drafted it and who approved it. A newer draft from the same Run replaces one still waiting, and leaves drafts from other Runs as they are. `kitman mission updates <mission>` lists the posted Updates, and Code Mode's `missions.drafts`, `missions.postDraft` and `missions.discardDraft` name the draft operations. Posting or discarding a draft is a person's, so do it from the Inbox, not an agent session.

Separately, `kitman mission updates <mission> auto` lets drafts from the Mission's PM post without approval, and `approve` makes them wait again. It grants permission only: it starts no drafting, and covers only drafts from the Mission's current PM Run or the Child Run now driving it. Drafts from any other Run, the Mission Update Loop's included, still wait for a person. Only the Mission's lead, or a Workspace admin who can see it, sets it, in person. An Update posted under it shows the PM as its author, no approver, and the person who allowed it. The permission lapses when the Mission's lead changes, and turning it off leaves posted Updates as they are. The matching Code Mode operations are `missions.updates.autopost`, with `on: true` or `on: false`, and `missions.updates.autopostStatus`, which reads it; set it with the signed-in CLI, since an agent session is refused.

#### Reading what a PM did

`kitman pm show` prints the PM's state, the Loop versions of its Runs, its spend and its actions:

```text
PM of Vision Growth: running (Run run-pm-1)
Active Missions with no running PM:
  Stable API (mission-7): since 2026-12-10T09:12:00.000Z
Loop versions:
  PM Run run-pm-1: pm 1.0.0
  Child Run for Mission mission-1 run-child-1: pm-mission 1.0.0 (behind: 1.1.0 is released; it moves at its next turn)
Spend: 1,234,567 input, 2,000 output, 0 cached; incomplete: 1 Step attempt reported no tokens
Tasks released while a PM was on: 2
PM interruptions: 4 asked, 3 rated, 2 of 3 yours
Per released Task: 617,283 input, 1,000 output, 0 cached (incomplete)
Actions:
  2026-12-10T10:05:00.000Z  not_released  mission mission-1: PM could not release the Backlog of the Mission Search
    Open: kitman mission show mission-1
    Details: Its Team has no Ready state
More: repeat this command with --cursor next-page
```

- **State** is `off`, `running` or `paused`, with the PM Run when there is one.
- **Active Missions with no running PM** names each active Mission you can see that no Child Run drives, or only a paused one, while the PM is on, and since when. It is left out when every one has a PM. The web shows the same list.
- **Loop versions** lists the PM Run and the Child Runs driving the Missions you can see, each with the version of its Loop it runs. One whose Loop has a newer release is marked behind, with that release's version, until its next turn moves it. One that cannot move yet says why: this server cannot run the release yet, or the release needs a capability its PM Run was not granted, so it moves once the PM Run does.
- **Spend** is the tokens of its PM Runs and of the Child Runs driving the Missions you can see. It is incomplete when an agent Step attempt of those Runs ended without reporting its tokens, and says how many.
- **PM interruptions** counts the Questions its PM Runs and their Child Runs asked a person or handed on to one, how many of those were rated by the person who rates them, and how many that person rated theirs to decide. A Question an agent asks from a Step of one of those Runs counts too, and whoever answered it is the one who rates it; one that took its default at once, asking nobody, does not. Once such a Question is answered, the person who rates it sees **Was this yours to decide?** with **Yes** and **No** in the Inbox item and on the Run page, and can change their answer; `questions.rate` does the same in Code Mode. A Question in a Run you cannot read, or about a Mission you cannot see, is left out.
- **Per released Task** divides that spend by the Tasks released into those Missions while a PM was on, or says `none yet`.
- **Actions** are what it did, newest first, from every PM Run it has had and their Child Runs: when, what kind, such as `child_started`, `child_failed`, `child_given_up`, `child_not_started`, `retried`, `handed_on`, `planned_again`, `update_drafted` or `gate_started`, what it acted on, and what happened in a sentence that names the work, with the PM's own words after it when it gave any. An `Open:` line gives the command that shows each Task, Run, Mission, Vision and Runner the sentence names, which the PM panel links to its page instead; one you cannot see gets neither. A `Details:` line under an action gives each raw text the sentence leaves out, such as why Kitman refused a release, how a Run ended or the recommendation handed to a person. An action recorded before Kitman kept typed facts shows its text as it was written. An action about a Mission you cannot see is left out. `--limit` sets how many, 50 by default, and `--cursor` reads the next page.

### When a Mission releases

By default Release runs after each merge. Under **Settings → Delivery and releases**, the Workspace sets when Release runs, and a Team can choose its own: on each merge, when a Milestone is done, when the Mission is done, once its line of merges drains, or only when a person, a Schedule or a Loop starts it. A Mission sets its own on its page, under **Release**, and otherwise inherits its Team's. A Conductor or Release Run can still override it for itself, for example to release a hotfix on merge.

When a Mission releases per Milestone, the last Task of each Milestone to finish starts one Release, and the Milestone that finishes the Mission starts the Release of its close. A Mission with no Milestones releases once, when it is done. A Task in the Mission and in no Milestone ships with the Release that finishes the Mission. When it releases per Mission, one Release runs once all its Tasks are done. Canceled and duplicate Tasks do not hold a Milestone or Mission open. Merges in between start no Release. A Task in no Mission has nothing to finish, so under either it releases on each merge, and its Run shows the trigger that was set, where that came from, and that it released on merge because its Task is in no Mission. The Release Run shows the Milestone or Mission that started it and the Tasks it ships, and every Conductor and Release Run shows the trigger it used and where that came from.

The trigger says only when Release runs. The version comes from Release's Version Scheme, its `scheme` Input, which a Team sets as an [Input Default](/docs/loop-operations#input-defaults). A Mission's name never states a version; its planned version does, and reading it is one scheme among several:

- `auto`, the default, uses the Mission's planned version when it has one, and semver from the repository's tags otherwise.
- `mission-version` takes the Mission's planned version, a full semver version such as `0.11.0` that its lead or a Workspace admin sets with `kitman mission update <mission> --planned-version 0.11.0`: each Milestone that does not finish the Mission cuts the next release candidate (`0.11.0-rc.1`, `0.11.0-rc.2`, ...), and the Mission's close cuts `0.11.0`. A Mission with no planned version, or one the Release's readers may not see, gets its version from the tags instead. It replaced `project-name`, which read the version from the start of the Mission's name and is now refused.
- `semver-tags` cuts the next version from the repository's tags, whatever the Mission plans, with release candidates only when a Team sets a `prerelease` such as `rc`.
- `calver` cuts a calendar version.

A Mission that releases on each merge, by its own setting or one it inherits, never cuts a version of its own: each merge ships under the next version tag, and the Mission's page says so under **Release**.

Each finished Milestone or Mission records a `release.due` Event for each repository its Tasks ship in. It says what finished: the Mission, the Milestone when one finished, `closesMission`, `reopened` when a revert reopened it after the Mission's close was released, the repository and the Tasks it ships. It names no version. Release's `milestone` When Clause starts on a Milestone that does not finish its Mission, and its `mission` When Clause on the close, so each `release.due` starts one Release. A Mission that [releases its repositories together](#releasing-a-missions-repositories-together) records one `release.due` for all of them instead, which starts one Release set. A Team sets what each does with an Input Default for that When Clause, such as `prerelease: rc` for a Milestone.

When merges come in bursts, choose **Once the line of merges drains** (`drain`), and one Release ships them all. Each merge into the default branch waits until no Run, such as a Conductor, is landing work there any more; then Release starts once for the repository, however many Missions and Teams the merges came from. If work keeps landing, it starts anyway once the first merge has waited two hours, or the time you set as **Longest a merge waits**. While a Release of the repository runs, later merges wait for it to end. A Conductor that waits for a person's review counts as landing work, so a Team whose ChangeRequests wait long for review sets a shorter time.

To release on a calendar, from one branch into another, or when a person decides, choose **When a person, a Schedule or a Loop starts it** (`manual`). Then nothing releases by itself: merges, even of a Task in no Mission, start no Release, and a finished Milestone or Mission starts none either. A Release you start with `kitman run start release`, a Schedule bound to Release, or another Loop that calls Release still runs.

From a terminal, `kitman release workspace [merge|milestone|mission|drain|manual]` or `kitman release team|mission <team|mission> [merge|milestone|mission|drain|manual|inherit]` reads or sets it, where `inherit` clears a Team's or Mission's own and `--max-wait <minutes>` sets how long a merge waits under `drain`; Code Mode's `workspaces.releaseTrigger`, `teams.releaseTrigger` and `missions.releaseTrigger` do the same.

### Where a Mission's work is, and Release now

A Mission's page, under **Release**, shows **Where its work is** for each repository its Tasks work in that you may read:

- the branch its Releases tag: its [target branch](#the-branch-a-missions-a-milestones-or-a-tasks-work-merges-into), else the default branch;
- the open ChangeRequest that delivers its target branch into the default branch, and whether it is level with it, behind it, in conflict with it, or not yet compared, as the forge's Events last told Kitman. Kitman reads no forge on a clock for this;
- how up to date its own branch, its Milestones' and its open epics' are, and which waits for a person;
- its Tasks whose merges Kitman recorded on that branch, directly or through an epic's or a Milestone's branch delivered into it, that no full Release contains yet, with their ChangeRequests;
- its Releases: those that contain its Tasks' ChangeRequests or that its Release Runs cut, newest first, at most 20;
- its latest Release Run, whether it failed, and the tag it published;
- the Input Defaults the Mission's close takes there, in the Team it would release in, for each of Release's When Clauses it starts, each with the layer it comes from.

A Mission with no target branch shows the same on the default branch. A target branch that is the default branch needs nothing to deliver it. A repository you may not read is left out, with its branches and ChangeRequests, and so is a Task or ChangeRequest of a Team you may not see.

**Release now** starts a Release by hand, whatever the Mission's release trigger and whether or not it is done. Pick what it acts as: **The Mission's close**, which cuts the Mission's version, or the next free patch once a full Release of it is out, or a Milestone's close, which cuts the next release candidate of it. The Run starts as the When Clause that such a close's `release.due` Event matches and its Team has on, of the Loop with the `release` role there, so it takes that clause's Input Defaults; where more than one applies, pick one. That Loop is Release, or a Loop of another id the Team deploys with the `release` role. When the close would start two such Loops, each with a When Clause the Team has on, Release now and the close itself start neither and name both, and the page names them under **Where its work is**: turn one's When Clause off for the Team, or remove it, to keep one. It ships the Tasks whose merges Kitman recorded on the branch it tags: a Task marked Done with nothing merged ships nothing. Before it starts, it shows, per repository, the tag it cuts, the branch it gates and tags and the one that delivers into, whether it merges a ChangeRequest first or tags what already merged, the Tasks it ships, the Deploy Target it deploys to, and where each Input field came from; **Start Release** starts exactly that plan, and refuses if anything in it changed since, so preview it again. When the latest Release of the same close in a repository published its tag and failed after it, as a failed deploy does, Release now deploys that tag again and cuts no second version; a Release that published nothing starts again. While a Release of it still runs, it starts none there. This is also how a Mission that will never close gets its work out. A Release started by hand does not count as the close's own: when the Milestone or Mission does close under its trigger, that still starts its Release.

From a terminal, `kitman mission show <mission>` shows the same, and `kitman mission release <mission> [--milestone <milestone>] [--repository <repository>] [--when <clause>]` shows what Release now would do; add `--yes` to start that plan. `--json` prints the data. Code Mode's `missions.get` gives the same per repository in `repositories`; `missions.release` with `preview: true` says what it would do and returns its `plan`, and called again with `confirm` set to that plan it starts it.

[Release Flows](/docs/release-flows) shows the common flows built from these settings, such as a release branch per Mission or git-flow, and how to compose your own.

### Releasing a Mission's repositories together

A Mission whose Tasks work in several repositories releases each one by itself: each repository gets its own Release, which gates, tags and deploys whatever the others do. To release them as one, set the Release set Loop's `together` Input Default on the Mission:

```sh
kitman loop input release-set --mission 'Release flows' together=true
```

Then, when a Milestone or the Mission closes under its release trigger, Kitman records one `release.due` for all its repositories, in place of one each, and it starts Release set (`release-set`) instead of a Release per repository. Release set starts each repository's Release, which gates, cuts the version and drafts the notes, and tags nothing. Once every one has drafted, it asks one Question with every repository's notes; a full-auto Team is asked nothing. Only when every gate passed and the Question is approved does each Release go on to tag and deploy, one repository at a time, proving its revision again first. The set runs in a gated Team when any Team that shipped its work is gated, so that Team's repository still waits for a person. Each repository's Release takes the Mission's Release Input Defaults, as it would alone. Set `order` to the repositories in the order they should tag and deploy, by name, such as `acme/api`, or by RepoBinding id: `kitman loop input release-set --mission 'Release flows' 'order=["acme/api","acme/web"]'`. Those it leaves out follow in the order Kitman gives them. Set `together` on the Workspace to release every Mission so; a Mission's own `together=false` keeps it releasing per repository.

What this promises: no repository is tagged while another repository's gate fails, nor before the one Question is approved. A rejected Question tags nothing anywhere.

What it does not promise: tags across repositories are never atomic. Each repository tags and deploys in turn, so a failure after the first tag, such as the second repository's deploy failing, undoes nothing: the repositories before it stay released. Release set stops there and starts no later repository, and the Run says exactly which repositories tagged and deployed, which tagged and did not deploy, and which were not tagged. A Release that fails outright, rather than ending with a status, is shown as one that may have tagged, since it may have failed after its tag. Without `together`, each repository releases by itself, as before.

### Where a Mission's work lands

By default every Task's ChangeRequest targets the repository's default branch, or the target branch its Task, Milestone or Mission names. Under **Settings → Delivery and releases**, the Workspace sets where delivery lands, and a Team can choose its own; a Mission sets its own on its page, under **Delivery**, and otherwise inherits its Team's. On an epic branch, each sub-task's Build branches from its epic's branch (`feature/KIT-1` by default) on a branch of its own (`feature/KIT-1-KIT-2`), its ChangeRequest targets the epic branch, and Conductor merges it there and keeps the epic branch up to date with the default branch. A sub-task lands where its epic does, by its epic's Mission and Team rather than its own, including a Task moved under the epic after it was made; a Task moved out of an epic lands by its own Mission or Team again. Once every sub-task is done, the epic's ChangeRequest to the default branch opens, and Release runs only after it merges. A Build, Review, Conductor or Release Run can override it for itself with `deliveryTarget: default_branch`, for example to ship a hotfix from a sub-task straight to the default branch. Every such Run shows where it landed and where that came from.

From a terminal, `kitman land workspace [default|epic]` or `kitman land team|mission <team|mission> [default|epic|inherit]` reads or sets it, where `inherit` clears a Team's or Mission's own; Code Mode's `workspaces.deliveryTarget`, `teams.deliveryTarget` and `missions.deliveryTarget` do the same.

### The branch a Mission's, a Milestone's or a Task's work merges into

A Mission can name a target branch, such as `release/next`, to keep its work off the default branch. It is one name, used in each repository the Mission's Tasks work in. Set it on the Mission's page under **Release**, or under **Settings → Delivery and releases**; leave it empty to merge into each repository's default branch.

Two finer layers sit under it, for a Team that branches per Milestone and for a fix that must go to a maintenance line:

- **A Milestone** can name its own, such as `release/next-m1`, while you edit it on its Mission's page. Its Tasks that name none use it. It is made from, and delivers into, its Mission's target branch, or the default branch when the Mission names none.
- **A Task** can name its own, such as `release/1.x`, under **Target branch** in its properties. It builds against that branch whatever its Milestone and Mission say, and a sub-task builds against it whatever its epic says too; an epic Task's own branch is the one its epic branch is made from and delivers into. It is a destination: Kitman delivers it nowhere further. When it is missing, Kitman makes it from the Milestone's or Mission's branch, or from the default branch.

Each layer's branch is made from, and delivers into, the next layer's: a Milestone's into its Mission's, and a Mission's into the repository's default branch. A merge into any of a Task's layers lands the Task.

A Run starts from, and its ChangeRequest targets, the first branch named in this order:

1. The Run's own `branch`, as a launch from a checkout gives it.
2. The target of the ChangeRequest the Run continues or reads.
3. Its epic's branch, when its Task lands on an epic branch and is a sub-task that names no target branch of its own, or the epic Task itself.
4. The Task's own target branch.
5. Its Milestone's target branch.
6. Its Mission's target branch.
7. The repository's default branch.

Layers 4 to 6 do not apply when the Run's own delivery target is the default branch, as for a hotfix, or when the repository is a plain git remote, where Kitman cannot make branches.

When the target branch does not exist yet, Kitman makes it from the next layer's before the Run's first Step, making that one first when it is missing too. An epic branch is made from its epic Task's target branch. Conductor merges each ChangeRequest into its own target, so a Build on a Milestone's Task opens its ChangeRequest against the Milestone's branch and Conductor merges it there. Plan's integration branch starts from the target branch and delivers to it, in each repository its tickets work in. A Plan started for a Mission uses the Mission's, also with no Task; when something above it in this list wins, or the repository is a plain git remote, where Kitman makes no branches, the Run page says why. A Milestone's Release gates and tags the Milestone's branch when it names one; `release.due` carries it as `branch`, and the branch it delivers into as `base`. A Mission's Release, including the one its last Milestone's close cuts, gates and tags the Mission's branch. A Task whose own target branch is neither the branch a Release tags nor its Milestone's ships there, and is left out of that Release. When the last Milestone's Tasks in a repository all ship elsewhere, the Mission's close still releases there from its earlier Milestones' work. Every Run's page, and `kitman run show`, names its base branch and which of these layers it came from.

A Run given a Milestone's or a Mission's branch as its `branch` is told where that branch delivers, as the Input's `deliversInto`: a Milestone's branch into its Mission's, and a Mission's into the default branch. It is the field a landing Loop reads when it is given no `target`.

Setting or clearing a target branch, or moving a Task to another Milestone or Mission, moves no open ChangeRequest and no merged work: only Runs that start after it take the new branch.

From a terminal, `kitman release mission <mission> branch [<name>|none]`, `kitman release milestone <mission> <milestone> branch [<name>|none]` and `kitman release task <task> branch [<name>|none]` read, set or clear them. In Code Mode, `missions.targetBranch`, `missions.milestoneTargetBranch` and `tasks.targetBranch` do the same.

#### It stays up to date

Kitman takes the default branch into a Mission's branch every hour, while the Mission is active. It does the same for a Milestone's branch and an epic's, each from the branch it was made from. You set nothing up, and it needs no PM.

- **No conflict**: Kitman merges it, with no agent.
- **A conflict**: an agent settles it, your checks run, and it lands like any other change.
- **The agent can't settle it**: Kitman asks the Mission's lead, once. The Mission's page shows it until they merged it.

A Build that would start from a branch that is behind waits for this first. Its Task's Run says so. Turn on a PM, or make a Mission active again, and its branches are brought up to date before the next Build starts. The Mission's page shows how each branch stands.

### What each Release contains

Kitman keeps a record of each Release of a repository: its tag, version, whether it is a prerelease, the commit it tags, the branch it was cut from, the previous full version, its notes and the Run that cut it. A Run's `release` Step leaves one for each tag it cuts; one a person or another tool publishes on GitHub or GitLab is recorded from the forge's webhook. A tag with a prerelease part, such as `1.3.0-rc.1`, is a prerelease, and GitHub's release is marked one too; GitLab has no prereleases. A release marked a prerelease on GitHub is one whatever its tag, and so is one a Run's `release` Step cuts as a prerelease, on GitLab too. A full version never starts after a release Kitman had already recorded as a prerelease. One Kitman has no record of, such as one published before the repository was connected, or records only after the version that follows it, still counts as the previous full version where its tag is a full version's. A prerelease may start after another with a full version's tag, as where every release is marked one, and then contains only what came after it.

What a Release contains is read from the repository, never claimed: the ChangeRequests that merged as commits between the previous full version and its tag, by a merge commit, a squash or a rebase, and the Tasks linked to them. A ChangeRequest merged to a branch the tag does not reach is not in it. A prerelease also says what it adds to the previous prerelease of its version. Kitman reads this from the forge within a minute or two of the release, and until then shows it as not yet read; one the forge keeps refusing, or lists only some of the commits of, is shown as unreadable, with nothing in it. Each Release records a `release.published` Event once, with its repository as `owner/name`, tag, version, prerelease flag, revision, branch and previous tag, which a Loop's When Clause or `waitFor` can act on.

For GitLab, Kitman turns release events on in the project webhook it makes, including those it made before it kept Releases, through the connection that made the webhook. A GitHub App needs the **Release** event.

### The Releases page

**Releases** lists the repositories you may read; each has a page of its Releases, newest first, with **Show older Releases** below the first hundred. A prerelease is marked as one, and **Full versions only** leaves prereleases out. Each Release names its branch, revision and previous full version, and each Deploy Target it went to: since when the target runs it, or that its latest deploy of it failed or it no longer runs it. It opens to its ChangeRequests, their Tasks and its notes, with links to the Run that cut it and to its release on the forge.

**Merged, not released** lists the repository's default branch and each branch it has a Release from or merged ChangeRequests into, each with the newest Release cut from it and the merged ChangeRequests and Tasks no Release contains: what the next Release from there ships. A branch cut from another counts from its own Releases, not those of the branch it was cut from. It is read from Kitman's records of merges and Releases, not from the forge. A ChangeRequest merged before the repository's first recorded Release counts as released. So does one that merged before the branch's newest Release was published, while the forge has not said which commit the ChangeRequest merged as; and one that merged before a Release from the branch, or one its newest Release follows, was published where Kitman has not read that Release's contents. A full version Kitman never recorded counts the same, as published with the first Release that follows it. One that merged before such a Release from elsewhere, or before the repository's newest Release was published, while the forge has not said which commit it merged as, is still listed, and the branch says some may already be released. When a ChangeRequest merged is what its forge says, else when Kitman first saw it merged. Where the newest Release is in a Team you may not see, the branch says so without naming it.

**Compare** shows what one Release has that an earlier one lacks: the ChangeRequests and Tasks of the newer and the Releases it follows by previous full version, less those of the older. It opens on the newest Release and its previous full version; a link to a comparison keeps its Releases, however old. Where a Release between them is not read yet, or Kitman's records do not link the newer back to the older, it says some may be missing or extra.

From a terminal, `kitman release list [<repository>] [--no-prereleases]` lists them newest first with where each is deployed and what it contains, `--after` the older ones it names at the end, and with a repository, what each branch merged that no Release contains. `kitman release show <tag>`, or `kitman release show <repository> <tag>` where more than one repository has the tag, shows the same of one, and `--since <tag>` compares it with an earlier Release. `--json` prints the data the page reads. Code Mode's `releases.list`, `releases.get`, `releases.unreleased` and `releases.compare` read the same. A ChangeRequest, Task or repository you may not see is left out.

Every read of a Release gives its status in `projectedStatus`: **Deploy failed** while its latest Deploy to a target failed, otherwise **Latest** for the repository's newest Release and **Superseded** for the ones before it.

`kitman release status` lists every repository you may read with its latest Release, how many merged ChangeRequests wait for the next one, and the Missions whose Tasks they carry. A repository reads **Up to date**, **Changes waiting** or **Never released**. Where a Mission can be released, it prints the `kitman mission release` command that shows what [Release now](#where-a-missions-work-is-and-release-now) would do, for a repository's first Release too. Code Mode's `releases.statuses` reads the same.

### Where a Task's change is

A Task's page, under **Where it is**, lists each of its merged ChangeRequests with its repository: the branch it merged into; the prereleases that contain it, named as prereleases; the first full version that contains it; and the [Deploy Targets](#what-each-deploy-target-runs) that run it. Each Release links to its page on the forge. A Task's row in a list, its board card, its row on its Mission's page and its row among its parent's sub-tasks name the same for each change, with the repository and number when the Task has several.

- Until a full version contains a change, it says "merged to `<branch>`, not released", which on a Mission's or Milestone's own branch may stay so for weeks.
- It says "release not known" while a full version published since it merged may contain it and Kitman cannot tell: that version is [not yet read or unreadable](#what-each-release-contains), or Kitman has no record of it and knows it only as what a later Release starts after, or the forge has not said which commit the change merged as.
- A change a revert took out says so. It does not count as released, whatever version contained it before, and no Release cut after the revert counts as containing it. A Deploy Target on an earlier Release that contains it still runs it, and says so.
- A Deploy Target runs a change when the tag it runs is a Release that contains it, or comes after one that does. Kitman follows each Release back to the version it starts after, so a target that runs the change may be left out: where Kitman has no record of one of those versions, or you may not see it; where it does not know what one of them, or the Release the target runs, starts after, because that one is not yet read or was left unreadable first; where the Release that brought the change is [not yet read or unreadable](#what-each-release-contains), even for a target on a later one; where the forge has not said which commit the change merged as; and where the target's tag is no Release.

Code Mode's `teamTasks.get` gives the same in `delivery`, each change's targets in `deployTargets`. Its `status` is `unreleased` while one change is in no full version, else `unknown` while Kitman cannot tell for one, `released` once every change still in is in one, and `reverted` once every one was taken out.

### What each Deploy Target runs

A Deploy Target is where a repository's Releases go, such as `staging` or `production`. Using one needs no setup: Kitman knows it from the first deploy recorded against it. A Loop records a deploy with its `recordDeploy` Step, and CI does by posting a `deploy` Event with the `tag` and `status`, and a `target` unless it deployed to `production`.

What a target runs is the tag its latest successful deploy or rollback left it on. A failed deploy is kept and changes nothing. A `deploy` Event with a status Kitman does not know, such as `running`, records no deploy. Until its first, a target runs nothing Kitman knows.

Under **Settings → Delivery and releases**, list a repository's Deploy Targets in the order its Releases reach them, such as staging then production. A deploy to a target the list leaves out still works.

From a terminal, `kitman deploy-target list <repository>` shows them with what each runs, `kitman deploy-target set <repository> <target>...` sets the list (`none` clears it), and `kitman deploy-target history [<repository> [<target>]]` lists the deploys newest first. Code Mode's `deployTargets.get`, `deployTargets.set` and `deploys.list` do the same. A repository you may not see is left out.

A deploy runs on the personal Runner of whoever started its Run, beside that Runner's other work, unless its target names the Runners that deploy to it. A Workspace owner or admin names them under **Settings → Delivery and releases**, with `kitman release targets <repository> <target> --runners <runner>,<runner>`, or `deployTargets.setRunners` in Code Mode, and `--runners none` clears them. The settings show each Runner's role, and whether its machine accepts the target's deploys or the command to run there. Then:

- The deploy goes only to those Runners, whoever started the Run. Each must be a Runner of the Workspace that serves the repository, and gets no more deploys once it stops serving it. Someone else's personal Runner can be named only if its role is `deploy`.
- Each runs it in a slot of its own, so it does not wait for the Runner's other work. A target, and a Runner, runs one such deploy at a time.
- It deploys only a tag Kitman has a Release of, and runs the `deploy` command and script of that tag, not the base branch's. A tag moved to another commit since its Release is refused. If an old tag's own script no longer works, start its rollback yourself with a newer released tag as `scriptTag`: `kitman run start deploy --input '{"tag":"v1.3.2","rollback":true,"scriptTag":"v1.4.0"}'` runs the script of `v1.4.0` to deploy `v1.3.2`. Kitman refuses a `scriptTag` an agent chose. The deploy records which tag's script ran.
- Before its first deploy, and whenever its deploy script, `kitman.config.ts` or a file listed under `commands.deploy.files` changed, a Question on the Run names the target, the tag, the tag that supplies the script, and each changed file with links to both versions on the forge. A Workspace owner or admin answers it, in a full-auto Team too; anyone else who sees the Run can read it. Approving starts the deploy; refusing ends it with nothing deployed.
- `kitman secret set <name> --deploy-target <target>` sets a Secret that only its deploys get, once those files are approved.
- While none of them is online, the deploy waits and the Workspace's owners and admins get a notification that names them. One who may not read the Run is told only the target and its Runners.

If the deploy script reaches something over SSH with a key from the Runner's SSH agent, set `sshAgent: true` on `commands.deploy` in `kitman.config.ts`, once every Runner and CLI that reads it is up to date. A Release then ends `deploy_not_ready`, before it tags, while a Runner that may take the deploy has an agent that holds no keys or does not answer, and says which Runner and what to do. `kitman runner doctor` shows the state of each Runner's agent.

A machine that should only deploy is registered with `kitman runner register <name> --backend herdr --role deploy`. It takes no agent Steps, checks or Loop programs, needs no coding agent or virtualization, and runs the deploy command on the machine itself, outside any sandbox. If its user can reach the Docker socket, it is root on that machine, and joining says so.

A Runner with the role `deploy` runs only the deploys its machine accepts itself, whatever Kitman sends. Any other Runner a target names needs the same consent for that target's deploys, but relies on Kitman to say which those are. On the machine, run `kitman runner deploys accept <repository> <target>`, such as `kitman runner deploys accept github.com/acme/app production`; `revoke` takes it back and `list` shows them. To join a machine and accept its first deploy in one step, run `kitman pair <code> --deploy <repository> <target>`. A deploy may set only the variables and Secrets the machine accepts by exact name, as in `--allow NPM_TOKEN,REGION` after the target in either command; `KITMAN_DEPLOY_TARGET` needs no naming. Kitman chooses their values, so accept no name that changes which code runs, such as `PATH`. Any other deploy to it fails, and says why and how to accept it. Run no Runner for agents as the same user, since what it runs on the machine could change the record. The Runner's panel shows what its machine accepts, and only the machine can change it.

### The Deploy Targets page

A repository's Releases page links to its **Deploy Targets**, which shows each target in the repository's order, then any other with a deploy or Runners. Each says which Release it runs and since when. Below that are the Releases published since that one which have not reached it, newest first, each with its ChangeRequests and Tasks and what became of its latest deploy there, such as a failure. A target that runs nothing Kitman knows lists every Release. Only the newest 20 are shown, and the page says when there are more. Then come the target's deploys, newest first: each deploy, failure and rollback, with a link to the Run that recorded it. It also shows the target's Runners with the variables each machine accepts, or the command that has it accept the target, and the deploy files last approved, by whom and when. The command names, after `--allow`, the Secrets set for the target and what its newest deploy's Loop set; a name only you cannot see, such as a private Team's Secret, is left out.

**Deploy** on a waiting Release starts the Deploy Loop (`deploy`) for that tag and that target alone, never promoting through the targets before it, once you confirm, in the repository's Team, and is offered only where that Team has the Loop. The Loop's guard still asks before it takes away work the target runs that the tag lacks.

From a terminal, `kitman release targets [<repository>]` shows the same for one repository, or for each that has a Deploy Target. Each waiting Release comes with the `kitman run start deploy` command that deploys it in the repository's Team, or in the Workspace for a repository no Team holds. `--json` prints the data the page reads, for every repository you may see when none is named, those with no Deploy Target included. Code Mode's `deployTargets.view` reads the same.

## Filtering and arranging Tasks

Every list of Tasks has **Filter**, **Group by** and **Order by** controls. A filter matches all or any of its conditions, and each condition can be negated. Filter on Team, state, state category, assignee (someone, nobody or you), creator, priority, Labels, repository, Mission, Milestone, parent, Task Type, text, created and updated dates, Run status: has an active Run, its latest Run needs a person, or it has no Run, and Release: merged but not released, merged with the release not known, released, or reverted, as [where a Task's change is](#where-a-tasks-change-is) describes.

Group by state, Task Type, assignee, priority, repository, Mission, Milestone or Release, and order by your manual order, priority, creation, last update or key. **Triage** includes Triage Tasks, which are left out otherwise.

Switch between the list and board layouts. A board has a column per Workflow State the filter can match, so the Active tab leaves out Backlog, Done and Canceled. Drag a card to another column, or use **Move to**, the arrow button on a card, from the keyboard. Both still offer the states the filter hides: while you drag, they appear as drop targets at the bottom of the board. Dragging within a column changes the manual order.

## Saved Views

**Save view** keeps a filter, grouping, ordering and layout under a name. Choose who sees it: only you, your Team, or everyone in the Workspace. Anyone can change a Team or Workspace view; only you can change your own.

Find saved views under **Work → Views**. Open one, change it, and **Update view**, or **Save as new view** to keep both.

**My tasks** lists the Tasks assigned to you, created by you, and those you subscribe to.
