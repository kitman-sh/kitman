# Shipped Steps

<!-- Generated from the Step manifests by `bun packages/loop-docs/scripts/generate-steps-page.ts`; do not edit. -->

These are the Steps the SDK and the software-engineering Kit define with `step`, as their manifests declare them: each one's payload, the results it ends in and the errors it fails with. A Loop of your own calls any of them, and a fork replaces one with a Layer, as [Forking a Loop](authoring.md#forking-a-loop) shows. Besides the errors listed, each may fail with the errors of the Steps Kitman lends (`StepError`). [Authoring Loops](authoring.md) teaches how a Loop defines and calls Steps.

## From `@kitman-sh/sdk/loop`

### `green`

`green` from `@kitman-sh/sdk/loop`, defined in [`packages/sdk/src/loop/green.ts`](../../packages/sdk/src/loop/green.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequestId` | `string` | yes | The ChangeRequest whose pipeline it waits for |
| `read` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | no | A `pipelineStatus` read the caller already made, which it starts from instead of reading again |
| `behind` | `true` | no | Reads `behind` too, as `pipelineStatus` does when asked |
| `looks` | `number` | no | Runner runs or waits it takes before it ends Pending; it waits on until the pipeline ends when left out |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Green` | result | `head`, `jobs`, `pipeline` |
| `Pending` | result | `head`, `pipeline` |
| `PipelineFailed` | error | `head`, `jobs`, `target?`, `pipeline` |
| `PipelineCanceled` | error | `head`, `pipeline` |
| `PipelineNotRun` | error | `head`, `reason` |

### `level`

`level` from `@kitman-sh/sdk/loop`, defined in [`packages/sdk/src/loop/level.ts`](../../packages/sdk/src/loop/level.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequestId` | `string` | yes | The ChangeRequest to bring level; the Run works its branch. |
| `head` | `string` | yes | The ChangeRequest's head as last read. |
| `agent` | `string` | yes | The agent role that settles conflicts. |
| `target` | `string` | no | The branch to merge in; the default branch when left out. |
| `unreviewed` | `string[]` | no | Files an earlier catch-up left to review: the head they are in was never approved, so no approval is carried. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Level` | result | `head` |
| `CaughtUp` | result | `head?`, `from?`, `carried`, `approval?`, `unreviewed`, `why?`, `sync` |
| `Conflict` | error | `files`, `reason` |

### `landed`

`landed` from `@kitman-sh/sdk/loop`, defined in [`packages/sdk/src/loop/landed.ts`](../../packages/sdk/src/loop/landed.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequestId` | `string` | yes | The ChangeRequest to merge; the Run works its branch. |
| `agent` | `string` | yes | The agent role that settles conflicts merging the target in. |
| `approve` | `function` | yes | Gets a head approved, as the Kit's `approved` Step does; it fails when the head is not approved. |
| `target` | `string` | no | The branch it merges into, which must be the read's target branch; the read's when left out. |
| `repository` | `string` | no | The ChangeRequest's RepoBinding, for the turn, which must be the read's; the read's when left out. |
| `read` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | no | A `pipelineStatus` read the caller already made, which it starts from instead of reading again. |
| `catchUp` | `boolean` | no | False to fail `MergeRefused` as `behind` when the merge is refused as behind, merging nothing in. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Merged` | result | `revision`, `head` |
| `PipelineFailed` | error | `head`, `jobs`, `target?`, `pipeline` |
| `PipelineCanceled` | error | `head`, `pipeline` |
| `PipelineNotRun` | error | `head`, `reason` |
| `Unapproved` | error | `head`, `why` |
| `Conflict` | error | `files`, `reason` |
| `MergeRefused` | error | `reason`, `cause` |

### `integrated`

`integrated` from `@kitman-sh/sdk/loop`, defined in [`packages/sdk/src/loop/integrated.ts`](../../packages/sdk/src/loop/integrated.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `repoBindingId` | `string` | no | The Team's default RepoBinding when left out. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ repoBindingId: string; branch: string; revision: string; created?: boolean \| null }` |

### `leftForPickup`

`leftForPickup` from `@kitman-sh/sdk/loop`, defined in [`packages/sdk/src/loop/left-for-pickup.ts`](../../packages/sdk/src/loop/left-for-pickup.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tickets` | `({ key, title, body, acceptanceCriteria, promise?, outOfScope?, repoBindingId?, blockedBy, outcome?, domain?, evidence?, paths?, priority? })[]` | yes |  |
| `missionId` | `string` | no | The Mission the Tasks are in. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `null` |

## From `@kitman-sh/software-engineering`

### `opened`

`steps.opened` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/opened.ts`](../../kits/software-engineering/src/opened.ts). Called by Allow a host, Build, Errand, Hillclimb, Sweep, Tidy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | `string` | yes | A new ChangeRequest's title. |
| `body` | `string` | yes | A new ChangeRequest's description, or the report on the one the Run continues. |
| `writeBack` | `boolean` | no | Whether a new ChangeRequest is written back to the Task, which needs `write_back`; it is when left out. |
| `continues` | `{ changeRequestId, number, url }` | no | The open ChangeRequest to report on instead of opening one. |
| `report` | `string` | no | The key of the report on a continued ChangeRequest, which keeps one comment for it: a later report with the same key edits that comment. |
| `settled` | `{ head, summary, review? }` | no | Given only when nothing is unsettled: the head to approve, what the approval says, and the Step of the passing Review it is, as `rallied` names it. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Opened` | result | `changeRequest`, `approval?` |

### `surfacesChanged`

Not exported: another Step of [`kits/software-engineering/src/look.ts`](../../kits/software-engineering/src/look.ts) calls it. Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `described` | `{ binding, surfaces, problems }` | yes |  |
| `from` | `string` | yes |  |
| `to` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `string[]` |

### `surfaceRebuttalsJudged`

Not exported: another Step of [`kits/software-engineering/src/look.ts`](../../kits/software-engineering/src/look.ts) calls it. Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `surface` | `string` | yes |  |
| `described` | `{ binding, surfaces, problems }` | yes |  |
| `looker` | `string` | yes |  |
| `previous` | `{ surface, commit?, outcome, reason?, pairs, findings, absenceUnproven? }` | yes |  |
| `to` | `string` | yes |  |
| `open` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[]` | yes |  |
| `rebuttals` | `({ findingId, reason })[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `({ findingId, accepted })[]` |

### `surfaceLooked`

`steps.surfaceLooked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/look.ts`](../../kits/software-engineering/src/look.ts). Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `surface` | `string` | yes |  |
| `described` | `{ binding, surfaces, problems }` | yes |  |
| `looker` | `string` | yes |  |
| `from` | `string` | yes |  |
| `to` | `string` | yes |  |
| `files` | `number` | yes | The Run Files this Look may keep. |
| `open` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[]` | yes | The open findings of earlier Looks at this Surface. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ surface: string; commit?: string; outcome: 'no-targets' \| 'no-capture' \| 'not-up' \| 'unsupported' \| 'capture-failed' \| 'looked'; reason?: string; pairs: ({ target, variant, before?, after?, cause? })[]; findings: ({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[]; absenceUnproven?: ({ target, removedFile, causes })[] }` |

### `runnerStopped`

`steps.runnerStopped` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/runner-stopped.ts`](../../kits/software-engineering/src/runner-stopped.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `revision` | `string` | yes |  |
| `logs` | `({ name, log })[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ stopped: string[]; summary: string }` |

### `currentCriteria`

Not exported: another Step of [`kits/software-engineering/src/current-criteria.ts`](../../kits/software-engineering/src/current-criteria.ts) calls it. Called by Build.

Payload: none.

| Outcome | Kind | Carries |
| --- | --- | --- |
| `CurrentCriteria` | result | `acceptanceCriteria?` |

### `reanswered`

Not exported: another Step of [`kits/software-engineering/src/current-criteria.ts`](../../kits/software-engineering/src/current-criteria.ts) calls it. Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `criteria` | `string[]` | yes | The Task's acceptance criteria as it has them now. |
| `cases` | `string[]` | yes | The Task's Out of scope list. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Reanswered` | result | `criteria` |

### `deliverable`

Not exported: another Step of [`kits/software-engineering/src/deliverable.ts`](../../kits/software-engineering/src/deliverable.ts) calls it. Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `words` | `string` | no |  |
| `domain` | `'frontend' \| 'design' \| 'backend' \| 'devops' \| 'performance' \| 'general'` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ deliverable: 'repository_change' \| 'answer'; reason: string }` |

### `setUp`

Not exported: another Step of [`kits/software-engineering/src/set-up.ts`](../../kits/software-engineering/src/set-up.ts) calls it. Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `prompt` | `string` | yes | What the checkout lacks, and how to set it up. |
| `run` | `{ check, revision?, checks?, tier?, suggested?, extra? }` | yes | The check to run again, and where. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `RanAgain` | result | `verified` |
| `RerunFailed` | result | `reason` |
| `NotSetUp` | result |  |

### `implemented`

`steps.implemented` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/implemented.ts`](../../kits/software-engineering/src/implemented.ts). Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `words` | `string` | no | What to build; the Task when left out. |
| `taskId` | `string` | no | The Task whose acceptance criteria the change answers. |
| `outcome` | `'feature' \| 'bug' \| 'refactor' \| 'investigation' \| 'docs' \| 'migration' \| 'performance'` | no | The Outcome the change must prove. |
| `domain` | `'frontend' \| 'design' \| 'backend' \| 'devops' \| 'performance' \| 'general'` | no | Primary work domain override for dynamic model routing. |
| `continuing` | `{ changeRequestId, number, url, branch, targetBranch, defaultBranch?, revision?, lastRunId?, lastRunStatus?, lastRunSummary? }` | no | The earlier Run whose branch this one continues. |
| `cases` | `string[]` | no | The Task's Out of scope list, which the implementer does not build. |
| `reproducing` | `{ name, command, workingDirectory?, partOf? }` | no | The bug's reproducing check, which runs one test: the implementer re-binds it when that test is renamed or moved, it must run that test on the workspace written, a person is asked to set the checkout up when it lacks the test runner, and the implementer's checks may not take its name for another command. |
| `planReviewed` | `boolean` | no | Plan review passed the Task and this is its first implementation: the `planned-implementer` makes it. |
| `offersSplit` | `boolean` | no | The implementer may ask whether to split a Task whose criteria serve more than one promise. |
| `taskSplit` | `({ criteria, taskId?, taskKey? })[]` | no | The Task's criteria that moved to another Task, which the implementer builds none of. |
| `verifyReproducing` | `boolean` | no | When false, skip the standalone reproducing check unless the implementer rebound it, because the caller verifies it immediately next. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Implemented` | result | `title`, `summary`, `claims`, `documented?`, `rollback?`, `conclusion?`, `criteria`, `checks?`, `reproducing?`, `split?` |

### `guard`

`steps.guard` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/deploy.ts`](../../kits/software-engineering/src/deploy.ts). Called by Deploy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `target` | `string` | yes |  |
| `running` | `string` | yes |  |
| `runningRevision` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Cleared` | result | `takesAway` |
| `Held` | result | `takesAway`, `truncated` |

### `built`

Not exported: another Step of [`kits/software-engineering/src/deploy.ts`](../../kits/software-engineering/src/deploy.ts) calls it. Called by Deploy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `BuiltImages` | result | `digests`, `unchecked?` |
| `NotBuilt` | result | `reason` |

### `claim`

`steps.claim` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/deploy.ts`](../../kits/software-engineering/src/deploy.ts). Called by Deploy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `repoBindingId` | `string` | yes |  |
| `target` | `string` | yes |  |
| `keep` | `'caller'` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `null` |

### `run`

`steps.run` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/deploy.ts`](../../kits/software-engineering/src/deploy.ts). Called by Deploy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `previous` | `string` | no |  |
| `target` | `string` | yes |  |
| `digests` | `{ linux/amd64?, linux/arm64? }` | no |  |
| `deployEvent` | `string` | yes |  |
| `timeoutMinutes` | `number` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Ran` | result | `status`, `detail` |
| `Refused` | result | `reason` |
| `Reported` | result | `status` |

### `record`

`steps.record` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/deploy.ts`](../../kits/software-engineering/src/deploy.ts). Called by Deploy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `target` | `string` | yes |  |
| `tag` | `string` | yes |  |
| `status` | `'deployed' \| 'failed' \| 'rolled_back' \| 'rollback_failed'` | yes |  |
| `detail` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `null` |

### `recover`

`steps.recover` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/deploy.ts`](../../kits/software-engineering/src/deploy.ts). Called by Deploy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `target` | `string` | yes |  |
| `previous` | `string` | no |  |
| `status` | `'failed' \| 'timed_out'` | yes |  |
| `deployEvent` | `string` | yes |  |
| `timeoutMinutes` | `number` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Recovered` | result | `status`, `reason`, `retried?`, `to?`, `left` |

### `promote`

`steps.promote` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/deploy.ts`](../../kits/software-engineering/src/deploy.ts). Called by Deploy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `target` | `string` | yes |  |
| `rollback` | `boolean` | yes |  |
| `repository` | `string` | yes |  |
| `previous` | `string` | no |  |
| `images` | `BuiltImages` | no |  |
| `deployEvent` | `string` | yes |  |
| `timeoutMinutes` | `number` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ status: 'deployed' \| 'published' \| 'rolled_back' \| 'deploy_failed' \| 'rollback_failed' \| 'export_failed' \| 'timed_out' \| 'not_deployed'; reason: string; tag: string; target: string; previous?: string \| null; rollback?: boolean \| null; takesAway?: ({ number, title, url })[] \| null; leftUndeployed?: boolean \| null; promoted?: ({ target, status })[] \| null; stoppedBefore?: string \| null; unsettled?: string[] \| null }` |

### `gate`

`steps.gate` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `revision` | `string` | no | The commit to verify; the Run's base branch head when left out. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Gated` | result | `revision` |
| `GateFailed` | error | `reason`, `revision` |
| `ServicesNotStarted` | error | `reason`, `revision?` |

