# Changelog

What changes for a Kit that forks or imports these Loops.

## Unreleased

### Breaking

- **Shepherd is Conductor.** The Kit exports `conductor`, with the Loop id `conductor`, in place of `shepherd`, and nothing under the old name. Land's Output gives Conductor's result as `conductor` where it gave `shepherd`. Kitman moves the Input Defaults, When Clauses, Schedules, Task Types and Task Templates that named the Loop. A Run still going finishes as Shepherd on the Kit it started on; a failed or stopped one cannot be resumed and is started again. A fork that spreads `loops.shepherd` or calls it spreads or calls `loops.conductor`.

- **Conductor lands from a line**, as Conductor 3.0.0. It catches up a conflicting or failing ChangeRequest without the target's merge turn, so `caughtUp` no longer has a `turn` Step, and a branch that is only behind waits until it lands. `mergedOnTurn` puts the head in the forge's merge queue where the branch has one, and otherwise checks it with up to seven others ready behind it as one train. Its Steps `queueLanded`, `landedInLine`, `carLanded` and `trainTested`, and those below them, are in `steps`. A `testLoop` script that caught up on `looked/caughtUp/turn` finds the turn at `looked/mergedOnTurn/turn`. For trains, let the forge's CI run on `kitman/train/**`.

- **The Mission Update's writer no longer chooses its health**, as Mission Update 4.0.0. Kitman computes it from the target date, forecast and parked Tasks, in a new Step `standing`. `steps.written` takes `{ read, health, healthReason, occasion? }`, and its agent returns only `note`. A fork that calls `steps.written` passes `health` and `healthReason`; a `testLoop` script that gave `health` in `written/write` scripts `standing` in `hostSteps` instead.

### Added

- **A Plan started again goes on from the one whose review did not converge**, as Plan 5.9.0. Before Plan fails with `ReviewNotConverging` in file mode it keeps the last revised plan and the concerns still open, in the artifact `unsettled-plan`. Started with the new Input `fromPlanRunId`, it reads them in the Step `unsettled-plan-of`, and begins with `reviewRevised[1]` in place of `plan` and `plan-review`; it plans anew when it cannot read them. `pm` gives `fromPlanRunId` when the lead answers `Plan again` after that failure, says in its Question why a Plan Run failed, and recommends what helps for that cause.

- **`pm-mission` drafts Mission Updates.** It drafts one when the Mission's computed health is no longer the last it reported, also when time alone changed it, when a Milestone closes, and when the Mission completes, with every Task released, done, of unknown release or not done. Steers skip the writer and wait for the `pm` agent. The Loop has a `writer` agent and needs `read_mission` and `draft_update`, so a fork that replaces its `agents` adds `writer`. A PM already on moves to this version at its next turn, and drafts nothing for a Milestone that closed before. Each Update is journaled as `update_drafted`, or `update_not_drafted` when Kitman refuses it. A `testLoop` script can replace `missionStanding`, `missionWork` and `nextEvents` in `activities`, and gives the writer's Output at `reported[<cause>]/written/write`, such as `reported[7:milestone.closed]/written/write`.

- **`pm-mission` asks the lead once when a target date is at risk.** When the forecast first passes the Mission's target date, on an Event or by time alone, `ask_deadline:<date>` asks to cut scope, keep going or, when the PM's Delivery Owner may update the Mission, move the date. A move runs `move_target_date:<questionId>`, journaled as `target_date_moved` or `target_date_not_moved`, or as `target_date_move_failed` when Kitman refuses the Run the Step; the other answers as `scope_cut_chosen` and `kept_going`. Only a person answers a Question that offers the move. A Question canceled with its Run, before an answer, is asked again by the next PM Run. It now also reads `mission.target_date_changed`. A `testLoop` script whose forecast passes its target date gains `deadline_mission:<date>` and that Question.

