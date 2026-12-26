# How the PM lands and releases when a person grants it

The PM should land, tag and deploy by itself only while a person's **release grant** on that Mission covers the step, the
repository and the Deploy Target. The control plane checks the grant right before each merge, tag and deploy, and writes
down what was done under it. Without a grant the PM hands all three on.

Written on 2026-12-26 for KIT-1219, against the code at `fae67a92`. It is a proposal: nothing here is built, and the open
decisions at the end are a person's. The Research Run's report was corrected against the code before it was written here.

## What happens today

| Step          | Without a grant                                                                                                                                                         | Where                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Merge         | The PM hands on every merge into the default branch, and one into another branch than the Mission's own when the release trigger is manual. Kitman's code decides this. | `mergeReservedBecause` in `pm-mission.ts`                    |
| Land a branch | Once every Task of the Mission is done, the PM starts a Land. Its merge Question reaches a person.                                                                      | `landMissionBranch` in `pm-mission.ts`                       |
| Tag           | Release asks before it tags. **No rule in code keeps the PM from answering**; only its prompt says to hand on what cannot be undone.                                    | `approve` in `release.ts`, `answerPrompt` in `pm-mission.ts` |
| Deploy        | The same holds for Deploy's Questions about taking work away and about a failed deploy.                                                                                 | `take-away` and `recover` in `deploy.ts`                     |
| After a fail  | The PM asks a person before it retries a Release or a deploy.                                                                                                           | `pm-release-failure.ts`                                      |

So KIT-974's guard is firm for merges alone. Tagging and deploying need the same guard first, whether or not grants are
built.

A full-auto Team is a separate and wider permission: its merge and release Questions have an answer Kitman takes at once.
A grant neither needs nor changes it.

## The grant

A grant belongs to **one Mission**. A Vision's grant would reach Missions that did not exist when it was given, and a
repository's would let every Mission in it release.

| Field        | Meaning                                                           |
| ------------ | ----------------------------------------------------------------- |
| Steps        | Any of `land`, `tag` and `deploy`                                 |
| Repositories | All repositories of the Mission, or the ones named                |
| Targets      | The Deploy Targets it may deploy to, by name; needed for `deploy` |
| Until        | The end of the Mission, or a date                                 |
| Given by     | The person, and when; also who ended it, when and why             |

- **Whatever is not named is refused.** There is no second list of forbidden targets, as two lists can disagree. The page
  spells out the rest instead: "Deploys to stage. Never to production."
- **Only a person gives, widens or ends one**: the Mission's lead or a Workspace admin who can see the Mission. An agent
  that acts for that person cannot.
- **A Mission has at most one.** Changing it ends the old one and gives a new one, so an action always points at the exact
  terms it was done under.
- **It ends by itself** at its date, when the Mission is completed or archived, and when the Mission's lead changes.

`mission_pm_post_grants` already works this way for Updates: one active row per Mission, given by a person and ended when
the lead changes. The release grant is a table of its own beside it. A Decision is prose, and a Constraint limits one Run,
so neither can answer "may this Run deploy to stage now?".

In the app it sits on the Mission page next to the switch for posting Updates. The lead and admins can change it. Everyone
else who sees the Mission can read it, with what was done under it.

## Proving a step is covered

The Run that merges, tags or deploys is not the PM's own. It is a Conductor, Release or Deploy the PM started, so checking
"is this the PM?" at that moment would refuse every granted action. The check has two parts:

1. **At the start.** The PM asks for a Land, Release or Deploy under the grant. The control plane checks that the caller is
   the Mission's PM (`requireMissionPm`, which also knows a Vision's PM) and that the grant covers the request, then
   records the grant on the new Run. Its Child Runs inherit it. A Loop's input cannot set it.
2. **At the act.** Right before it calls the forge, the control plane reads the Run's grant again. It must still be
   active and cover this step, repository and target. Otherwise the act is refused, and the Question goes to a person.

The PM's prompt is never part of the proof. A deploy under a grant must name its target, because a target left out means
`production`. A promotion must have every target on its path granted.

**Ending a grant stops every act that has not started.** It cannot call back a merge or tag already sent to the forge. The
page says so when that happens.

### What is recorded

The control plane writes one row per act before it calls the forge, and adds the outcome after. A crash in between
therefore leaves a trace. A row holds the grant and who gave it, the PM Run and the acting Run, the step, the repository,
the ChangeRequest, the branch and revision, the tag, the Deploy Target, the outcome and the times. Rows are never changed
later, apart from adding the outcome.

## What the PM checks first

- **The batch.** Today a Land waits until every Task of the Mission is done, so a Mission that lands fix after fix never
  gets there. Under a grant, a batch is what is merged into the Mission's branch and not yet in the default branch. The
  PM lands it when every Task in it is Done and no ChangeRequest is being merged into that branch. A Task whose work is
  not merged there yet waits for the next batch.
- **Level with the default branch.** Conductor already catches the branch up, has an agent settle conflicts, and gives one
  it cannot settle back. The PM hands that on.
- **Green.** Conductor merges only an approved head whose checks pass, and Release proves the revision again.
- **No other release.** A Release already waits for the repository's `release:` claim and the Deploy Target's claim.
- **The default branch stays still until the deploy is done.** This is missing. Release gives up its `release:` claim
  before it deploys, and keeping it would not be enough, because merges wait on another claim: `merge:` with the
  repository and branch. A granted Release that asks for this must hold that one until the deploy ends. A merge or tag made
  outside Kitman ignores both claims, so Release also compares the branch's head with the revision it proved right before
  it tags.

## Releasing

**With Kitman's Release** nothing changes but the approval: under a grant for `tag`, Release does not ask.