### `cut`

`steps.cut` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `input` | `{ stopAfter?, drafted?, approvedByCaller?, tag?, revision?, branch?, review?, land?, deliversInto?, taskId?, readyHead?, deploy?, deployTarget?, deployPromote?, deployEvent?, deployTimeoutMinutes?, repoBindingId?, releaseTrigger?, continues?, releaseScope?, closesMission?, candidate?, reopened?, scheme?, bumpPolicy?, bump?, prerelease?, prefix?, calverFormat?, bumpLabels?, fixedBump?, deliveryTarget?, deliversTo?, epic?, targetBranch? }` | yes |  |
| `revision` | `string` | yes | The commit to tag, or to land and tag the merge of. |
| `on` | `string` | no | The branch the revision lands on first, whose head the previous version is read on. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Cut` | result | `tag`, `previousTag`, `bump?`, `changeRequests`, `unlinked`, `truncated?` |
| `NothingToRelease` | error | `reason`, `tag?`, `taggedAt?` |
| `VersionTaken` | error | `reason` |

### `notes`

`steps.notes` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `cut` | `Cut` | yes |  |
| `revision` | `string` | yes | The commit the cut read, which the notes read history up to. |
| `releaseScope` | `{ kind, missionId, missionName?, plannedVersion?, milestoneId?, milestoneName?, tasks }` | no |  |
| `redraft` | `{ drafted, edit }` | no | The draft a person asked to change, and what they asked. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Drafted` | result | `title`, `notes` |

### `approve`

`steps.approve` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `notes` | `string` | yes |  |
| `intro` | `string` | no | Why it asks again, said before the Question. |
| `lands` | `{ source, target }` | no | The branch an approval lands, and where, before the merge is tagged. |
| `review` | `string` | no |  |
| `head` | `string` | yes | The revision it releases: the one the gate proved, or the merge. |
| `previousTag` | `string` | no | The previous release tag, null when this is the first release. |
| `changeRequests` | `({ id, number, title, url, mergedAt, tasks })[]` | no | The ChangeRequests the release ships, shown in the decision body. |
| `tasks` | `({ key, title })[]` | no | The Tasks the release ships, shown in the decision body. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Approved` | result |  |
| `Edit` | result | `edit` |
| `Rejected` | error | `reason` |

### `land`

`steps.land` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `source` | `string` | yes |  |
| `target` | `string` | yes |  |
| `gated` | `string` | yes | The revision of `source` the gate proved. |
| `repoBindingId` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Landed` | result | `revision`, `changeRequest?`, `squashed?` |
| `NothingToLand` | result | `revision` |
| `NotLanded` | error | `reason`, `changeRequest?` |

### `ready`

`steps.ready` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `target` | `string` | yes |  |
| `promote` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `DeployReady` | result |  |
| `DeployNotReady` | error | `reason` |

### `publish`

`steps.publish` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `revision` | `string` | yes |  |
| `title` | `string` | yes |  |
| `notes` | `string` | yes |  |
| `prerelease` | `boolean` | no |  |
| `previousTag` | `string` | no |  |
| `branch` | `string` | no | The branch the revision is on, for the Release record; the Run's base branch when left out. |
| `squashed` | `boolean` | no | The forge squashed the branch landed to make the revision, for the Release record. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Published` | result | `tag`, `revision`, `url` |
| `TagTaken` | error | `tag`, `reason`, `releasedByOther` |
| `Rejected` | error | `reason` |

### `adopt`

`steps.adopt` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `revision` | `string` | yes | The commit the tag points at. |
| `title` | `string` | yes |  |
| `notes` | `string` | yes | The Release's notes, unless the forge has a release of the tag. |
| `previousTag` | `string` | no |  |
| `branch` | `string` | no | The branch the tag is on, for the Release record; the Run's base branch when left out. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Adopted` | result | `tag`, `revision`, `url?` |

### `deploy`