- **`pm-mission` diagnoses a Task that does not converge.** After `handed_on`, the `pm` agent's Step `diagnose:<key>` returns `Narrow`, `Park`, `KitmanFault` or `Ask`, and the PM starts one Build of purpose `pm:narrowed`, then takes a Task a person asked for over in one Child Run Build of purpose `pm:takeover`, or parks it with the `Parked by PM` Label. The Loop now lends what Build needs. A `testLoop` script of a Build that fails again after its retry gains `diagnosis_grounds:<key>` and `diagnose:<key>`; without them the PM asks its lead.

- **`pm-mission` files a Kitman fault as a blocker of the Task it parks.** After a `KitmanFault` diagnosis, `file_kitman_bug:<key>` files or finds the Mission's blocker Task of that fault, `park:<key>` parks the Task, then `send_kitman_bug:<key>` sends it as Kitman Feedback, or `ask_kitman_bug:<key>` asks the lead to, and `block_on_feedback:<questionId>` links what they sent. On `feedback.fixed`, `unpark:<sequence>` moves the Tasks still parked behind that blocker to pickup. The note of the parked Task no longer holds the suspected cause unless Kitman refuses the blocker; the blocker's does. A `testLoop` script of a `KitmanFault` gains those Steps.

- **The `drain` release trigger**, with Conductor 3.1.0 and Release 5.8.0. Merges into the default branch wait, and one Release takes them all once no Run lands work there any more, or after `maxWaitMinutes`, two hours when left out. Release has a `drain` When Clause on `release.due` with `drain: true`, which binds `repoBindingId`. A fork of Release that lists its own `when` adds that clause before a Team sets `drain`, or nothing releases. A Kit built before this version cannot read the trigger, so build and deploy yours again first. A Loop that switches on `releasesOn(releaseTrigger)` gets one more value.

- **`deploy` takes `scriptTag`**, as Deploy 1.4.0. A Deploy Target that names Runners now runs the `deploy` command and script of the released tag it deploys, not the base branch's; `scriptTag` names a newer released tag whose script deploys it instead, for a rollback or rerun. Only a person may choose it: it is refused on a Run an agent started or another Run called, and from an Input Default. `runDeploy` and `command`'s `deploy` fail with the code `DeployRefused` when such a target refuses the tags, and `ran` returns that as a `failed` `Ran`, so the Deploy is recorded and ends `deploy_failed`.

- **`deploy` ends `not_deployed` when a person refuses its deploy files**, as Deploy 1.5.0. A Deploy Target that names Runners asks a Workspace owner or admin before it deploys files they have not approved for it: `.kitman/deploy`, `kitman.config.ts` with what it extends, and those the config lists under `commands.deploy.files`. `command`'s `deploy` fails with the code `DeployNotApproved` when they refuse, `ran` returns that as the new `Refused`, and no Deploy is recorded. A fork that reads what `ran` returns handles `Refused`.

### Changed

- **Every plan says whether its UI work is `none`, `minor` or `needs_design`, with a reason**, as Plan 5.8.0. The planner's Output has a required `uiWork: { level, reason }`, in file mode too, so a `testLoop` script of Plan adds it to every plan it gives, and a fork that makes its own `Drafted` adds it to the `plan`. The plan document shows it in a **UI work** section, the `spec` artifact's data carries it, the changelog of a revision says when the level changed, and the plan reviewer checks it. File Tasks checks tickets as before.

- **Build lands an investigation that asks for a change to the repository, and refuses one that only asks a question**, as Build 4.9.0. An investigation without an open ChangeRequest first runs `deliverable/read`, which answers `{ deliverable, reason }`; on `answer` Build fails with `BuildOutcomeRefused`, naming Research, before any other Step. Otherwise the implementer gives a `conclusion` with its `text` and `sources`, asked for once more in `implemented/conclusion`, and the ChangeRequest and Build's Output record it. `steps.rallied`, `steps.reviewed` and `steps.fixed` take an optional `conclusion`, which a fix may revise. A fork that replaces `implemented` returns `conclusion` for an investigation, or Build leaves it unsettled. A `testLoop` script of such a Build gains `deliverable/read`; no other Outcome gains a Step.