**With the repository's own script** Release runs the command the repository declares instead of pushing its own tag. That
is KIT-638. One rule has to be added there: a script can push its tag and fail afterwards. The PM's retry would then start
from the beginning and tag twice, since Kitman knows of no published tag. So after a failure Release looks for the tag on
the forge. If it is there at the proved revision, it is recorded, and a retry only deploys it. If Kitman cannot tell, it
does not retry.

**Watching the deploy.** Deploy waits for an Event that says the tag reached the target. A repository whose CI reports its
deploys needs nothing more. For one that does not, Kitman can read the tag's pipeline and follow the one job that belongs to
the target. That reader only reads: it has no way to start a job, so it cannot start a manual production job.

A granted deploy may be retried only by running that one job again. Running the tag's failed jobs again could include a
production job that failed or was canceled, as GitLab's [pipeline retry](https://docs.gitlab.com/api/pipelines/) covers all
of them.

## When a step fails

| What failed                                             | What the PM does                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------- |
| A Runner could not start a check's PostgreSQL           | Release's gate waits and tries again a few times, then a person is asked  |
| A check failed on the revision                          | Release already runs it once more on its own; if it fails again, a person |
| A conflict the agent cannot settle                      | A person                                                                  |
| The release script, before its tag was pushed           | A person; a retry may start over                                          |
| The release script, after its tag was pushed            | Records the tag, then a person; a retry only deploys                      |
| The deploy failed or did not report in time             | One retry of that job, then a person                                      |
| The deploy would take work away that runs on the target | A person, always                                                          |
| The grant ended, or does not cover the next step        | A person, with the reason                                                 |

The first row needs a change. The gate repeats failed checks today, but not a verification that ended because its services
could not start (`ServicesUnavailable`).

## Questions only a person answers

- **Without a grant:** approving a release, deploying over newer work and what to do after a failed deploy become reserved
  in code, as merges into the default branch are. The PM hands them on whatever its agent decides. KIT-974's case stays
  refused.
- **With a grant:** the merge and the release approval it covers are not asked. Everything else is asked as before.
- **Always a person's, whatever is granted:** giving or changing a grant, deploying to a target it does not name, and a
  deploy that takes work away. These are `humanOnly`.

The Question in the Decision Inbox says why the PM could not act, such as "No release grant" or "The grant does not cover
production", and links to the Mission page.

## How other tools do it

- **GitLab** lets only listed users, groups and roles deploy to a
  [protected environment](https://docs.gitlab.com/ci/environments/protected_environments/), and can require approval first.
  It needs Premium or Ultimate, so Kitman cannot rely on it.
- **GitHub** limits an [environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
  to chosen branches and tags, and can require a reviewer. The job gets the environment's secrets only after that.

Both name the environment, refuse by default and check on the server when the deploy starts. The grant does the same.
Teams that have protected environments should also use them, as they hold for people and tools outside Kitman too.

## Tasks to build it

KIT-638, the repository's own release command, exists already and needs one more criterion: a command that fails after its
tag reached the forge has that tag recorded, and its retry only deploys.

1. **Reserve tagging and deploying for a person, as merging is.** Worth doing without the rest.
   - A test finds the PM handing on Release's approval, Deploy's take-away Question and its failed-deploy Question,
     whatever its agent answers.
   - KIT-974's case stays refused.
   - A full-auto Team's Release goes on as before.
2. **Store release grants and what was done under them.**
   - A contract test finds that only the lead or a Workspace admin gives or ends a grant, and an agent acting for them does
     not.
   - A test finds a grant ended by its date, by a new lead and by the Mission's end.
   - A test finds a second grant for a Mission refused while one is active.
3. **Check the grant at the start and at the act.** Needs 2.
   - A contract test finds a merge, tag and deploy allowed only for the granted step, repository and target, with a Vision's
     PM as well as a Mission's own.
   - A test finds a deploy without a named target, and a promotion through a target not granted, refused.
   - A test ends the grant between start and act, and finds the act refused and a person asked.
   - A test finds a row for an act whose outcome never came back.
4. **Land batches and hold the default branch.** Needs 1 and 3.
   - A test finds a batch landed while other Tasks of the Mission are open, and not while a Task in it is not Done.
   - A test finds no merge by Kitman into the default branch between a granted Release's proof and the end of its deploy.
   - A test finds Release stopping before the tag when the branch moved outside Kitman.
5. **Follow a deploy job without being able to start one.** Needs 3.
   - A test finds the target's job followed to success, failure and timeout with read requests alone.
   - A test finds a manual job left alone and handed on.
   - A test finds a retry running only the granted target's job.
6. **Try Release's gate again when its services could not start.** Needs nothing.
   - A test finds the gate passing when the services start on a later try, and a person asked when they never do.
7. **Show and change the grant on the Mission page.** Needs 2 and 3.
   - A component test finds the steps, targets, end date and giver shown, with every other target named as refused.
   - A component test finds the controls only for the lead and admins, and the acts listed for everyone who can read it.
   - The Decision Inbox shows why the PM could not act.
8. **Replay the case from KIT-1219.** Needs KIT-638 and 1 to 5.
   - With a grant for land, tag and deploy to stage, the PM lands a branch that is behind, tags it with the repository's
     command and follows the stage deploy to its end. Every act is recorded.
   - The replay's forge receives no request that starts a production job, and a person is asked about production.
   - Without a grant, and after one is ended halfway, the PM hands the next step on.

## Decisions for a person

1. **How long a new grant lasts unless changed.** Proposed: until the Mission ends, as an earlier end stops a release
   halfway with nobody there.
2. **Whether landing waits for a word.** Proposed: the PM lands each batch when it is ready. The other way is a batch per day
   or per number of Tasks.
3. **Whether 1 and 6 are built now.** Proposed: yes, as both hold without grants.