`steps.deploy` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release.ts`](../../kits/software-engineering/src/release.ts). Called by Release.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tag` | `string` | yes |  |
| `target` | `string` | yes |  |
| `promote` | `boolean` | no |  |
| `previous` | `string` | no |  |
| `deployEvent` | `string` | no |  |
| `deployTimeoutMinutes` | `number` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Deployed` | result | `status`, `reason` |
| `NotDeployed` | error | `reason` |
| `DeployFailed` | error | `status`, `reason`, `leftUndeployed?` |

### `trainWatched`

`steps.trainWatched` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/train.ts`](../../kits/software-engineering/src/train.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `branch` | `string` | yes |  |
| `target` | `string` | yes |  |
| `revision` | `string` | yes |  |
| `rerun` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TrainGreen` | result | `ran`, `unrequired?` |
| `TrainFailing` | result | `checks`, `unrequired?` |
| `TrainOff` | result | `reason`, `single?`, `rerunRefused?` |

### `trainVerified`

`steps.trainVerified` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/train.ts`](../../kits/software-engineering/src/train.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `revision` | `string` | yes |  |
| `checks` | `string[]` | yes |  |
| `tier` | `'inner' \| 'gate' \| 'all' \| 'landing'` | no |  |
| `again` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TrainGreen` | result | `ran`, `unrequired?` |
| `TrainFailing` | result | `checks`, `unrequired?` |
| `TrainOff` | result | `reason`, `single?`, `rerunRefused?` |

### `trainChecked`

`steps.trainChecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/train.ts`](../../kits/software-engineering/src/train.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `branch` | `string` | yes |  |
| `target` | `string` | yes |  |
| `revision` | `string` | yes |  |
| `gate` | `{ forge, checks, tier? }` | yes |  |
| `rerun` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TrainGreen` | result | `ran`, `unrequired?` |
| `TrainFailing` | result | `checks`, `unrequired?` |
| `TrainOff` | result | `reason`, `single?`, `rerunRefused?` |

### `trainRechecked`

`steps.trainRechecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/train.ts`](../../kits/software-engineering/src/train.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `branch` | `string` | yes |  |
| `target` | `string` | yes |  |
| `revision` | `string` | yes |  |
| `gate` | `{ forge, checks, tier? }` | yes |  |
| `failing` | `TrainFailing` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TrainGreen` | result | `ran`, `unrequired?` |
| `TrainFailing` | result | `checks`, `unrequired?` |
| `TrainOff` | result | `reason`, `single?`, `rerunRefused?` |

### `trainTargetChecked`

`steps.trainTargetChecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/train.ts`](../../kits/software-engineering/src/train.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `target` | `string` | yes |  |
| `targetHead` | `string` | yes |  |
| `gate` | `{ forge, checks, tier? }` | yes |  |
| `failing` | `string[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ red: string[]; readAt?: string \| null }` |
| `TrainOff` | result | `reason`, `single?`, `rerunRefused?` |

### `prefixChecked`

`steps.prefixChecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/train.ts`](../../kits/software-engineering/src/train.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `branch` | `string` | yes |  |
| `target` | `string` | yes |  |
| `targetHead` | `string` | yes |  |
| `heads` | `string[]` | yes |  |
| `revision` | `string` | yes |  |
| `gate` | `{ forge, checks, tier? }` | yes |  |
| `failing` | `string[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TrainGreen` | result | `ran`, `unrequired?` |
| `TrainFailing` | result | `checks`, `unrequired?` |
| `TrainOff` | result | `reason`, `single?`, `rerunRefused?` |

### `trainTested`

`steps.trainTested` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/train.ts`](../../kits/software-engineering/src/train.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `target` | `string` | yes |  |
| `cars` | `({ changeRequestId, head })[]` | yes |  |
| `gate` | `{ forge, checks, tier? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TrainTested` | result | `targetHead`, `riders`, `evicted?`, `unrequired?` |
| `TrainTargetRed` | result | `targetHead`, `checks`, `readAt?` |
| `TrainOff` | result | `reason`, `single?`, `rerunRefused?` |

### `stopLeftToPerson`

`steps.stopLeftToPerson` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `boolean` |

### `stopAsked`

`steps.stopAsked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `reason` | `string` | yes |  |
| `handsBack` | `boolean` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TryAgain` | result |  |
| `LeftStopped` | result |  |
| `Unanswered` | result |  |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |

### `handedBack`

`steps.handedBack` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `reason` | `string` | yes |  |
| `open` | `string` | yes |  |
| `review` | `{ reviewed, earlier, scope? }` | no |  |
| `byPerson` | `true` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `roundAllowed`

`steps.roundAllowed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `kind` | `'ci-fix' \| 'head-fix'` | yes |  |
| `taken` | `number` | yes |  |
| `limit` | `number` | yes |  |
| `standing` | `string` | yes |  |
| `waits` | `{ charge, at }` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `RoundTaken` | result | `limit` |
| `RoundsSpent` | result | `byPerson?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |

### `pushSeen`

`steps.pushSeen` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `fixedFrom` | `{ head, changed, looks }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `Onward` | result | `at` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `reviewReused`

`steps.reviewReused` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `reviewed` | `{ review, notRun? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `Onward` | result | `at` |

### `caughtUp`

`steps.caughtUp` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `head` | `string` | yes |  |
| `targetHead` | `string` | no |  |
| `forBlocker` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `targetChecked`

`steps.targetChecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ failed: string[]; passed: string[]; stopped?: { stopped, summary } \| null }` |

### `targetReread`

`steps.targetReread` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `repository` | `string` | no |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `recheck` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TargetMoved` | result |  |
| `Rechecked` | result | `passing` |
| `Waited` | result | `woke?` |

### `belowChecked`

Not exported: another Step of [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts) calls it. Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `revision` | `string` | yes |  |
| `checks` | `string[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `({ name, status, why? })[]` |

### `redTargetTraced`

Not exported: another Step of [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts) calls it. Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ checks: string[]; unconfirmed?: string[] \| null; stoppedBy?: string \| null; targetHead?: string \| null; introduced?: { commit, subject?, changeRequest? } \| null; failingBelow: number; onForge?: boolean \| null }` |

### `redTargetRaised`

Not exported: another Step of [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts) calls it. Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ told: string; taskKey?: string \| null }` |

### `waitedOut`

`steps.waitedOut` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `why` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `failureRechecked`

`steps.failureRechecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `recordStale` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Onward` | result | `at`, `stale?`, `passedIn?` |
| `FailedAgain` | result | `checks`, `stopped?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |

### `ciFixAimed`

`steps.ciFixAimed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `failedAgain` | `({ name, failedTests })[]` | no |  |
| `inQueue` | `true` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `null` |

### `ciFixOverran`

`steps.ciFixOverran` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `failedAgain` | `({ name, failedTests })[]` | no |  |
| `step` | `string` | yes |  |
| `time` | `{ workedMillis, waitedMillis, otherWaitMillis? }` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |

### `ciFixed`

`steps.ciFixed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `target` | `string` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `onTarget` | `{ failed, passed, stopped? }` | yes |  |
| `failedAgain` | `({ name, failedTests })[]` | no |  |
| `stoppedAgain` | `{ stopped, summary }` | no |  |
| `inQueue` | `true` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ verdict: 'fixed' \| 'pre_existing' \| 'flaky' \| 'infrastructure'; summary: string; reran?: { revision, passed } }` |

### `reran`

`steps.reran` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `summary` | `string` | yes |  |
| `rerun` | `{ revision, passed }` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `replied`

`steps.replied` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequestId` | `string` | yes |  |
| `threadId` | `string` | yes |  |
| `reply` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `null` |

### `answered`

`steps.answered` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `Onward` | result | `at` |

### `filesReviewed`

`steps.filesReviewed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `files` | `{ files, synced, sync, from?, earlier, reviewed? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Wanted` | result | `at`, `head`, `findings`, `subject`, `files?`, `scope?`, `handBack` |
| `Passed` | result | `at`, `approved` |

### `headReviewed`

`steps.headReviewed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `which` | `string` | yes |  |
| `unasked` | `boolean` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Wanted` | result | `at`, `head`, `findings`, `subject`, `files?`, `scope?`, `handBack` |
| `Passed` | result | `at`, `approved` |
| `Left` | result | `at` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |

### `headFixed`

`steps.headFixed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `subject` | `string` | yes |  |
| `blocking` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[]` | yes |  |
| `files` | `boolean` | yes | It fixes what a review of the files a catch-up changed found. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ summary: string; changed: boolean }` |

### `targetVerified`

`steps.targetVerified` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `targetHead` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TargetPassed` | result | `at` |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `targetLooked`

`steps.targetLooked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `watching` | `Watching` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Watching` | result | `at`, `since?` |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `targetWatched`

`steps.targetWatched` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `ready` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `landingTried`

`steps.landingTried` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `landing` | `{ taskId, key, branch, defaultBranch, subTasksDone, done, own? }` | yes |  |
| `repository` | `string` | no |  |
| `last` | `boolean` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ status: string; reason: string }` |

### `epicLanded`

`steps.epicLanded` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `landing` | `{ taskId, key, branch, defaultBranch, subTasksDone, done, own? }` | yes |  |
| `repository` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ status: string; reason: string }` |

### `released`

`steps.released` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `fixRounds` | `number` | yes |  |
| `revision` | `string` | yes |  |
| `review` | `string` | no |  |
| `epic` | `{ taskId, key, branch, defaultBranch, subTasksDone, done, own? }` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ status: 'merged' \| 'ready' \| 'needs_you' \| 'handed_back'; reason: string; fixRounds: number; replies: number; passes?: number \| null; revision?: string \| null; reused?: ({ review, head })[] \| null; unrequired?: ({ head, checks, unsigned? })[] \| null; unsettled?: string[] \| null; notStarted?: string \| null; conflicts?: string[] \| null; release?: { runStatus, reason, tag? } \| null; releaseWhen?: { trigger, layer, fallback? } \| null; deliversTo?: { target, layer } \| null; backports?: ({ mergedChangeRequestId, branch, title, source })[] \| null; backportsUnread?: string \| null; backported?: ({ branch, status, reason })[] \| null; epicLanding?: { status, reason } \| null; handBack?: { changeRequestId, words, taskId?, branch?, reviewed?, earlier?, outOfScopeFindings?, scope? } \| null }` |

### `backportStarted`

`steps.backportStarted` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `branch` | `string` | yes |  |
| `auto` | `boolean` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ branch: string; status: string; reason: string }` |

### `backported`

`steps.backported` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `backportTo` | `string[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ backports?: ({ mergedChangeRequestId, branch, title, source })[] \| null; backportsUnread?: string \| null; backported?: ({ branch, status, reason })[] \| null }` |

### `pushShown`

`steps.pushShown` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `pushed` | `{ head, stale, by }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |

### `blockerRechecked`

`steps.blockerRechecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `blocker` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `forgeRechecked`

`steps.forgeRechecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `poll` | `number` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `ForgePolled` | result | `woke?`, `read?` |

### `heldReady`

`steps.heldReady` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `head` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |

### `conflictLooked`

`steps.conflictLooked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `head` | `string` | yes |  |
| `waiting` | `StillAhead` | yes |  |
| `waitingFrom` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `StillAhead` | result | `moved`, `decided`, `since?`, `ahead?` |
| `Again` | result | `at`, `read?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |

### `queueLooked`

`steps.queueLooked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequestId` | `string` | yes |  |
| `since` | `string` | no |  |
| `enteredAt` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `QueueLooked` | result | `status`, `withTarget?`, `ahead?`, `revision?`, `why?`, `failedChecks?`, `readAt?` |

### `queueFailureWeighed`

`steps.queueFailureWeighed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Onward` | result | `at` |
| `CiFixDue` | result | `at`, `pipeline`, `onTarget`, `handBack`, `rechecked?`, `failedAgain?`, `stoppedAgain?`, `inQueue?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `queueFailureCleared`

`steps.queueFailureCleared` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `summary` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |

### `queueLanded`

`steps.queueLanded` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `queued` | `boolean` | yes |  |
| `needsTarget` | `boolean` | no |  |
| `readAt` | `string` | no |  |
| `review` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `Landed` | result | `at`, `revision`, `review?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `outOfQueue`

Not exported: another Step of [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts) calls it. Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `conflicts` | `boolean` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Onward` | result | `at` |
| `Again` | result | `at`, `read?` |
| `Landed` | result | `at`, `revision`, `review?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `carLanded`

`steps.carLanded` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `review` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `Landed` | result | `at`, `revision`, `review?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `landedInLine`

`steps.landedInLine` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `review` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Onward` | result | `at` |
| `Again` | result | `at`, `read?` |
| `Landed` | result | `at`, `revision`, `review?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |

### `mergedOnTurn`