- **`pm-mission` asks nothing about a partial Run whose Task is Done or canceled**, whatever its Loop. It read the Task's state only for a partial Build or Conductor; now a partial Run of another Loop, such as a Review, has the Step `standing_partial:<key>` too, and is journaled `not_needed` once its Task is closed. While its Task is open, the PM asks a person as before. A Run its Runner's host stopped, which `pm` asks about, is left out of that Question the same way: `pm` has the Steps `host_asking:<key>:<count>` and `host_joining:<key>`, and `pm-mission` has `standing_host:<key>`. A person's answer about stalled work whose Task closed meanwhile is not carried out, and `standing_answer:<questionId>` reads that. A PM moved to this version records nothing new about a Run or an answer it already dealt with, as these Steps pass `failureStanding` the new `actedAs`. A `testLoop` script that lists every Step of such a Run gains these.

- **Build asks once for checks where the base branch declares none**, as Build 4.8.0. When the implementer named no `checks`, `implemented` runs `implemented/declared`, a `verify` that runs no check, and when that fails with code `NoChecks` asks the implementer for them in `implemented/checks`, so a change that adds a repository's first checks is verified with them. A Loop that calls `steps.implemented` now needs `verify` whatever its Outcome. A `testLoop` script that lists every Step of a Build gains `implemented/declared`.

- **Release's gate reuses the proof the work landed on**, as Release 5.7.0. Its `verify` passes `reuseProof: true`: where the forge's pipeline, or the repository's `pipeline` checks on a Runner, passed on the same tree in the last 24 hours, only the checks that read the target run, and those only when its head has moved since. `verify`'s result then has `proof`, and its `checks` leaves out the ones `proof` covers. A fork that wants every check at each Release drops `reuseProof` from its gate. A check that reads the target now reuses its pass while the target's head stands, and no gate reuses a pass older than 24 hours.

- **Plan verifies its integration branch once for each batch of merges**, as Plan 5.7.0. When two or more tickets of a wave merge without being checked together, the new Step `branchVerified` runs the repository's `inner` checks at the branch's head and has a Build repair what they broke, before anything else builds on it. `Merged` takes `caughtUp: true` for a ticket checked on top of what merged before it. A `testLoop` script answers the checks as `branchVerified[<repository>]/branchChecked/verify`.

- **Build and `rallied` run only a repository's `inner` checks**, as Build 4.7.0 and Hillclimb 2.1.0. A check with `pipeline` or `readsTarget` is a `gate` check, so it no longer runs in a Build's rounds: Conductor runs the pipeline on the head it would merge. A repository whose only check is its pipeline gets the implementer's suggested checks in a Build. `verify` takes `tier: 'inner' | 'gate' | 'all'`, `all` when left out, and `setUp`'s `run` takes it too. A check's `affected` command runs in place of `command` in an `inner` verify.

- **A round of `rallied` verifies and reviews its head side by side**, as Review 4.5.0, and gives one fix the failing checks and the findings together. Review takes `verifying`, which tells its reviewers the checks still run, and then gets no `failing` or `notRun`. A `syncBase` result carries `head`, the commit the Runner left the branch at; without it, from an older Runner, a round verifies first. A Loop's `Effect.all` with concurrency now takes each arm through all the Steps it can before the program suspends.

- **The shipped `pm` and `plan-reviewer` Agents have routing roles of their own**, `pm` and `plan-reviewer`, where they had `planner` and `reviewer`. With no overrides, Gemini Neon now plans; Claude Opus is the PM, builds, releases and reviews plans, though not a plan its own family wrote while another flagship can run; and Claude Sonnet reviews code. Neither review goes to a Google model unless an override or a pin names one. A Workspace override for `planner` still covers `pm`, and one for `reviewer` still covers `plan-reviewer`, unless the role has its own. A Kit of yours whose PM declares `role: 'planner'` moves that PM to Neon until it declares `role: 'pm'`.

