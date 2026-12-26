# How the PM lands and releases when a person grants it

The PM should land, tag and deploy by itself only while a person's **release grant** on that Mission covers the step, the
repository and the Deploy Target. The control plane checks the grant right before each merge, tag and deploy starts, and
writes down what was done under it. Without a grant the PM hands all three on.

Written on 2026-12-26 for KIT-1219, against the code at `fae67a92`. It is a proposal: nothing here is built, and the open
decisions at the end are a person's. The Research Run's report was corrected against the code before it was written here.

## The case behind it

This section is taken from KIT-1219. The PM Run (`01a28018-ddf7`) and the merge requests were not read for this page, so
check them before building on a detail. One matters most: whether `scripts/release.sh` pushes a commit to `master`. If
it does, it [cannot run under a grant](#proving-a-step-is-covered) as it is.

On the Dookz Drive QA Mission the PM merged every fix into `integration/dookz-drive-qa` itself. A person then landed
each batch on `master` (!895 and !906), tagged it with the repository's `scripts/release.sh` (0.39.4 was one release)
and waited for `deploy:stage`: four times in two days, with the PM waiting. They had already said that the PM may merge,
tag and deploy to stage, and never to production.

| In that case                                        | In this design                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| "Merge, tag and deploy to stage, never production"  | A grant for `land`, `tag` and `deploy`, with stage as its only target                             |
| Batches landed while the Mission went on            | [The batch](#what-the-pm-checks-first)                                                            |
| `scripts/release.sh` tags                           | KIT-638, and [what bounds the release script](#proving-a-step-is-covered)                         |
| `deploy:stage` deploys what was tagged              | The repository says [what a tag deploys](#when-a-tag-or-a-merge-is-itself-the-deploy) and the job |
| PostgreSQL was not ready during the migration check | [When a step fails](#when-a-step-fails)                                                           |

## What happens today

| Step                 | Without a grant                                                                                                                                                         | Where                                                        |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Merge                | The PM hands on every merge into the default branch, and one into another branch than the Mission's own when the release trigger is manual. Kitman's code decides this. | `mergeReservedBecause` in `pm-mission.ts`                    |
| Land a branch        | Once every Task of the Mission is done, the PM starts a Land. Its merge Question reaches a person.                                                                      | `landMissionBranch` in `pm-mission.ts`                       |
| Tag                  | Release asks before it tags. **No rule in code keeps the PM from answering**; only its prompt says to hand on what cannot be undone.                                    | `approve` in `release.ts`, `answerPrompt` in `pm-mission.ts` |
| Deploy               | The same holds for Deploy's Questions about taking work away, going on to the next target and a failed deploy. Going on recommends the deploy, production included.     | `take-away`, `promote:<target>` and `recover` in `deploy.ts` |
| Several repositories | Release Set asks once before it tags and deploys them all. The PM may answer that too.                                                                                  | `setApproved` in `release-set.ts`                            |
| Release a merge      | Conductor asks whether to release what it merged. The PM may answer, and the Release then asks for its own approval.                                                    | `ship` in `conductor.ts`                                     |
| After a fail         | The PM asks a person before it retries a Release or a deploy.                                                                                                           | `pm-release-failure.ts`                                      |

So KIT-974's guard is firm for merges alone. Tagging and deploying need the same guard first, whether or not grants are
built.

A full-auto Team is a separate and wider permission: its merge and release Questions have an answer Kitman takes at once.
A grant neither needs nor changes it.

## The grant

A grant belongs to **one Mission**. A Vision's grant would reach Missions that did not exist when it was given, and a
repository's would let every Mission in it release.

| Field        | Meaning                                                         |
| ------------ | --------------------------------------------------------------- |
| Steps        | Any of `land`, `tag` and `deploy`                               |
| Repositories | The ones named, picked from the Mission's                       |
| Targets      | The Deploy Targets work may reach, by name; needed for `deploy` |
| Until        | The end of the Mission, or a date                               |
| Given by     | The person, and when; also who ended it, when and why           |

- **Whatever is not named is refused.** There is no second list of forbidden targets, as two lists can disagree. The page
  spells out the rest instead: "May deploy to stage. Not to production."
- **Only a person gives, widens or ends one**: the Mission's lead or a Workspace admin who can see the Mission. An agent
  that acts for that person cannot.
- **A Mission has at most one.** Changing it ends the old one and gives a new one, so an action always points at the exact
  terms it was done under.
- **A repository the Mission gains later is not covered** until a person adds it. The giver can name only repositories
  they can see.
- **It ends by itself** at its date, when the Mission is completed or archived, when the Mission's lead changes, and
  when the person who gave it could no longer give it: they stop being an admin, leave the Workspace or lose sight of
  the Mission or a named repository.

`mission_pm_post_grants` already works this way for Updates: one active row per Mission, given by a person and ended when
the lead changes. The release grant is a table of its own beside it. A Decision is prose, and a Constraint limits one Run,
so neither can answer "may this Run deploy to stage now?".

In the app it sits on the Mission page next to the switch for posting Updates. The lead and admins can change it.
Everyone else who sees the Mission can read it, with what was done under it. A repository, or an act in one, that the
reader may not see is left out, and the page says that something is hidden.

### When a tag or a merge is itself the deploy

In many repositories CI deploys on its own when a tag is pushed or the default branch moves, as `deploy:stage` does for a
Dookz tag. There, granting `tag` grants that deploy, whatever Kitman starts itself. So each repository says, beside its
Deploy Targets under **Settings → Delivery and releases**:

- which targets a new tag reaches with nobody starting them, and which a merge into the default branch reaches;
- for each target that CI deploys, the name of its job.

"None" is an answer, and no answer is not "none". Only a person who may change those settings can give or change it. The
grant then follows these rules:

- **`land` and `tag` cover a repository only when the grant also has `deploy` for every target that step reaches.** If a tag
  reaches stage and production, a grant for stage alone does not cover tagging.
- **With no answer, neither is covered** in that repository. The page asks for the answer when the grant is given.
- **The answer is read again at each act**, so one that changes to include production stops the next tag.

**Kitman cannot prove the answer.** It does not work out what a pipeline or a script will do. Its own promise is that it
starts no deploy to a target the grant does not name. For what CI starts, the page says whose word it is: "A tag deploys
to stage, as Kim said on 26 December." If Kitman records a deploy to a target the answer left out, it ends the grant and
tells the lead. By then that deploy has run, so a repository where production must be safe also needs a manual job or a
protected environment.

## Proving a step is covered

The Run that merges, tags or deploys is not the PM's own. It is a Conductor, Release or Deploy the PM started, so checking
"is this the PM?" at that moment would refuse every granted action. The check has two parts:

1. **At the start.** The PM asks for a Land, Release or Deploy under the grant. The control plane checks that the caller is
   the Mission's PM (`requireMissionPm`, which also knows a Vision's PM) and that the grant covers the request, then
   records the grant on the new Run. Its Child Runs inherit it. A Loop's input cannot set it.
2. **At the act.** Right before the act starts, the control plane reads the Run's grant again. It must still be active and
   cover this step, repository and target. Otherwise the act is refused, and the Question goes to a person.

Where the act starts depends on who does it:

| Act                                                     | Checked and recorded                                                          |
| ------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A merge, Kitman's own tag, a CI job run again           | Before the control plane calls the forge                                      |
| The repository's release script or its `deploy` command | Before the control plane hands the command to a Runner, once for each attempt |

A command runs on a Runner, so there is no later point where Kitman could stop its tag push. The check and the row are
therefore in the same transaction that leases the command to the Runner. Ending a grant locks the same row, so a command
is either refused or already recorded. Deploy runs its command again when a Runner stops, up to three times. Each attempt
is a new command, so each is checked and gets a row of its own.

**What bounds the release script.** Kitman gives it the version and the proved revision, and runs the script as it is at
that revision, which was reviewed. When it ends, or its Runner is lost, Kitman reads the forge: that tag must be at that
revision, and the default branch must not have moved. A tag elsewhere or a moved branch is written on the row, ends the
grant and goes to a person. So does a second new tag at the proved revision or at a commit the forge did not have
before. Any other new tag is someone else's and changes nothing. A person who pushes to the default branch meanwhile
also ends the grant, as Kitman cannot tell that push from the script's. A script that commits a version bump to the
default branch therefore cannot run under a grant. This finds a wrong tag or push but does not prevent it, as the script
can do whatever its Runner's access allows. Before the tag is granted, the page therefore says that a script does it,
and names the script.

The PM's prompt is never part of the proof. A deploy under a grant must name its target, because a target left out means
`production`. A promotion must have every target on its path granted.

**Ending a grant stops every act that has not started.** It cannot call back a merge or tag already sent to the forge, nor
a command a Runner already has. The page lists those as still running.

### What is recorded

The control plane writes one row per act before the act starts, as the table above says, and adds the outcome after. A
crash in between therefore leaves a trace. A merge, a tag, a job run again or a release script whose row has no outcome
is not sent again until Kitman has read from the forge whether it happened. The forge cannot say that of a `deploy`
command, so its row is closed as "unknown" and Deploy runs the command again as it does today, with a new check and row.
A row holds the grant and who gave it, the PM Run and the acting Run, the step, the repository, the ChangeRequest, the
branch and revision, the tag, the Deploy Target, the outcome and the times. Rows are never changed later, apart from
adding the outcome.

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
  repository and branch. Under a grant for `tag`, the Conductor that lands the batch must keep that claim after its
  merge and pass it to the Release, whether the PM, Conductor or a Release with `land` started the landing. The Release
  keeps it until the deploy ends, so no merge by Kitman comes in between. For a merge by a person the Release takes the
  claim itself. A merge or tag made outside Kitman ignores both claims, so Release also compares the branch's head with
  the revision it proved right before it tags.

## Releasing

**Who starts it.** Today the PM starts only the Land, and under a manual release trigger nothing starts a Release after it.
Under a grant for `tag` the PM does:

- Under a `manual` trigger it starts one Release for each merge of the Mission's branch into the default branch, at the
  merge's revision, whoever merged it. The PM hears of a Land that failed or ended partial, but not of one that landed,
  so Kitman needs to tell it.
- It starts none when a Release already holds that revision or one is running for it.
- Under a `merge` trigger Conductor starts the Release itself. It inherits the grant from the Land and deploys to the
  targets picked below.
- Under a `milestone`, `mission` or `drain` trigger the PM starts none, since the person chose that timing. The Release
  the trigger starts carries no grant, and neither does a Release Set. Both ask a person.

**Which target.** The PM takes the granted targets from the repository's ordered list, from its first target up to the
first one not granted. With one it deploys there, with several it promotes through them. If the list does not begin with a
granted target, or there is no list and the grant names several, the PM asks a person. With no `deploy` in the grant the
Release deploys nothing. With `deploy` but no `tag`, a person releases, and the PM then starts a Deploy of that tag to the
granted targets that do not run it yet.

**What is no longer asked.** Under `land`, Conductor's merge Question for the Mission's branch. Under `tag`, Conductor's
`ship` and Release's approval. Under `deploy`, going on to the next granted target. A merge whose tests never ran is still
asked, as it is today even for a Land told to merge. The notes nobody approved are kept with the act.

**The rest is left alone.** The PM does not ask about production after each batch. It says in its next Update which tag
waits there.

**With Kitman's Release** nothing else changes.

**With the repository's own script** Release runs the command the repository declares instead of pushing its own tag. That
is KIT-638. One rule has to be added there: a script can push its tag and fail afterwards. The PM's retry would then start
from the beginning and tag twice, since Kitman knows of no published tag. So after a failure Release looks for the tag on
the forge. If it is there at the proved revision, it is recorded, and a retry only deploys it. If Kitman cannot tell, it
does not retry.

**Watching the deploy.** Deploy waits for an Event that says the tag reached the target. A repository whose CI reports its
deploys needs nothing more. For one that does not, Kitman can read the tag's pipeline and follow the one job that belongs to
the target. That reader only reads: it has no way to start a job, so it cannot start a manual production job.

A granted deploy may be retried only by running that one job again, by the name the repository gave it. Running the tag's
failed jobs again could include a production job that failed or was canceled, as GitLab's
[pipeline retry](https://docs.gitlab.com/api/pipelines/) covers all of them. Deploy's retry does that today (`rerunPipeline` in `recover`), so it cannot be used under a grant.

**Deploy makes that retry, not the PM.** Under a grant for the target, `recover` runs the job again once without asking,
after the check and with a row like any other act. If the job fails again, `recover` asks its Question and a person
answers. It also asks at once, retrying nothing, when the job is still running after the time limit, when the repository
names no job, or when the grant no longer covers the target. That Question's "Retry the deploy" and "Roll back" work as
they do today, on all the tag's failed jobs or its whole pipeline. After a granted deploy it therefore says that
production jobs may run too, and names the targets the tag's pipeline reaches. A rollback is always asked. A `deploy`
command gets no such retry, since it verifies and rolls back by itself. When it fails, the PM asks the lead, as today.

## When a step fails

| What failed                                                  | What the PM does                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| A Runner could not start the PostgreSQL Kitman gives a check | Release's gate tries again up to twice, minutes apart, then a person is asked |
| A PostgreSQL that the check starts itself was not ready      | A failed check like any other, so the next row holds                          |
| A check failed on the revision                               | Release already runs it once more on its own; if it fails again, a person     |
| A conflict the agent cannot settle                           | A person                                                                      |
| The release script, before its tag was pushed                | A person; a retry may start over                                              |
| The release script, after its tag was pushed                 | Records the tag, then a person; a retry only deploys                          |
| The deploy's CI job failed                                   | Deploy runs that job again once by itself, then asks a person                 |
| The deploy's CI job is still running after the time limit    | A person, with no retry                                                       |
| The repository's `deploy` command failed                     | A person; the command has already tried to roll back                          |
| The deploy would take work away that runs on the target      | A person; with no answer it is not deployed                                   |
| The grant ended, or does not cover the next step             | A person, with the reason                                                     |

**The first row needs a change.** When a Runner cannot start the PostgreSQL that `kitman.config.ts` gives a check, the
Runner reports the whole verification as failed (`ServicesUnavailable` in `verificationExecutor`), with no evidence for any
check. The `verify` Step then fails, and Release's `gate` does not catch that, so the Release fails without its second run.
`verification-executor.test.ts` holds the Runner to this: "fails the verification on its Runner host, charging no test". Only
`kitman verify run` on a person's machine turns it into failed checks (`unstartedEvidence` in `runLocalChecks`).

**The second row cannot tell the two apart.** There the gate does run the check again, alone. If the database is late twice,
Release says the code fails the check. Kitman sees only an exit code, so the person gets the check's output, and the cure
is for the repository to wait for its database or let Kitman start it.

## Questions only a person answers

- **Without a grant** these become reserved in code, as merges into the default branch are:
  - Release's `approve`, and Release Set's `setApproved` for several repositories;
  - Conductor's `ship`, which starts a Release;
  - Deploy's `take-away`, `promote:<target>` and `recover`.

  The PM hands them on whatever its agent decides. KIT-974's case stays refused. The rule goes by Loop and Question name, so
  a Question added later could slip past it. A test therefore lists every Question of Release, Release Set and Deploy as
  either reserved or free, and fails on one that is neither. Free today are only Release's `reject-why` and `edit`, which
  start nothing.

- **With a grant** the Questions under [Releasing](#releasing) are not asked while it covers them, and `recover` retries once
  before it asks. Everything else is asked and reserved as above.
- **Always a person's, whatever is granted:** giving or changing a grant, saying what a tag or merge deploys, deploying to
  a target the grant does not name, a rollback, and a deploy that takes work away.

### Which of them are `humanOnly`

**The reserved Questions are not `humanOnly`.** They are handed on, as merges are. Both ways keep every agent from
answering, but they differ in what else can:

|                        | Handed on, as a merge is              | `humanOnly`    |
| ---------------------- | ------------------------------------- | -------------- |
| The PM                 | Gets it first, and code hands it on   | Gets no turn   |
| Its default            | Is still taken when nobody answers    | Is never taken |
| Its full-auto answer   | Is still taken at once                | Is never taken |
| Who can then answer it | A person, and no agent acting for one | The same       |

`humanOnly` would therefore stop a full-auto Team at every release, and make Deploy wait where it now declines safely.

| What a person decides                                              | How it reaches them                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `approve`, `setApproved`, and `promote:<target>` for any target    | Handed on. No default, so it waits; a full-auto Team's answer stays                                                |
| `ship`                                                             | Handed on. Keeps its default "Not now" and its full-auto answer                                                    |
| `take-away`, a deploy that takes work away                         | Handed on. Keeps its default "Don't deploy", taken at once in a Run nobody attends                                 |
| `recover`, a rollback included                                     | Handed on. No default, so it waits                                                                                 |
| The PM's own Questions: a failed Release, or which target to pick  | `humanOnly`. The PM has no turn on its own Question, so an agent acting for the lead could answer it otherwise     |
| Giving or changing a grant, and saying what a tag or merge deploys | Not a Question. The API refuses an agent with `PeopleOnly`, and what that agent then asks is `humanOnly`, as today |

Only the row on the PM's own Questions changes what is `humanOnly`. They have no default, so nothing is lost.

### In the Decision Inbox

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

KIT-638, the repository's own release command, exists already and needs two more criteria:

- A command that fails after its tag reached the forge has that tag recorded, and its retry only deploys.
- The command gets the version and the proved revision. A tag at another revision, a second tag the command made and a
  moved default branch are found and handed to a person. An unrelated new tag is not.

1. **Reserve tagging and deploying for a person, as merging is.** Worth doing without the rest.
   - A test finds the PM handing on Release's approval, Release Set's approval, Conductor's `ship` and Deploy's take-away,
     `promote:<target>` and failed-deploy Questions, whatever its agent answers.
   - The same test covers a promotion from stage to production, and finds no deploy to production started.
   - A test fails when Release, Release Set or Deploy has a Question listed as neither reserved nor free.
   - KIT-974's case stays refused.
   - A full-auto Team's Release, Release Set and promotion go on as before.
   - A test finds none of these Questions `humanOnly`: a handed-on take-away still takes "Don't deploy" and `ship` still
     takes "Not now" when nobody answers.
   - A test finds the PM's own Question about a failed Release `humanOnly`, and an agent acting for the lead refused.
2. **Store release grants and what was done under them.**
   - A contract test finds that only the lead or a Workspace admin gives or ends a grant, and an agent acting for them does
     not.
   - A test finds a grant ended by its date, by a new lead, by the Mission's end and when its giver stops being an
     admin.
   - A test finds a repository the Mission gained after the grant not covered.
   - A test finds acts in a repository the reader may not see left out.
   - A test finds a second grant for a Mission refused while one is active.
3. **Let a repository say what a tag and a merge deploy.** Needs nothing.
   - A contract test finds the targets a tag reaches, the targets a merge reaches and each target's CI job kept per
     repository, and "none" told apart from no answer.
   - A contract test finds an agent refused when it tries to change them.
4. **Check the grant at the start and at the act.** Needs 2 and 3.
   - A contract test finds a merge, tag and deploy allowed only for the granted step, repository and target, with a Vision's
     PM as well as a Mission's own.
   - A test finds a deploy without a named target, and a promotion through a target not granted, refused.
   - A test finds `tag` refused where a tag reaches production and only stage is granted, where the grant has no `deploy`, and
     where the repository gave no answer. The same holds for `land` and a merge.
   - A test ends the grant between start and act, and finds the act refused and a person asked, for a forge call and for a
     command waiting for a Runner.
   - A test finds a row written before a Runner gets a command, and a second check and row when a deploy command runs again
     after its Runner stopped.
   - A test finds a row for a merge, tag, job or release script whose outcome never came back, and the act not sent
     twice.
   - A test finds the grant ended and the lead told when a deploy is recorded to a target the repository left out.
5. **Land batches and hold the default branch.** Needs 1 and 4.
   - A test finds a batch landed while other Tasks of the Mission are open, and not while a Task in it is not Done.
   - A test finds the merge Question not asked under `land`, and asked without it, after the grant ended and when some tests
     never ran.
   - A test finds no merge by Kitman into the default branch from the batch's landing to the end of its deploy, also
     when a Release with `land` lands it.
   - A test finds Release stopping before the tag when the branch moved outside Kitman.
6. **Release and deploy after a batch lands.** Needs 5.
   - A test finds the PM told that a Land landed, and one Release started at the merge's revision under a manual trigger, for
     a merge by Kitman and for one by a person.
   - A test finds none started without `tag`, under a `milestone`, `mission` or `drain` trigger, or when a Release
     already holds the revision, also after the PM restarts.
   - A test finds `ship` and the release approval not asked under `tag`, and asked without it and after the grant ended.
   - A test finds the Release, whether the PM or Conductor starts it, given stage when the repository lists stage then production and only stage is granted, both in
     order when both are granted, and no deploy when `deploy` is not.
   - A test finds a person asked, with a `humanOnly` Question, when no target can be picked.
   - A test finds a Deploy of a person's tag started under `deploy` alone.
7. **Follow a deploy job, and run it again once.** Needs 4.
   - A test finds the target's job followed to success, failure and timeout with read requests alone.
   - A test finds a manual job left alone and handed on.
   - A test finds `recover` running only the granted target's job again, once and with a row, and asking a person when
     it fails a second time, with the Question saying that production jobs may run.
   - A test finds `recover` asking at once, with nothing run again, without a grant, with no job named and while the job
     still runs.
8. **Try Release's gate again when its services could not start.** Needs nothing.
   - A test makes the `verify` Step fail as it does when a Runner cannot start PostgreSQL, and finds the gate passing when a
     second or third try works.
   - A test finds a person asked after the third, told that the services did not start and not that the code failed.
   - A test finds a check that fails on its own run again once, as today.
9. **Show and change the grant on the Mission page.** Needs 2, 3 and 4.
   - A component test finds the steps, targets, end date and giver shown, with every other target named as refused.
   - A component test finds what a tag and a merge deploy shown with who said so, and asked for when there is no answer.
   - A component test finds the controls only for the lead and admins, and the acts listed for everyone who can read it.
   - The Decision Inbox shows why the PM could not act.
10. **Replay the Dookz Drive QA case.** Needs KIT-638 and 1 to 7.
    - The repository says a tag deploys to stage. With a grant for land, tag and deploy to stage, the PM lands a branch that
      is behind, tags it with the repository's command and follows the stage deploy to its end. No Question is asked, and
      every act is recorded.
    - The replay's forge receives no request that starts a production job, and the PM's Update says the tag waits for
      production.
    - When the repository says a tag reaches production too, the PM lands the branch and hands the tag on.
    - Without a grant, and after one is ended halfway, the PM hands the next step on.

## Decisions for a person

1. **How long a new grant lasts unless changed.** Proposed: until the Mission ends, as an earlier end stops a release
   halfway with nobody there.
2. **Whether landing waits for a word.** Proposed: the PM lands each batch when it is ready. The other way is a batch per day
   or per number of Tasks.
3. **Whether 1 and 8 are built now.** Proposed: yes, as both hold without grants.