`steps.mergedOnTurn` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `pipeline` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | yes |  |
| `approvedBy` | `{ type, payload }` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `Landed` | result | `at`, `revision`, `review?` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |
| `PipelineFailed` | error | `head`, `jobs`, `target?`, `pipeline` |
| `PipelineCanceled` | error | `head`, `pipeline` |
| `PipelineNotRun` | error | `head`, `reason` |
| `Unapproved` | error | `head`, `why` |
| `Conflict` | error | `files`, `reason` |

### `looked`

`steps.looked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/conductor.ts`](../../kits/software-engineering/src/conductor.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `charge` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, target, hold, merge, level?, head?, taskId?, notRun?, notRunAccepted?, unattended?, maxCycles, releaseWhen, deliversTo? }` | yes |  |
| `at` | `{ repository?, answered, reranHeads, ranOnRunner, leftToPerson, headFindings, headFindingsAt?, headScope?, outOfScopeFindings, unranAt, replies, stalledAt?, stalls, unreviewed?, reviewOnceShown?, pipelineFirst?, reviewedHeads, reused, reuseTried, approvalOf, notCarried?, unrequired?, behind, freshMergeDue?, pushed?, fixedFrom?, syncedFor, blockerSynced, blockerRechecks, lastSync?, targetChecked?, turn?, baton?, evictions?, queueFailed?, queueConflicts?, queueRefused?, caughtUpFrom?, passedOnRerun?, recheckedHeads?, redTarget?, redRaised?, mergeAgreed? }` | yes |  |
| `cycle` | `number` | yes |  |
| `read` | `{ head, status, source, jobs, readAt?, runnerChecks?, targetChecks?, profileUnread?, approved?, reviewed?, repository?, sourceBranch?, targetBranch?, draft?, conflicts?, needsRebase?, behind?, forgeChecksRequired?, unrequired?, missingSignOff?, target? }` | no | The read the last look ended on. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Again` | result | `at`, `read?` |
| `Landed` | result | `at`, `revision`, `review?` |
| `CiFixDue` | result | `at`, `pipeline`, `onTarget`, `handBack`, `rechecked?`, `failedAgain?`, `stoppedAgain?`, `inQueue?` |
| `Wanted` | result | `at`, `head`, `findings`, `subject`, `files?`, `scope?`, `handBack` |
| `NeedsYou` | result | `at`, `reason`, `conflicts?`, `byPerson?`, `unread?` |
| `Ready` | result | `at`, `reason` |
| `MergedElsewhere` | result | `at`, `reason`, `unread?` |
| `HandedBack` | result | `at`, `reason`, `handBack`, `byPerson?` |
| `PipelineFailed` | error | `head`, `jobs`, `target?`, `pipeline` |
| `PipelineCanceled` | error | `head`, `pipeline` |
| `PipelineNotRun` | error | `head`, `reason` |
| `Unapproved` | error | `head`, `why` |
| `Conflict` | error | `files`, `reason` |

### `relanded`

`steps.relanded` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/landed.ts`](../../kits/software-engineering/src/landed.ts). Called by Backport, Build, Land, Land epic, Revert, Sweep.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `landing` | `{ changeRequestId, changeRequestNumber?, builtHead?, look?, findings?, taskId?, merge?, hold?, level?, freshMerge?, head?, notRun?, notRunAccepted?, unattended?, branch?, maxCycles?, releaseTrigger?, backportTo?, offersBackports?, deliveryTarget?, deliversTo?, epic?, targetBranch? }` | yes | Conductor's Input. |
| `reason` | `string` | yes | Why Kitman started no Conductor. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `ConductorUnpublished` | result | `reason` |
| (untagged) | result | `{ status: 'merged' \| 'ready' \| 'needs_you' \| 'handed_back'; reason: string; fixRounds: number; replies: number; passes?: number \| null; revision?: string \| null; reused?: ({ review, head })[] \| null; unrequired?: ({ head, checks, unsigned? })[] \| null; unsettled?: string[] \| null; notStarted?: string \| null; conflicts?: string[] \| null; release?: { runStatus, reason, tag? } \| null; releaseWhen?: { trigger, layer, fallback? } \| null; deliversTo?: { target, layer } \| null; backports?: ({ mergedChangeRequestId, branch, title, source })[] \| null; backportsUnread?: string \| null; backported?: ({ branch, status, reason })[] \| null; epicLanding?: { status, reason } \| null; handBack?: { changeRequestId, words, taskId?, branch?, reviewed?, earlier?, outOfScopeFindings?, scope? } \| null }` |

### `landed`

`steps.landed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/landed.ts`](../../kits/software-engineering/src/landed.ts). Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequestId` | `string` | yes | The open ChangeRequest to see through to merge; the Run works on its branch. |
| `changeRequestNumber` | `string` | no | The forge's number for the ChangeRequest, used in the merge decision question and action label. |
| `builtHead` | `string` | no | The head revision built by the calling Build; `look` pairs and `findings` are shown in the merge decision only while the ChangeRequest is at this head. |
| `look` | `({ surface, commit?, outcome, reason?, pairs, findings, absenceUnproven? })[]` | no | What the calling Build's last review round saw of each Surface the change touches, before and after it, as Run Files. |
| `findings` | `({ id, severity, source, detail, settlement })[]` | no | Look and review findings from the calling Build, with severity and how each was settled. |
| `taskId` | `string` | no | The Task the ChangeRequest delivers, whose release trigger and delivery target the Run uses. |
| `notRun` | `string[]` | no | Why each test verify never ran is unverified, for the person asked whether to merge. |
| `branch` | `string` | no | The target branch, for merging it in on a conflict, when Kitman does not say the ChangeRequest's own. |
| `deliveryTarget` | `'default_branch' \| 'epic_branch'` | no | This Run's own delivery target, over its Mission's, Team's and Workspace's; `default_branch` ships a hotfix. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ status: 'merged' \| 'ready' \| 'needs_you' \| 'handed_back'; reason: string; fixRounds: number; replies: number; passes?: number \| null; revision?: string \| null; reused?: ({ review, head })[] \| null; unrequired?: ({ head, checks, unsigned? })[] \| null; unsettled?: string[] \| null; notStarted?: string \| null; conflicts?: string[] \| null; release?: { runStatus, reason, tag? } \| null; releaseWhen?: { trigger, layer, fallback? } \| null; deliversTo?: { target, layer } \| null; backports?: ({ mergedChangeRequestId, branch, title, source })[] \| null; backportsUnread?: string \| null; backported?: ({ branch, status, reason })[] \| null; epicLanding?: { status, reason } \| null; handBack?: { changeRequestId, words, taskId?, branch?, reviewed?, earlier?, outOfScopeFindings?, scope? } \| null }` |

### `reviewed`

`steps.reviewed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/rallied.ts`](../../kits/software-engineering/src/rallied.ts). Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `base` | `string` | no | What each Review diffs against; the target's commit the round merged in when left out. |
| `target` | `string` | no | The branch to merge in before each review; the default branch when left out. |
| `outcome` | `'feature' \| 'bug' \| 'refactor' \| 'investigation' \| 'docs' \| 'migration' \| 'performance'` | no | The Outcome the change must prove. |
| `claims` | `string[]` | yes | What the change is claimed to do so far, for Review to check. |
| `suggested` | `({ name, command, workingDirectory?, partOf? })[]` | yes | Checks to run when the repository resolves none. |
| `extra` | `({ name, command, workingDirectory?, partOf? })[]` | no | Checks to run on every head besides the repository's own, such as a bug's reproducing check. |
| `reproducing` | `{ name, command, workingDirectory?, partOf? }` | no | The bug's reproducing check, also in `extra`, which runs one test: the fixer re-binds it when it renames or moves that test, each fix is refused when it runs no test there, on a head where it runs no test the fixer is asked to re-bind it once before the round is refused, and where the checkout lacks its test runner a person is asked to set it up. |
| `conclusion` | `{ text, sources }` | no | An investigation's conclusion, which each Review checks as a claim and the fixer gives anew when a fix changes it. Not given with `reproducing`, which only a bug has. |
| `fixer` | `string` | yes | The Loop's name for the agent that fixes or rebuts, and settles a conflict merging the target in. |
| `reviewed` | `string` | no | The head an earlier review read, whose fix the first round reviews. |
| `earlier` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[]` | no | That earlier review's open findings, which the first round checks. |
| `verified` | `{ revision, tree, passed, unchanged?, checks, proof?, environment?, skipped?, runnable? }` | no | A head the caller verified, which the first round reviews as it is: it merges no target in and verifies nothing, so `base` is required. |
| `deliveredBy` | `string` | no | The ChangeRequest the change delivers, for Review to read its Task's Out of scope list. |
| `outOfScopeFindings` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats?, item, problem? })[]` | no | Earlier reviews' findings kept apart as out of scope. |
| `unmetCriteria` | `string[]` | no | The acceptance criteria the implementer answered not met, for the scope seat to judge. |
| `metCriteria` | `string[]` | no | The acceptance criteria the implementer answered met. |
| `afterMergeCriteria` | `string[]` | no | The acceptance criteria the implementer answered can only be seen once merged. |
| `unsplitCriteria` | `string[]` | no | The acceptance criteria the implementer answered split that no Task took, which each Review judges, with or without an Out of scope list. |
| `scope` | `{ met, unmet, reported?, outOfScope?, criteria?, afterMerge?, gaps?, judged? }` | no | That earlier review's scope judgement, which the first round judges again. |
| `answeredCriteria` | `string[]` | no | The Task's acceptance criteria as Kitman read them when the implementer answered them. With it, each round reads them again before its Review, which judges them as the Task has them then. |
| `judgedCriteria` | `string[]` | no | The Task's acceptance criteria the earlier review that gave `earlier` and `scope` judged; when the Task has others now, the first round judges them afresh. |
| `look` | `{ described, looker }` | no | Looks at each Surface the change touches, beside each Review, at the commits the round pinned; no Look when left out. The calling Loop needs the `surfaces` capability. |
| `round` | `number` | yes |  |
| `maxRounds` | `number` | no | The rounds the rally has before it stops. |
| `loopRound` | `number` | no | The Loop round number for the Review; `round` when left out. |
| `rebuttals` | `({ findingId, reason })[]` | yes | For the reviewers to judge. |
| `previousLook` | `({ surface, commit?, outcome, reason?, pairs, findings, absenceUnproven? })[]` | no | The last round’s Look results, reused for Surfaces untouched since the commit each looked at. |
| `known` | `{ head, shown }` | no | A head already reviewed, and what the fixer was told of its failing checks; a head with its tree and evidence, and no failure the fixer was not told of, is not reviewed again. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Reviewed` | result | `head`, `rebound?`, `conflict?`, `findings`, `verdicts`, `scope?`, `outOfScopeFindings?`, `criteria?`, `review`, `looked?` |
| `SameEvidence` | result | `head`, `rebound?`, `conflict?` |
| `Unchanged` | result | `head`, `reverted` |
| `BaseUnpinned` | error | `message` |