- **Shepherd reads the log of a failed Runner check that names no failing test**, in a `runnerStopped` Step its `reviewer` Agent runs. When the Runner itself stopped every failing check, Shepherd stops as `needs_you` and says why, before it checks the target or weighs a ci-fix round. It judges the same way each check it runs itself: again at the head, at or below the target's head, against the target, and on a train, which goes on as `TrainOff`. A fork that replaces Shepherd's `agents` adds `reviewer`; without it Shepherd weighs the failure as before.

- **An Agent may declare `role: 'designer'`**, which runs on flagship models only, at `high` effort unless its Step or the Agent gives one. An Agent with the id `designer`, `pm`, `product-manager` or `plan-reviewer` and no `role` takes the new role by its id.

## 0.15.0

### Breaking

- **A Loop calls its agents as functions.** `@kitman-sh/sdk/loop` exports `agent` in place of `agentWork` and `agentWorkOnce`. A fork whose own code calls either moves the agent out of the options, and drops `Once`:

  ```ts
  // before
  agentWork('fix', { agent: 'implementer', prompt, output: Fixed })
  agentWorkOnce('plan', { agent: 'planner', prompt, output: Plan })

  // after
  const implementer = agent('implementer')
  const planner = agent('planner')

  implementer('fix', { prompt, output: Fixed })
  planner('plan', { prompt, output: Plan })
  ```

  An agent picked at run time is `agent(seat)('review', { prompt, output })`. A fork that only spreads a Loop and replaces its `agents` changes nothing.

- **Host Steps are `*Step`s, not `*Activity` services.** `@kitman-sh/sdk/loop` no longer exports the 16 `*Activity` services: `AlertTaskActivity`, `ArtifactActivity`, `ChangeRequestActivity`, `ChangeRequestReadActivity`, `CommentActivity`, `CreateTasksActivity`, `DraftUpdateActivity`, `FileActivity`, `IntegrationBranchActivity`, `MergeChangeRequestActivity`, `NoteActivity`, `ProjectActivityActivity`, `ProposeActivity`, `ReleaseActivity`, `TranscriptsActivity` and `WriteBackActivity`. Each host Step is declared once with `defineStep` and exported as `<Name>Step`, such as `AlertTaskStep` and `ProjectActivityStep`; `ChangeRequestReadActivity` is `PipelineStatusStep`, `ReviewThreadsStep`, `OpenChangeRequestsStep` and `OwnChangeRequestsStep`; `MergeChangeRequestActivity`'s `run`, `close`, `rerun`, `report` and `approve` are `MergeChangeRequestStep`, `CloseChangeRequestStep`, `RerunPipelineStep`, `ReportPipelineStep` and `ApproveChangeRequestStep`. A test that provided an `*Activity` Layer gives the Step's result in its `testLoop` script's `hostSteps` instead, by the Step's name.

- **Every agent Step sends a refused Output back once**, inside the same Step, where only `agentWorkOnce` did, as a Step named `<name>:again`. A `testLoop` script that gave `'plan:again'` in `outputs` gives `sentBack: { plan: [output] }`, and the second launch is another entry named `plan` in `agentLaunches`.

- **Review is built of Steps, as Review 4.0.0.** Its `run` is the order of `ranged`, `checked`, `seated` (once for each seat), `judged` and `followedUp`. Its Input and Output keep their fields, but its Step names change, so a `testLoop` script of Review renames them:

  | Before                                    | After                                                                                            |
  | ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
  | `head`, `pin`                             | `ranged/head`, `ranged/pin`                                                                      |
  | `verify`                                  | `checked/verify`                                                                                 |
  | `review:code-review`, `review:quality`    | `seated[code-review]/review`, `seated[quality]/review`                                           |
  | `findings`, `approve`                     | `judged/findings`, `judged/approve`                                                              |
  | `next`, `post`, `anchors`, `fix`, `build` | `followedUp/next`, `followedUp/post`, `followedUp/anchors`, `followedUp/fix`, `followedUp/build` |

  A fork that copied Review to add a seat spreads it instead, as the Review section of the Loop authoring guide shows. A review of a fix runs `seated[code-review]/review` alone. The Kit exports the Steps, `ranged`, `checked`, `seated`, `judged` and `followedUp`, which `steps` holds too; what they end in, with `Built`, `Done`, `Fixed` and `Reviewed` as `ReviewBuilt`, `ReviewDone`, `ReviewFixed` and `ReviewReviewed`; and the seats as `reviewSeats` and `ReviewSeats`.

- **Plan is built of Steps**, as version 3.0.0 of the Loop. Its Input and Output are the same and its Step names change: `next:2` is `chosen#2/next`, `review:1` is `planReviewed[1]/review`, `build:api` is `ticketBuilt[api]/buildTried/build`, `build:api:retry-1` is `retried[api]/ticketBuilt[api]/buildTried/build`, and `release-tasks` is `leftForPickup/release-tasks`. A `testLoop` script of Plan names its Steps so. A fork can replace any of them with a Layer, such as `steps.ticketBuilt`, as Plan in docs/loops/authoring.md shows; the package exports the Steps and their outcomes, such as `Merged`, and `@kitman-sh/sdk/loop` exports `integrated` and `leftForPickup`. Runs already going keep the bundle they were admitted with.

- **Build's rally and its ChangeRequest are Steps of their own**, `rallied` and `opened`, so the Steps in them are named under those: `sync:1`, `verify:1`, `review:1` and `fix:1` are `rallied/reviewed/sync`, `rallied/reviewed/verify`, `rallied/reviewed/review` and `rallied/fixed/fix`, then `review:2` is `rallied/reviewed#2/review` and so on, and `change-request`, `report`, `write-back` and `approve` are `opened/change-request`, `opened/report`, `opened/write-back` and `opened/approve`. A `testLoop` script of Build names them so. A base sync that reports no target commit fails with `BaseUnpinned`, where it was `BuildBaseUnpinned`.

- **Sweep 2.0.0 and Hillclimb 2.0.0 are built of Steps.** Their Inputs and Outputs keep their fields, and every Step but Sweep's `land` and both Loops' `report` is named under the Step it is in, so a `testLoop` script names them so. Sweep's Steps are `listed`, `assessed`, `batched` (each fix round `mended` in it), `opened` and `superseded` (each ChangeRequest `closed[<number>]` in it): `batch` is `batched/batch`, `fix:1` is `batched/mended/fix`, and `close:11` is `superseded/closed[11]/close`. Hillclimb's are `discovered`, `harnessed`, `climbed` for each cycle, `external`, `measured`, `rallied` and `opened`: `change:2` is `climbed#2/change`, `measure:final` is `measured/measure`, `review:2` is `rallied/reviewed#2/review`, and `verify:fix:1` is `rallied/afterFix/measured/verify`.

- **Firewatch 2.0.0, Research 3.0.0, Hindsight 2.0.0 and Project update 3.0.0 are built of Steps.** Their Inputs and Outputs keep their fields, so a `testLoop` script of them renames its Steps:

  | Loop           | Before                                                 | After                                                                                                  |
  | -------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
  | Firewatch      | `task`, `investigate`                                  | `folded/task`, `investigated/investigate`                                                              |
  | Firewatch      | `task:check`, `conclusion`, `summary`                  | `concluded/task`, `concluded/conclusion`, `concluded/summary`                                          |
  | Firewatch      | `start-fix`, `fix`                                     | `fixOffered/start-fix`, `fixOffered/fix`                                                               |
  | Research       | `research`, `review`, `research:again`, `review:again` | `researched/research`, `researchReviewed/review`, `researched#2/research`, `researchReviewed#2/review` |
  | Hindsight      | `find`, `propose:<key>`, `improve:<key>`               | `found/find`, `proposed[<key>]/propose`, `improved[<key>]/improve`                                     |
  | Project update | `write`, `draft`                                       | `written/write`, `posted/draft`                                                                        |

  The Kit exports the Steps, `folded`, `investigated`, `concluded`, `fixOffered`, `researched`, `researchReviewed`, `found`, `proposed`, `improved`, `written` and `posted`, which `steps` holds too, and what Firewatch's end in: `Folded`, `AlertResolved`, `Placed`, `Concluded`, `FixDeclined`, `FixStarted` and `FixFailed`. Research's reviewer Step is `researchReviewed`, as Build's rally defines `reviewed`. Runs already going keep the bundle they were admitted with.