### `fixed`

`steps.fixed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/rallied.ts`](../../kits/software-engineering/src/rallied.ts). Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `fixer` | `string` | yes | The Loop's name for the agent that fixes or rebuts, and settles a conflict merging the target in. |
| `prompt` | `string` | yes |  |
| `rebuts` | `boolean` | yes | Whether the fixer may rebut a finding instead of fixing it. |
| `reproducing` | `{ name, command, workingDirectory?, partOf? }` | no | The bug's reproducing check, also in `extra`, which runs one test: the fixer re-binds it when it renames or moves that test, each fix is refused when it runs no test there, on a head where it runs no test the fixer is asked to re-bind it once before the round is refused, and where the checkout lacks its test runner a person is asked to set it up. |
| `conclusion` | `{ text, sources }` | no | An investigation's conclusion, which each Review checks as a claim and the fixer gives anew when a fix changes it. Not given with `reproducing`, which only a bug has. |
| `round` | `number` | no | The Loop round number for the fixer agent Step. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Fixed` | result | `claims`, `rebuttals`, `reproducing?`, `conclusion?` |

### `afterFix`

Not exported: another Step of [`kits/software-engineering/src/rallied.ts`](../../kits/software-engineering/src/rallied.ts) calls it. Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `afterFix` | `null` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `FixChecked` | result | `head?` |
| `Halted` | error | `reason`, `message`, `measurement?` |

### `rallied`

`steps.rallied` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/rallied.ts`](../../kits/software-engineering/src/rallied.ts). Called by Build, Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `base` | `string` | no | What each Review diffs against; the target's commit the round merged in when left out. |
| `target` | `string` | no | The branch to merge in before each review; the default branch when left out. |
| `outcome` | `'feature' \| 'bug' \| 'refactor' \| 'investigation' \| 'docs' \| 'migration' \| 'performance'` | no | The Outcome the change must prove. |
| `claims` | `string[]` | yes | What the change is claimed to do so far, for Review to check. |
| `suggested` | `({ name, command, workingDirectory?, partOf? })[]` | yes | Checks to run when the repository resolves none. |
| `extra` | `({ name, command, workingDirectory?, partOf? })[]` | no | Checks to run on every head besides the repository's own, such as a bug's reproducing check. |
| `reproducing` | `{ name, command, workingDirectory?, partOf? }` | no | The bug's reproducing check, also in `extra`, which runs one test: the fixer re-binds it when it renames or moves that test, each fix is refused when it runs no test there, on a head where it runs no test the fixer is asked to re-bind it once before the round is refused, and where the checkout lacks its test runner a person is asked to set it up. |
| `conclusion` | `{ text, sources }` | no | An investigation's conclusion, which each Review checks as a claim and the fixer gives anew when a fix changes it. Not given with `reproducing`, which only a bug has. |
| `fixer` | `string` | yes | The Loop's name for the agent that fixes or rebuts, and settles a conflict merging the target in. |
| `reviewed` | `string` | no | The head an earlier review read, whose fix the first round reviews. |
| `earlier` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[]` | no | That earlier review's open findings, which the first round checks. |
| `verified` | `{ revision, tree, passed, unchanged?, checks, proof?, environment?, skipped?, runnable? }` | no | A head the caller verified, which the first round reviews as it is: it merges no target in and verifies nothing, so `base` is required. |
| `deliveredBy` | `string` | no | The ChangeRequest the change delivers, for Review to read its Task's Out of scope list. |
| `outOfScopeFindings` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats?, item, problem? })[]` | no | Earlier reviews' findings kept apart as out of scope. |
| `unmetCriteria` | `string[]` | no | The acceptance criteria the implementer answered not met, for the scope seat to judge. |
| `metCriteria` | `string[]` | no | The acceptance criteria the implementer answered met. |
| `afterMergeCriteria` | `string[]` | no | The acceptance criteria the implementer answered can only be seen once merged. |
| `unsplitCriteria` | `string[]` | no | The acceptance criteria the implementer answered split that no Task took, which each Review judges, with or without an Out of scope list. |
| `scope` | `{ met, unmet, reported?, outOfScope?, criteria?, afterMerge?, gaps?, judged? }` | no | That earlier review's scope judgement, which the first round judges again. |
| `answeredCriteria` | `string[]` | no | The Task's acceptance criteria as Kitman read them when the implementer answered them. With it, each round reads them again before its Review, which judges them as the Task has them then. |
| `judgedCriteria` | `string[]` | no | The Task's acceptance criteria the earlier review that gave `earlier` and `scope` judged; when the Task has others now, the first round judges them afresh. |
| `look` | `{ described, looker }` | no | Looks at each Surface the change touches, beside each Review, at the commits the round pinned; no Look when left out. The calling Loop needs the `surfaces` capability. |
| `maxRounds` | `number` | yes | Review rounds before the rally stops. |
| `firstRound` | `number` | no | The Loop round number of the first review in this rally; 1 when left out. |
| `guidance` | `string` | no | What the fixer is told before the findings, such as what each fix has to keep. |
| `fixes` | `'open' \| 'blocking'` | no | What each round fixes; `open` when left out. `open`: every open finding and what Review finds not done of the Task, each fixed or rebutted, until the rally stops. `blocking`: what blocks alone, none of it rebutted, until nothing blocks or the last round; what Review finds not done is only reported, in `scope`. |
| `afterFix` | `null` | no | An Effect to run after each fix, before the round that reviews it. A head it gives, having verified it, is reviewed as `verified` is. Failing with `Halted` ends the rally. The journal holds null for it. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Settled` | result | `head`, `round`, `lastRound?`, `settled`, `scope?`, `criteria?`, `outOfScope`, `blockingCounts`, `review`, `claims`, `conflicts`, `reproducing?`, `conclusion?`, `look?` |
| `DisputeStands` | result | `head`, `round`, `lastRound?`, `settled`, `scope?`, `criteria?`, `outOfScope`, `blockingCounts`, `review`, `claims`, `conflicts`, `reproducing?`, `conclusion?`, `look?` |
| `FindingsReturned` | result | `head`, `round`, `lastRound?`, `settled`, `scope?`, `criteria?`, `outOfScope`, `blockingCounts`, `review`, `claims`, `conflicts`, `reproducing?`, `conclusion?`, `look?` |
| `RoundCap` | result | `head`, `round`, `lastRound?`, `settled`, `scope?`, `criteria?`, `outOfScope`, `blockingCounts`, `review`, `claims`, `conflicts`, `reproducing?`, `conclusion?`, `look?` |
| `Unchanged` | result | `head`, `reverted` |
| `BaseUnpinned` | error | `message` |
| `Halted` | error | `reason`, `message`, `measurement?` |

### `reproduced`

`steps.reproduced` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/reproduced.ts`](../../kits/software-engineering/src/reproduced.ts). Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `words` | `string` | no | What to build; the Task when left out. |
| `outcome` | `'feature' \| 'bug' \| 'refactor' \| 'investigation' \| 'docs' \| 'migration' \| 'performance'` | no | The Outcome the change must prove. |
| `domain` | `'frontend' \| 'design' \| 'backend' \| 'devops' \| 'performance' \| 'general'` | no | Primary work domain override for dynamic model routing. |
| `continuing` | `{ changeRequestId, number, url, branch, targetBranch, defaultBranch?, revision?, lastRunId?, lastRunStatus?, lastRunSummary? }` | no | The earlier Run whose branch this one continues. |
| `targetMerged` | `string` | no | The target branch merged into the continued branch before this check ran. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Reproduced` | result | `check`, `test`, `base`, `passedOnTarget?` |
| `BaseVerified` | result | `base` |
| `NotNeeded` | result |  |

### `baseLooked`

`steps.baseLooked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/blockers.ts`](../../kits/software-engineering/src/blockers.ts). Called by Build, Errand, Hillclimb, Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticket` | `{ taskId, repoBindingId? }` | no | A ticket of this plan; the Run's own Task when left out. |
| `told` | `string` | yes | The blockers the Run said last that it waits for. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `NoneElsewhere` | result |  |
| `BlockersHeld` | result | `base`, `blockers` |
| `BaseBehind` | result | `base`, `from`, `blockers` |
| `StillMissing` | result | `told` |

### `blockersAwaited`

`steps.blockersAwaited` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/blockers.ts`](../../kits/software-engineering/src/blockers.ts). Called by Build, Errand, Hillclimb, Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticket` | `{ taskId, repoBindingId? }` | no | A ticket of this plan; the Run's own Task when left out. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `NoneElsewhere` | result |  |
| `BlockersHeld` | result | `base`, `blockers` |
| `BaseBehind` | result | `base`, `from`, `blockers` |

### `standing`

`steps.standing` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/standing.ts`](../../kits/software-engineering/src/standing.ts). Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequest` | `{ id, number, url }` | yes | The open ChangeRequest. |
| `unsettled` | `string[] \| null` | yes | What still stands on it, one line each. The journal holds null for it. |
| `revision` | `string` | yes | The head the last review read, whose fix a rebuild's first review reviews. |
| `findings` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[] \| null` | no |  |
| `outOfScopeFindings` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats?, item, problem? })[] \| null` | no |  |
| `scope` | `{ met, unmet, reported?, outOfScope?, criteria?, afterMerge?, gaps?, judged? }` | no | That review's scope judgement, which a rebuild's first review judges again. |
| `blockingCounts` | `number[]` | no | Each Review round's blocking count, first to last: none builds again when they are not converging. |
| `criteria` | `string[]` | no | The Task's acceptance criteria the last review judged; left out for a Build without a Task. When the Task has others once the Question is answered, what stands is judged again, not acted on. |
| `minorsTask` | `{ taskId, taskKey }` | no | The follow-up Task the Build filed its minor findings in, which a rebuild names in its report. |
| `again` | `boolean` | yes | Whether it may build again, unless its Review rounds were not converging; when not, it may be marked blocked instead. |
| `build` | `{ words?, taskId?, repoBindingId?, outcome?, maxRounds?, deliversTo? }` | yes | The Build's own Input, which a rebuild is given too. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `TakenOver` | result |  |
| `Rebuilt` | result | `built`, `rejudged?` |
| `RebuildUnchanged` | result | `built` |
| `BuildBlocked` | error | `message` |

### `split-filed`

Not exported: another Step of [`kits/software-engineering/src/build.ts`](../../kits/software-engineering/src/build.ts) calls it. Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `position` | `number` | yes |  |
| `criteria` | `string[]` | yes |  |
| `body` | `string` | yes |  |
| `outcome` | `'feature' \| 'bug' \| 'refactor' \| 'investigation' \| 'docs' \| 'migration' \| 'performance'` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ split?: { criteria, taskId?, taskKey? } \| null }` |

### `show-task`

Not exported: another Step of [`kits/software-engineering/src/build.ts`](../../kits/software-engineering/src/build.ts) calls it. Called by Build.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `position` | `number` | yes |  |
| `url` | `string` | yes |  |
| `criterion` | `string` | yes |  |
| `detail` | `string` | yes |  |
| `merge` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ taskId: string; taskKey: string }` |

### `ranged`

`steps.ranged` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/review.ts`](../../kits/software-engineering/src/review.ts). Called by Review.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `input` | `{ changeRequestId?, base?, head?, files?, since?, approved?, failing?, notRun?, reviewed?, earlier?, deliveredBy?, rebuttals?, outcome?, round?, claims?, scope?, verifying?, outOfScopeFindings?, unmetCriteria?, metCriteria?, afterMergeCriteria?, taskCriteria?, taskOutOfScope?, taskSplit?, taskSplitAsked?, unsplitCriteria?, criteriaEdited?, next?, deliveryTarget?, deliversTo?, epic?, targetBranch? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Ranged` | result | `base`, `head`, `branches?`, `forgeChecksRequired?`, `epic?` |
| `ReviewTargetMissing` | error | `message` |
| `ReviewBaseUnpinned` | error | `message` |
| `ReviewDiffEmpty` | error | `message` |

### `checked`

`steps.checked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/review.ts`](../../kits/software-engineering/src/review.ts). Called by Review.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `input` | `{ changeRequestId?, base?, head?, files?, since?, approved?, failing?, notRun?, reviewed?, earlier?, deliveredBy?, rebuttals?, outcome?, round?, claims?, scope?, verifying?, outOfScopeFindings?, unmetCriteria?, metCriteria?, afterMergeCriteria?, taskCriteria?, taskOutOfScope?, taskSplit?, taskSplitAsked?, unsplitCriteria?, criteriaEdited?, next?, deliveryTarget?, deliversTo?, epic?, targetBranch? }` | yes |  |
| `range` | `Ranged` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Checked` | result | `failing`, `notRun` |

### `seated`

`steps.seated` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/review.ts`](../../kits/software-engineering/src/review.ts). Called by Review.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `input` | `{ changeRequestId?, base?, head?, files?, since?, approved?, failing?, notRun?, reviewed?, earlier?, deliveredBy?, rebuttals?, outcome?, round?, claims?, scope?, verifying?, outOfScopeFindings?, unmetCriteria?, metCriteria?, afterMergeCriteria?, taskCriteria?, taskOutOfScope?, taskSplit?, taskSplitAsked?, unsplitCriteria?, criteriaEdited?, next?, deliveryTarget?, deliversTo?, epic?, targetBranch? }` | yes |  |
| `range` | `Ranged` | yes |  |
| `checks` | `Checked` | yes |  |
| `seat` | `{ name, skill, focus }` | yes |  |
| `reviewers` | `number` | yes | How many seats review. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ summary: string; findings: ({ severity, file, line, subject?, detail, basis?, cites?, approvedCode?, rule?, checked?, outsideFix?, outOfScope? } \| { severity, file?, line?, subject, detail, basis?, cites?, approvedCode?, rule?, checked?, outsideFix?, outOfScope? })[]; verdicts?: ({ findingId, accepted })[] \| null; scope?: { met, unmet, reported?, criteria? } \| null; followUps?: ({ id, status, severity?, basis?, cites?, outOfScope? })[] \| null }` |

### `judged`

`steps.judged` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/review.ts`](../../kits/software-engineering/src/review.ts). Called by Review.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `input` | `{ changeRequestId?, base?, head?, files?, since?, approved?, failing?, notRun?, reviewed?, earlier?, deliveredBy?, rebuttals?, outcome?, round?, claims?, scope?, verifying?, outOfScopeFindings?, unmetCriteria?, metCriteria?, afterMergeCriteria?, taskCriteria?, taskOutOfScope?, taskSplit?, taskSplitAsked?, unsplitCriteria?, criteriaEdited?, next?, deliveryTarget?, deliversTo?, epic?, targetBranch? }` | yes |  |
| `range` | `Ranged` | yes |  |
| `checks` | `Checked` | yes |  |
| `outputs` | `({ seat, output })[]` | yes | Each seat's review, in the seats' order, and what the program found itself. |
| `repoBindingId` | `string` | no | This Run repository id, used to search earlier review findings in the same repository. |
| `excludeRootRunId` | `string` | no | This Run lineage's root Run id, excluded from earlier review finding search. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Reviewed` | result | `findings`, `blocking`, `scope?`, `failing?`, `summary`, `approvedFindings?`, `outOfScopeFindings?`, `followUps`, `verdicts`, `artifactId`, `approval?`, `fresh`, `earlierFindings?` |

### `followedUp`

`steps.followedUp` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/review.ts`](../../kits/software-engineering/src/review.ts). Called by Review.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `input` | `{ changeRequestId?, base?, head?, files?, since?, approved?, failing?, notRun?, reviewed?, deliveredBy?, rebuttals?, outcome?, round?, claims?, scope?, verifying?, outOfScopeFindings?, unmetCriteria?, metCriteria?, afterMergeCriteria?, taskCriteria?, taskOutOfScope?, taskSplit?, taskSplitAsked?, unsplitCriteria?, criteriaEdited?, next?, deliveryTarget?, deliversTo?, epic?, targetBranch? }` | yes |  |
| `range` | `Ranged` | yes |  |
| `checks` | `Checked` | yes |  |
| `changeRequestId` | `string` | yes |  |
| `reviewed` | `Reviewed` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Posted` | result | `choice`, `detail?` |
| `Fixed` | result | `choice`, `detail?` |
| `Built` | result | `choice`, `detail?` |
| `Done` | result | `choice`, `detail?` |

### `approved`

`steps.approved` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/approved.ts`](../../kits/software-engineering/src/approved.ts). Called by Conductor.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `changeRequestId` | `string` | yes |  |
| `head` | `string` | yes | The head to approve. |
| `target` | `string` | no | The branch the ChangeRequest merges into, which the Review diffs against; the default branch when left out. |
| `approved` | `string` | no | The last approved head, other than `head`: the Review reads only what changed since it. |
| `unreviewed` | `{ files, caughtUp, sync }` | no | The files a catch-up merge settled or rewrote, as `level`'s `CaughtUp` names them. |
| `which` | `string` | no | What the head is, as the Question to review it names it, such as "the head whose pipeline passed". |
| `unasked` | `boolean` | no | Has Kitman review the head without asking whether to, as for a catch-up merge a Run told to merge pushed. |
| `notRun` | `string[]` | no | Why each test verify never ran is unverified, besides those verify at the head finds. |
| `earlier` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats? })[]` | no | An earlier review's findings, for a Review of the fix for them. |
| `reviewed` | `string` | no | The head that earlier review read. |
| `scope` | `{ met, unmet, reported?, outOfScope?, criteria?, afterMerge?, gaps?, judged? }` | no | That earlier review's scope judgement, for a Review of the whole change or what changed since. |
| `outOfScopeFindings` | `({ severity, file, line, subject?, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis?, cites?, id, seats, blockingSeats?, item, problem? } \| { severity, file?, line?, subject, detail, basis, cites?, id, seats, blockingSeats?, item, problem? })[]` | no | Earlier reviews' findings kept apart as out of scope. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Approved` | result | `head`, `approval?`, `outOfScopeFindings?` |
| `LeftToPerson` | error | `head`, `why`, `notRun?`, `review?`, `outOfScopeFindings?` |
| `ChangesWanted` | error | `findings`, `scope?`, `outOfScopeFindings?` |
| `ApprovalRefused` | error | `head`, `reason`, `outOfScopeFindings?` |

### `done`

`steps.done` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/errand.ts`](../../kits/software-engineering/src/errand.ts). Called by Errand.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `words` | `string` | yes | What to just do. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Done` | result | `summary`, `changed`, `title?`, `checks?` |
| `Blocked` | result | `summary` |
| `TooBig` | result | `summary` |

### `discovered`

`steps.discovered` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hillclimb.ts`](../../kits/software-engineering/src/hillclimb.ts). Called by Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `focus` | `string` | no | What to make faster; the journeys that matter most when left out. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Discovered` | result | `stack`, `journeys`, `telemetry`, `opportunities` |

### `harnessed`

`steps.harnessed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hillclimb.ts`](../../kits/software-engineering/src/hillclimb.ts). Called by Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `journeys` | `({ name, objective })[]` | yes |  |
| `target` | `string` | no | The branch to merge in first; the default branch when left out. |
| `threshold` | `number` | no |  |
| `tolerance` | `number` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Calibrated` | result | `summary`, `plan`, `baseline` |
| `TooNoisy` | result | `summary`, `baseline`, `reason` |

### `climbed`

`steps.climbed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hillclimb.ts`](../../kits/software-engineering/src/hillclimb.ts). Called by Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `cycle` | `number` | yes |  |
| `start` | `string` | yes | The head the cycle starts from, which the gain is measured over. |
| `opportunities` | `({ title, detail, evidence, external? })[]` | yes |  |
| `tried` | `string[]` | yes | What earlier cycles tried, a line each. |
| `plan` | `{ command, prepare?, workingDirectory?, warmup?, metrics }` | yes |  |
| `threshold` | `number` | no |  |
| `tolerance` | `number` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Kept` | result | `summary`, `reason`, `head` |
| `Reverted` | result | `summary`, `reason` |
| `RevertUnconfirmed` | result | `summary`, `reason` |
| `Exhausted` | result | `summary` |
| `Unsafe` | result | `summary` |