- **Errand 2.0.0 is built of Steps**: `done`, `verify`, `chosen`, then `opened` or the call to Build. `errand` is `done/errand`, `next` is `chosen`, and `change-request` and `write-back` are `opened/change-request` and `opened/write-back`. A `testLoop` script of Errand names them so. Its Input and Output keep their fields.

- **Tidy 2.0.0 is built of Steps**: `surveyed`, `report`, `chosen`, `sync`, `tidied`, `verify:base`, `verify`, `review` and `opened`. `survey`, `question:1` and `survey:answered` are `surveyed/survey`, `surveyed/question:1` and `surveyed/survey:answered`, `tidy` is `tidied/tidy`, `next` is `chosen`, and `change-request` is `opened/change-request`. `opened` also writes `change_request_opened` back, so Tidy declares `write_back`, which it was granted already through the Review it calls. Its Input and Output keep their fields.

- **Build 3.0.0 is built of Steps**: `reproduced`, `implemented`, `rallied`, `opened`, `standing` and `landed`. `reproduce` is `reproduced/reproduce`; `verify:reproduction` and `verify:base` are `reproduced/verify`; `implement` and `criteria` are `implemented/implement` and `implemented/criteria`; `unsettled`, `rebuild:1` and the `blocked` note are `standing/unsettled`, `standing/rebuild` and `standing/blocked`, then `standing#2/unsettled` and so on for each later visit; `land` is `landed/land`. A `testLoop` script of Build names them so. Its Input and Output keep their fields, and `write-back:started`, `write-back:failed` and `write-back:blocked` their names.

- **Shepherd 2.0.0 is built of Steps.** Its `run` is a loop of `looked`, one look at the ChangeRequest each, and the rounds between them: a look that finds a fix due ends, and `run` takes `roundAllowed`, then `ciFixed` (with `waitedOut` or `reran` after a verdict that fixed nothing) or `headFixed`, or `handedBack` once the rounds run out. Each look names its Steps under `looked`, then `looked#2` and so on; the rounds name theirs at the top, counted across the Run. Its Input and Output keep their fields, so a `testLoop` script of Shepherd renames its Steps:

  | Before                                                 | After                                                                                                                           |
  | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
  | `continue:2`, `pipeline:1`, `threads:1`, `comments:1`  | `looked#2/continue`, `looked/pipeline`, `looked/answered/threads`, `looked/answered/comments`                                   |
  | `mergeable:1`, `approved:1`, `approval:1`, `merge:1`   | `looked/mergeable`, `looked/approved`, `looked/approval`, `looked/merge`                                                        |
  | `green/moved:1`, `green/pipeline:1`                    | `looked/green/moved:1`, `looked/green/pipeline:1`                                                                               |
  | `approved/review` (a review of the head)               | `looked/headReviewed/approved/review`, or `looked/filesReviewed/approved/review` for a catch-up's files                         |
  | `turn:1`, `level/sync`, `pushed:1`                     | `looked/caughtUp/turn`, `looked/caughtUp/level/sync`, `looked/caughtUp/pushed`                                                  |
  | `pushed-again:2`, `recheck:2`, `fix-pushed:2`          | `looked#2/pushShown/pushed-again`, `looked#2/blockerRechecked/recheck`, `looked#2/pushSeen/fix-pushed`                          |
  | `target-check:1`, `target-red:1`, `target-moved:1`     | `looked/targetChecked/target-check`, `looked/waitedOut/target-red`, `looked/waitedOut/target-moved`                             |
  | `ci-fix:1`, `ci-fix:2`, `rounds:2`, `pipeline-rerun:1` | `ciFixed/ci-fix`, `ciFixed#2/ci-fix`, `roundAllowed#2/rounds`, `reran/pipeline-rerun`                                           |
  | `head-fix:1`, `review-fix:2`                           | `headFixed/head-fix`, `headFixed#2/review-fix`                                                                                  |
  | `held:3`, the merge's `turn:2` and `pass-turn:2`       | `looked#3/heldReady/held`, `looked#2/mergedOnTurn/turn`, `looked#2/mergedOnTurn/pass-turn`                                      |
  | `target-verify:1`, `watch:1`                           | `looked/targetWatched/targetVerified/target-verify`, `looked/targetWatched/targetLooked/watch`, then `targetLooked#2` and so on |
  | `ship`, `release`, `release-failed`, `land-epic`       | `released/ship`, `released/release`, `released/release-failed`, `epicLanded/landingTried/land-epic`                             |
  | `live-branches`, `backport:1`                          | `backported/live-branches`, `backported/backportStarted[<branch>]/backport`                                                     |

  A fork can replace any of its Steps with a Layer, such as `steps.ciFixed`, as Shepherd in docs/loops/authoring.md shows. The package exports the Steps, what they end in (`Again`, `Onward`, `NeedsYou`, `Ready`, `MergedElsewhere`, `HandedBack`, `Landed`, `CiFixDue`, `Wanted`, `Passed`, `Left`, `RoundTaken`, `RoundsSpent`, `TargetPassed`, `TargetMoved`, `Waited` and `Watching`), and what they carry, `Shepherding` and `ShepherdCharge`.

A bundle deployed before this release runs as it did. Its Runs keep their Step names until it is built again.

- **Release deploys through the Deploy Loop**, as Release 4.0.0, calling `deploy` as a Child Run named `deploy` once it has tagged. Its `run-deploy`, `deploy`, `recover:<n>`, `deploy:rerun-<n>`, `deploy:retry-<n>` and `deploy:rollback-<n>` Steps are gone: a `testLoop` script of Release gives `children: { deploy: <Deploy Output> }` in place of `deploys` and the `deploy` Events, and scripts the Deploy Loop itself to test a deploy. It now ends `not_deployed` too, when the Deploy's guard held it. `deploy: false` ends it `published` with no deploy claim. `deployTarget` is refused before tagging unless it is a Deploy Target name.

- **Release 5.0.0 is built of Steps and lands its branch with `land`.** Its `run` calls `gate`, `cut`, `notes`, `approve`, `land`, `publish` and `deploy`, which the Kit exports in `steps` with what they end in, Release's `Approved`, `Drafted` and `Landed` as `ReleaseApproved`, `ReleaseDrafted` and `ReleaseLanded`. `changeRequestId` is gone: `land` delivers the Run's base branch with the Land Loop, and its `change_request.ready` start binds `branch`, `land` and `repoBindingId`. The release claim is the Release's own Step, `repository`, where it was `cut/repository`, so a fork's `cut` keeps it. A tag collision it cannot give way from ends `version_taken` where it failed the Run. The Release record names the branch landed on and whether the forge squashed it.
- **Land and Shepherd merge only an approved, level head when asked.** Land's `head` ends it `moved` at any other head, and with `merge` Shepherd is told `level` and `head`: it merges only that head or one its own catch-up pushed from it, read level with the target on the target's turn.

### Added

- **Release continues a published Release**, as Release 5.1.0: given `continues`, the tag and revision an earlier Run published before its deploy failed, it deploys that tag without gating, cutting or publishing. Release now on a Project's page sets it.

- **The Release set Loop (`release-set`)** releases a closed Milestone's or Project's repositories together: each repository's Release gates, cuts and drafts its notes side by side, one Question asks with every repository's notes, and only once every gate passed and it is approved does each go on to tag and deploy, in its Input's `order`; a Release that fails outright is recorded as one that may have tagged. Kitman starts it in place of a Release per repository when a Project's Input Default for `release-set` sets `together`. The Kit exports it in `loops` as `release-set`, with its Steps in `steps` as `setDrafted`, `setApproved` and `setReleased`.