### `external`

`steps.external` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hillclimb.ts`](../../kits/software-engineering/src/hillclimb.ts). Called by Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `opportunities` | `({ title, detail, evidence, external? })[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Filed` | result |  |
| `Unfiled` | result |  |

### `measured`

`steps.measured` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hillclimb.ts`](../../kits/software-engineering/src/hillclimb.ts). Called by Hillclimb.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `kept` | `number` | yes | Changes the climb kept; with none, nothing is measured. |
| `plan` | `{ command, prepare?, workingDirectory?, warmup?, metrics }` | yes |  |
| `baseline` | `string` | yes |  |
| `sync` | `{ target? }` | no | Merges the target in first; the default branch when it names none. |
| `revision` | `string` | no | What to check and measure; the branch's head when left out. |
| `threshold` | `number` | no |  |
| `tolerance` | `number` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Improved` | result | `head`, `measurement`, `merged`, `conflicts` |
| `NoGain` | result |  |
| `GainGone` | result | `measurement` |
| `ChecksFailed` | result | `failing` |

### `folded`

`steps.folded` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/firewatch.ts`](../../kits/software-engineering/src/firewatch.ts). Called by Firewatch.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `fingerprint` | `string` | yes |  |
| `title` | `string` | yes |  |
| `windowHours` | `number` | yes |  |
| `priority` | `'urgent' \| 'high' \| 'medium' \| 'low'` | yes |  |
| `resolved` | `boolean` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Folded` | result | `taskId?`, `joinedRunId` |
| `AlertResolved` | result | `taskId?` |
| `Placed` | result | `taskId?` |

### `investigated`

`steps.investigated` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/firewatch.ts`](../../kits/software-engineering/src/firewatch.ts). Called by Firewatch.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `alert` | `{}` | yes | The alert as the monitoring Connection received it. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ summary: string; cause: string; confidence: 'high' \| 'medium' \| 'low'; sources: string[]; telemetry: ({ source, reached, tried? })[]; inCode: boolean; fix?: string \| null }` |

### `concluded`

`steps.concluded` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/firewatch.ts`](../../kits/software-engineering/src/firewatch.ts). Called by Firewatch.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `alert` | `{}` | yes | The alert as the monitoring Connection received it. |
| `request` | `{ fingerprint, title, windowHours, priority }` | yes |  |
| `conclusion` | `{ summary, cause, confidence, sources, telemetry, inCode, fix? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Concluded` | result | `artifactId`, `resolvedDuring` |

### `fixOffered`

`steps.fixOffered` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/firewatch.ts`](../../kits/software-engineering/src/firewatch.ts). Called by Firewatch.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `summary` | `string` | yes |  |
| `fix` | `string` | yes |  |
| `fixRequest` | `{ words, outcome }` | yes |  |
| `confident` | `boolean` | yes |  |
| `resolvedDuring` | `boolean` | yes |  |
| `autoFix` | `boolean` | yes |  |
| `taskId` | `string` | no |  |
| `repoBindingId` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `FixDeclined` | result |  |
| `FixStarted` | result | `changeRequestUrl` |
| `FixFailed` | result |  |
| `FixUnneeded` | result | `changeRequestUrl?` |

### `drafted`

`steps.drafted` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `words` | `string` | yes | What to plan. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Drafted` | result | `plan`, `rejected`, `revision`, `disputed`, `asked`, `docs?` |

### `planReviewed`

`steps.planReviewed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `draft` | `Drafted` | yes |  |
| `implement` | `boolean` | yes | Approves the revision when nobody answers within an hour. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `PlanApproved` | result | `revision`, `reviewed` |
| `Drafted` | result | `plan`, `rejected`, `revision`, `disputed`, `asked`, `docs?` |

### `chosen`

`steps.chosen` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | `string` | yes | The plan's title. |
| `filed` | `boolean` | yes | This revision is filed as Tasks already. |
| `implement` | `boolean` | yes | Implements the plan when nobody answers within an hour. |
| `disputed` | `boolean` | no | The plan reviewer still disputes points of this revision, so nobody answering never implements it. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `ImplementNow` | result |  |
| `FileAsTasks` | result |  |
| `Refine` | result |  |
| `Finish` | result |  |

### `refined`

`steps.refined` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `draft` | `Drafted` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Drafted` | result | `plan`, `rejected`, `revision`, `disputed`, `asked`, `docs?` |

### `filed`

`steps.filed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `tickets` | `({ key, title, body, acceptanceCriteria, promise?, outOfScope?, repoBindingId?, blockedBy, outcome?, domain?, evidence?, paths?, priority? })[]` | yes |  |
| `revision` | `number` | yes |  |
| `missionId` | `string` | no | The Mission the Tasks land in. |
| `afterMerge` | `string[]` | no | Outcomes only visible once the work merges, which the Mission's gate Task gains as criteria. |
| `planReviewed` | `boolean` | yes | Plan review passed the tickets, so each Task records it and its first Build runs with the planned-implementer. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Filed` | result | `revision`, `tasks` |

### `buildTried`

`steps.buildTried` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticket` | `{ key, title, body, acceptanceCriteria, promise?, outOfScope?, repoBindingId?, blockedBy, outcome?, domain?, evidence?, paths?, priority? }` | yes |  |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes | The integration branch and head it builds from. |
| `taskId` | `string` | no | The ticket's Task; none when it got none. |
| `steer` | `string` | no | A person's words for a retry of a failed ticket. |
| `retried` | `Json` | no | The Output of a retry a person started of its failed Build, which this Build is then. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Built` | result | `changeRequest`, `revision`, `acceptedNotRun?` |
| `Merged` | result | `repoBindingId`, `changeRequest?`, `reason?`, `caughtUp?`, `landings?` |
| `Failed` | result | `repoBindingId`, `changeRequest?`, `reason`, `retries?` |
| `Skipped` | result | `repoBindingId`, `changeRequest?`, `reason`, `failed?` |

### `ticketCaughtUp`

`steps.ticketCaughtUp` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes |  |
| `changeRequest` | `{ id, number, url }` | yes |  |
| `taskId` | `string` | no | The ticket's Task; none when it got none. |
| `acceptedNotRun` | `string[]` | no | Why each test verify never ran is unverified, which a person said to merge it without. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Merged` | result | `repoBindingId`, `changeRequest?`, `reason?`, `caughtUp?`, `landings?` |
| `NotCaughtUp` | result | `reason` |

### `ticketBased`

`steps.ticketBased` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticketKey` | `string` | yes |  |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes |  |
| `taskId` | `string` | yes |  |
| `landings` | `number` | no | How many merges into the integration branch the plan knows of by now. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Based` | result | `head`, `landings?` |
| `BaseBehind` | result | `base`, `from`, `blockers` |

### `integrationCaughtUp`

`steps.integrationCaughtUp` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes |  |
| `from` | `{ branch, revision }` | yes |  |
| `landings` | `number` | no | How many merges into the integration branch the plan knows of by now. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Based` | result | `head`, `landings?` |
| `NotCaughtUp` | result | `reason` |

### `mergeTried`

`steps.mergeTried` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticketKey` | `string` | yes |  |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes |  |
| `changeRequest` | `{ id, number, url }` | yes |  |
| `revision` | `string` | yes | The head its Build verified, the only one Plan itself merges. |
| `taskId` | `string` | no | The ticket's Task; none when it got none. |
| `acceptedNotRun` | `string[]` | no | Why each test verify never ran is unverified, which a person said to merge it without. |
| `rebuilt` | `boolean` | no | It was rebuilt over an earlier refused merge, so another rebuild waits for a person. |
| `held` | `number` | no | How often its merge was tried again over a hold; past three, another try waits for a person. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Merged` | result | `repoBindingId`, `changeRequest?`, `reason?`, `caughtUp?`, `landings?` |
| `MergeAgain` | result |  |
| `Rebuild` | result |  |
| `Failed` | result | `repoBindingId`, `changeRequest?`, `reason`, `retries?` |

### `ticketBuilt`

`steps.ticketBuilt` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticket` | `{ key, title, body, acceptanceCriteria, promise?, outOfScope?, repoBindingId?, blockedBy, outcome?, domain?, evidence?, paths?, priority? }` | yes |  |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes | The integration branch and head it builds from. |
| `taskId` | `string` | no | The ticket's Task; none when it got none. |
| `steer` | `string` | no | A person's words for a retry of a failed ticket. |
| `retried` | `Json` | no | The Output of a retry a person started of its failed Build, which this Build is then. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Merged` | result | `repoBindingId`, `changeRequest?`, `reason?`, `caughtUp?`, `landings?` |
| `Failed` | result | `repoBindingId`, `changeRequest?`, `reason`, `retries?` |
| `Skipped` | result | `repoBindingId`, `changeRequest?`, `reason`, `failed?` |

### `failureAnswered`

`steps.failureAnswered` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticketKey` | `string` | yes |  |
| `reason` | `string` | yes |  |
| `retries` | `{ step, runId }` | no |  |
| `stopped` | `boolean` | no | The plan was stopped, so the ticket is skipped without an answer, but for a retry still building. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Steer` | result | `words` |
| `SkipIt` | result |  |
| `StopHere` | result |  |
| `RetryBuilt` | result | `output` |
| `RetryFailed` | result | `reason`, `retries?` |

### `retried`

`steps.retried` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `ticket` | `{ key, title, body, acceptanceCriteria, promise?, outOfScope?, repoBindingId?, blockedBy, outcome?, domain?, evidence?, paths?, priority? }` | yes |  |
| `failure` | `Failed` | yes |  |
| `repoBindingId` | `string` | no | The ticket's RepoBinding; the Team's default when left out. |
| `taskId` | `string` | no | The ticket's Task; none when it got none. |
| `failedOn` | `{ head, landings }` | no | What the failed Build was built on. |
| `turn` | `'wait' \| 'stopped' \| { head?, landings? }` | no | What a retry is built on, `wait` while there is nothing to build on yet, or `stopped` once the plan starts nothing more; the integration branch as it is, when left out. |
| `landings` | `number` | no | How many merges into the integration branch the plan knows of by now. |
| `steer` | `string` | no | A person's words for a retry that waited for the integration branch to be caught up, which is built on `failedOn` without asking again. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Merged` | result | `repoBindingId`, `changeRequest?`, `reason?`, `caughtUp?`, `landings?` |
| `Skipped` | result | `repoBindingId`, `changeRequest?`, `reason`, `failed?` |
| `Stopped` | result | `repoBindingId`, `changeRequest?`, `reason` |
| `RetryBehind` | result | `behind`, `failure`, `steer` |

### `branchChecked`

`steps.branchChecked` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes |  |
| `again` | `boolean` | yes | After a repair, which may have found the failure a flake and changed nothing: failures run again. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `BranchVerified` | result | `revision` |
| `BranchUnverified` | result | `reason` |
| `BranchFailing` | result | `checks` |

### `branchRepaired`

`steps.branchRepaired` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `head` | `{ repoBindingId, branch, revision, created? }` | yes |  |
| `merged` | `string[]` | yes | The keys of the tickets merged since the last verified head. |
| `checks` | `({ name, command, failedTests })[]` | yes |  |
| `tried` | `number` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `RepairTried` | result |  |
| `BranchBroken` | result | `reason` |

### `branchVerified`

`steps.branchVerified` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `repoBindingId` | `string` | yes |  |
| `merged` | `string[]` | yes | The keys of the tickets merged since the last verified head. |
| `verified` | `string` | no | The last verified head, which is not verified again. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `BranchVerified` | result | `revision` |
| `BranchUnverified` | result | `reason` |
| `BranchBroken` | result | `reason` |

### `delivered`

`steps.delivered` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts). Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `title` | `string` | yes | The plan's title. |
| `results` | `({ key, title, status, repoBindingId?, changeRequest?, reason? })[]` | yes |  |
| `integrations` | `({ repoBindingId, branch })[]` | yes | Each repository's integration branch. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Delivered` | result | `deliveries`, `undelivered` |

### `keptPlanRead`

Not exported: another Step of [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts) calls it. Called by Plan, PM.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `runId` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `PlanFound` | result | `runId`, `kept` |
| `PlanUnread` | result | `runId` |
| `NoPlanKept` | result | `fromPlanRunId?` |

### `reviewRevised`

Not exported: another Step of [`kits/software-engineering/src/plan.ts`](../../kits/software-engineering/src/plan.ts) calls it. Called by Plan.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `plan` | `{ title, spec, uiWork, tickets, outOfScope, afterMerge }` | yes |  |
| `concerns` | `({ ticket?, concern, criterion?, id, earlier? })[]` | yes |  |
| `asked` | `string` | yes | The settled goal and scope. |
| `round` | `number` | yes |  |
| `missionId` | `string` | no | The Mission it plans; given it, the Step keeps the revision for a later Run to go on from. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `ReviewRevised` | result | `plan`, `concerns` |

### `written`

`steps.written` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/mission-update.ts`](../../kits/software-engineering/src/mission-update.ts). Called by Mission Update, PM Mission.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `read` | `{ mission, health?, since?, runs, taskChanges, newestFirst?, omitted? }` | yes |  |
| `health` | `'on_track' \| 'at_risk' \| 'off_track'` | yes |  |
| `healthReason` | `string` | yes |  |
| `occasion` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ health: 'on_track' \| 'at_risk' \| 'off_track'; note: string }` |

### `posted`

`steps.posted` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/mission-update.ts`](../../kits/software-engineering/src/mission-update.ts). Called by Mission Update, PM Mission.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `missionId` | `string` | yes |  |
| `health` | `'on_track' \| 'at_risk' \| 'off_track'` | yes |  |
| `note` | `string` | yes |  |
| `writtenFrom` | `{ runs, taskChanges, since? }` | yes |  |
| `draftKey` | `string` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ draftId: string }` |

### `setDrafted`

`steps.setDrafted` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release-set.ts`](../../kits/software-engineering/src/release-set.ts). Called by Release set.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `repository` | `{ repoBindingId, repository?, releaseScope?, closesMission?, reopened?, branch? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ status: string; reason: string; tag?: string; drafted?: { tag, revision, previousTag, bump?, changeRequests, unlinked, truncated?, title, notes, lands? } }` |

### `setReleased`

`steps.setReleased` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release-set.ts`](../../kits/software-engineering/src/release-set.ts). Called by Release set.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `repository` | `{ repoBindingId, repository?, releaseScope?, closesMission?, reopened?, branch? }` | yes |  |
| `draft` | `{ tag, revision, previousTag, bump?, changeRequests, unlinked, truncated?, title, notes, lands? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ status: string; reason: string; tag?: string; drafted?: { tag, revision, previousTag, bump?, changeRequests, unlinked, truncated?, title, notes, lands? } }` |

### `setApproved`

`steps.setApproved` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/release-set.ts`](../../kits/software-engineering/src/release-set.ts). Called by Release set.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `drafts` | `({ name, tag, lands?, notes })[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `'approve' \| 'reject'` |

### `reported`

Not exported: another Step of [`kits/software-engineering/src/pm-update.ts`](../../kits/software-engineering/src/pm-update.ts) calls it. Called by PM Mission.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `cause` | `string` | yes |  |
| `missionId` | `string` | yes |  |
| `draftKey` | `string` | yes |  |
| `health` | `'on_track' \| 'at_risk' \| 'off_track'` | yes |  |
| `reason` | `string` | yes |  |
| `occasion` | `string` | no |  |
| `report` | `string` | yes |  |
| `update` | `{ note, writtenFrom }` | no |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Drafted` | result | `draftId`, `unread?` |
| `Refused` | result | `reason`, `update?` |

### `researched`

`steps.researched` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/research.ts`](../../kits/software-engineering/src/research.ts). Called by Research.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `words` | `string` | no |  |
| `gaps` | `string[]` | yes | What the review found unsupported; none on a first pass. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ title: string; summary: string; findings: ({ finding, basis, sources })[]; sources: string[]; unreached: ({ source, tried })[]; openQuestions: string[]; nextSteps: string[]; fix?: { words, outcome }; nextStepTasks?: { tickets } }` |

### `researchReviewed`

`steps.researchReviewed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/research.ts`](../../kits/software-engineering/src/research.ts). Called by Research.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `report` | `{ title, summary, findings, sources, unreached, openQuestions, nextSteps, fix?, nextStepTasks? }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ supported: boolean; gaps: string[] }` |

### `found`

`steps.found` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hindsight.ts`](../../kits/software-engineering/src/hindsight.ts). Called by Hindsight.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `read` | `{ runs, artifactId?, findings? }` | yes |  |
| `days` | `number` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ findings: ({ key, category, kind, lesson, detail?, fix?, citations })[] }` |

### `proposed`

`steps.proposed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hindsight.ts`](../../kits/software-engineering/src/hindsight.ts). Called by Hindsight.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `key` | `string` | yes |  |
| `request` | `{ kind, teamId, content, citations } \| { kind, title, description, teamId?, missionId?, key?, citations }` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ kind: 'memory' \| 'task'; id: string; matched?: boolean; task?: { id, active } }` |

### `improved`

`steps.improved` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/hindsight.ts`](../../kits/software-engineering/src/hindsight.ts). Called by Hindsight.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `key` | `string` | yes |  |
| `size` | `'errand' \| 'build'` | yes |  |
| `words` | `string` | yes |  |
| `taskId` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| (untagged) | result | `{ key: string; loop: 'errand' \| 'build'; outcome: string }` |

### `listed`

`steps.listed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/sweep.ts`](../../kits/software-engineering/src/sweep.ts). Called by Sweep.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `authors` | `string[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Listed` | result | `updates` |
| `NothingToSweep` | result |  |
| `LeftOpen` | result | `changeRequest`, `landing`, `notRun` |

### `assessed`

`steps.assessed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/sweep.ts`](../../kits/software-engineering/src/sweep.ts). Called by Sweep.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `updates` | `({ number, title, url, body, sourceBranch, head })[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Assessed` | result | `decisions` |

### `mended`

`steps.mended` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/sweep.ts`](../../kits/software-engineering/src/sweep.ts). Called by Sweep.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `applied` | `string[]` | yes |  |
| `failing` | `({ name, command })[]` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Mended` | result | `batch`, `head` |

### `batched`

`steps.batched` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/sweep.ts`](../../kits/software-engineering/src/sweep.ts). Called by Sweep.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `batch` | `({ number, title, url, body, sourceBranch, head })[]` | yes |  |
| `authors` | `string[]` | yes |  |
| `target` | `string` | no | The branch the batch targets; the default branch when left out. |
| `maxFixRounds` | `number` | yes | Rounds of fixing what the batch breaks. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Verified` | result | `summary`, `landing`, `left`, `head` |
| `NothingLeft` | result | `reason`, `left` |

### `closed`

`steps.closed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/sweep.ts`](../../kits/software-engineering/src/sweep.ts). Called by Sweep.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `number` | `string` | yes |  |
| `head` | `string` | yes |  |
| `batchUrl` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Closed` | result |  |
| `Moved` | result | `head` |

### `superseded`

`steps.superseded` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/sweep.ts`](../../kits/software-engineering/src/sweep.ts). Called by Sweep.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `landing` | `({ number, head })[]` | yes |  |
| `batchUrl` | `string` | yes |  |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Superseded` | result | `moved` |

### `surveyed`

`steps.surveyed` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/tidy.ts`](../../kits/software-engineering/src/tidy.ts). Called by Tidy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `words` | `string` | no | Where to look, in a few words. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Surveyed` | result | `report`, `htmlReport?`, `candidates` |

### `tidied`

`steps.tidied` from `@kitman-sh/software-engineering`, defined in [`kits/software-engineering/src/tidy.ts`](../../kits/software-engineering/src/tidy.ts). Called by Tidy.

| Payload field | Type | Required | Description |
| --- | --- | --- | --- |
| `revision` | `string` | no | The head of the change whose area to tidy; the whole repository when left out. |
| `branch` | `string` | no | The branch that change is against; the default branch when left out. |
| `words` | `string` | no | Where to look, or what to change. |

| Outcome | Kind | Carries |
| --- | --- | --- |
| `Tidied` | result | `title?`, `summary`, `claims` |
| `NothingWorthIt` | result | `summary` |