- **Release runs in two halves**, as Release 5.1.0: `stopAfter: notes` ends it `drafted` after `gate`, `cut` and `notes`, with the tag, revision and notes as its Output's `drafted`; given that `drafted` as Input, a second Run proves its revision with `gate` again and goes on from `approve`, which asks nothing with `approvedByCaller: true` in a Run another Run started. Its `release.due` When Clause now filters out the one `release.due` Kitman records for a release set (`releaseSet: true`).

- **The Deploy Loop (`deploy`)** deploys a released tag to a Deploy Target with no new tag, built of `claim`, `guard`, `run`, `record` and `recover`, which `steps` holds for a fork to replace with a Layer. Its guard asks before taking away ChangeRequests the target runs; `run` runs the repository's approved `deploy` command, `.kitman/deploy` by default, with `KITMAN_DEPLOY_TARGET`, on the Run owner's personal Runner only.

- **The Deploy Loop's `promote` promotes a tag along the repository's Deploy Targets**, as Deploy 1.1.0: it deploys to each listed target in order up to its `target`, starting after the last that runs the tag, each as a `promote[<target>]` Step with the five under it, which `steps.promote` holds and which lets go of the target's claim when it ends. It asks `promote:<target>` before each but the first of the list, which a full-auto Team takes at once, and stops at a deploy that does not leave its target running the tag. Its Output's `promoted` lists how each target ended, and `stoppedBefore` the one a person chose not to go on to. Release's `deployPromote` passes it on, and a Team sets it as an Input Default. `deployTarget` now gives the repository's `order` too, and `testLoop`'s `deployTargets` sets it.

- **`done`, `surveyed` and `tidied`**, the Steps Errand and Tidy are built of, for a fork to replace with a Layer; `steps` holds them too.

- **`rallied` and `opened`**, for a Loop of your own that changes code or a fork to replace with a Layer; `steps` holds both beside `approved`. An `afterFix` ends a rally by failing with `Halted`, which may carry a `measurement`. `guidance` is what the fixer is told before the findings. `verified`, and a head `afterFix` gives, is a head the caller verified, which a round reviews as it is. `fixes: 'blocking'` fixes only what blocks, rebuts nothing and fixes on until the cap. Each review is a visit of `reviewed`, and each fix one of `fixed` and then, when the caller gives an `afterFix`, of `afterFix`; `steps` holds `reviewed` and `fixed` too. `opened` with `writeBack: false` needs no `write_back`.

- **`reproduced`, `implemented`, `standing` and `landed`**, Build's other Steps, for a fork to replace with a Layer and keep the rest; `steps` holds them too.

- **Shepherd's Steps**, in `steps`, with the results they end in, for a fork to replace one with a Layer, such as its ci-fix.

- **Sweep's and Hillclimb's Steps**, in `steps`, with the results they end in, for a fork to replace one with a Layer.

- **Backport (`backport`)**, a Loop that applies a merged ChangeRequest's change to another branch and lands it through Shepherd: `{ mergedChangeRequestId, branch, merge?, hold? }`, ending as `not_merged` or `reverted` for a change that does not stand. After each merge Shepherd 2.0.0 offers a Backport for each other live branch as `backports` in its Output, and starts one itself for each live branch its new `backportTo` Input names, reported in `backported` and held for a person to merge in a gated Team; `backportsUnread` says why it read no live branch; `offersBackports: false` offers none. A `testLoop` script of Shepherd that lists every Step it ran gains `backported/live-branches` after the merge.

- **`ranged`, `checked`, `seated`, `judged` and `followedUp`**, the Steps Review is built of, for a fork to replace with a Layer; `steps` holds them too. `ReviewSeats` is the list of seats a Review asks, which a fork adds a seat to with a Layer.
