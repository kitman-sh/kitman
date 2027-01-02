import {
  compareReleases,
  deployTargetsView,
  KitmanDb,
  listReleases,
  listReleaseStatuses,
  MissionReleases,
  readableRepoBinding,
  releaseDetail,
  unreleasedChanges
} from '@kitman/application'
import {
  DeployTargetsView,
  MissionReleaseRequest,
  MissionReleaseResult,
  ReleaseComparison,
  ReleaseDetail,
  ReleaseList,
  RepositoryReleaseStatusList,
  RepoReleaseCommand,
  UnreleasedBranches
} from '@kitman/core'
import { Numeric, standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import { actorRef } from './lifecycle-support'
import { requesterOf } from './loops'
import type { RunEffect } from '../plugins/effect'
import { rawQuery } from '../raw-query'
import { ReleaseCommandReader } from '../services/deploy-files'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type ReleaseRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<KitmanDb | WorkspaceAccessService | MissionReleases | ReleaseCommandReader>
}

const parseContext = createAuthenticatedRouteContextParser<ReleaseRouteContext>()

const contextOf = <Context extends object>(context: Context) => {
  const { actor, run } = routeContextCandidates(context)

  return parseContext(actor, run)
}

const ListQuery = Schema.Struct({
  repoBindingId: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String),
  prereleases: Schema.optionalKey(Schema.Literals(['true', 'false'])),
  cursor: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Numeric.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)))
})

/** The reader: a member of the Workspace, and the Teams whose content they may not see. */
const readerOf = (actor: ActorContext, workspaceId: string) =>
  Effect.map(
    Effect.flatMap(WorkspaceAccessService, access => access.requireWorkspaceMember(actor, workspaceId)),
    snapshot => ({
      workspaceId,
      hiddenTeamIds: snapshot.hiddenTeamIds ?? new Set<string>()
    })
  )

/** Releases: each tag published on a repository's forge, with the ChangeRequests and Tasks it contains. */
export const ReleaseRoutes = new Elysia({ tags: ['Releases'] })
  .get(
    '/workspaces/:workspaceId/releases',
    ({ params, query, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)

          const { prereleases, ...options } = query

          return yield* KitmanDb.use(db =>
            listReleases(db, reader, {
              ...options,
              ...(prereleases === undefined ? undefined : { prereleases: prereleases === 'true' })
            })
          )
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      transform: rawQuery,
      query: standard(ListQuery),
      response: { 200: standardResponse(ReleaseList) },
      detail: {
        description:
          "The Workspace's Releases newest first, or with repoBindingId one repository's, with tag only those of that tag, and with prereleases=false full versions only, and with cursor the older ones after a page that gave it as nextCursor: each tag a Run's release Step cut or a person or tool published on the forge, with its version, prerelease flag, revision, branch, previous full version, notes, the Run that cut it, whether Kitman has read its contents yet, the ChangeRequests it contains with their Tasks, and the Deploy Targets a Deploy of its tag went to, with since for one that runs it and its latest Deploy. A Release in a Team, or of a repository, the reader may not see is left out, as is a ChangeRequest or Task they may not see."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/releases/:releaseId',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)
          const detail = yield* KitmanDb.use(db => releaseDetail(db, reader, params.releaseId))

          if (detail === undefined) return yield* new NotFoundError('Release not found')

          return detail
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, releaseId: Schema.String })),
      response: { 200: standardResponse(ReleaseDetail) },
      detail: {
        description:
          'One Release, with what it contains: the ChangeRequests that merged as commits between its previous full version and its revision, whether by a merge commit, a squash or a rebase, and the Tasks linked to them; and the Deploy Targets a Deploy of its tag went to, with since for one that runs it and its latest Deploy. A ChangeRequest or Task the reader may not see is left out. A prerelease names the previous prerelease of its version and the ChangeRequests it adds to it.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/releases/:releaseId/since/:sinceId',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)

          const comparison = yield* KitmanDb.use(db => compareReleases(db, reader, params.sinceId, params.releaseId))

          if (comparison === undefined) return yield* new NotFoundError('Releases not found')

          return comparison
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, releaseId: Schema.String, sinceId: Schema.String })),
      response: { 200: standardResponse(ReleaseComparison) },
      detail: {
        description:
          'Two Releases of one repository compared, the older as from whichever is given first: the ChangeRequests the newer contains, with the Releases it follows by previous full version, that the older and the Releases it follows lack, with their Tasks. incomplete is true while one of those Releases is not read, or when the records Kitman keeps do not link the newer back to the older by previous full versions. Not found unless the reader may see both and they are of one repository.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/release-statuses',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)

          return yield* KitmanDb.use(db => listReleaseStatuses(db, reader, { mayRelease: actor.actorType !== 'agent' }))
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String })),
      response: { 200: standardResponse(RepositoryReleaseStatusList) },
      detail: {
        description:
          'Each repository of the Workspace the reader may see, by name, with its latest Release (absent when it was never released, or when latestReleaseHidden says it is one the reader may not see), the ChangeRequests merged since, or ever, that no Release contains, most recently merged first and at most 20 (truncated when more wait), the Missions whose Tasks they deliver, and its projectedStatus: never-released, up-to-date or changes-waiting, with the count in facts.changesWaiting. Its release-now action names the Missions with work a Release would ship there now, a first Release included, for a person or their delegated agent; it is absent when there are none, for a removed repository, and for an autonomous agent. A preview of releaseMission says what still blocks one, such as a Release Run of the Mission that is still running. A ChangeRequest, Task or Mission the reader may not see is left out.'
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/unreleased',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)
          const unreleased = yield* KitmanDb.use(db => unreleasedChanges(db, reader, params.repoBindingId))

          if (unreleased === undefined) return yield* new NotFoundError('Repository not found')

          return unreleased
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })),
      response: { 200: standardResponse(UnreleasedBranches) },
      detail: {
        description:
          "What waits for a repository's next Release, per branch: its default branch and each branch it has a Release from or merged ChangeRequests into, with the newest Release cut from it (sinceHidden when that is one the reader may not see) and the merged ChangeRequests no Release contains, with their Tasks; mayBeReleased when some of them merged before a Release whose contents Kitman lacks was published, or before the repository's newest Release was published, while the forge has not said which commit they merged as. It reads Kitman's records of merges and Releases, not the forge. Not found for a repository the reader may not read."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/release-command',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)
          const binding = yield* KitmanDb.use(db => readableRepoBinding(db, reader, params.repoBindingId))

          if (binding === undefined) return yield* new NotFoundError('Repository not found')

          const releaseCommand = yield* Effect.flatMap(ReleaseCommandReader, commandReader =>
            commandReader.forBinding(binding)
          )

          return {
            repoBindingId: binding.id,
            repository: `${binding.owner}/${binding.name}`,
            releaseCommand
          }
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })),
      response: { 200: standardResponse(RepoReleaseCommand) },
      detail: {
        description:
          "Reads the repository's configured commands.release from kitman.config.ts (including relative extends) on its default branch via the forge, so delivery-grant UIs can disclose what a tag or deploy grant permits before activation."
      }
    }
  )
  .get(
    '/workspaces/:workspaceId/repo-bindings/:repoBindingId/deploy-targets/view',
    ({ params, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)
          const view = yield* KitmanDb.use(db => deployTargetsView(db, reader, params.repoBindingId))

          if (view === undefined) return yield* new NotFoundError('Repository not found')

          return view
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, repoBindingId: Schema.String })),
      response: { 200: standardResponse(DeployTargetsView) },
      detail: {
        description:
          "A repository's Deploy Targets, those its ordered list names in that order and then any other a Deploy named, each with its Runners and what their machines accept, the deploy files last approved for it, what it runs (running, and runningRelease when Kitman recorded that tag's Release), waiting: the Releases published after the one it runs, or all while it runs none, newest first and at most 20, with the ChangeRequests and Tasks each contains and its latestDeploy to the target, and history: its Deploys newest first, at most 20, each with its status and Run. teamId is the repository's Team, whose Loops a Deploy from the view runs. A Release, ChangeRequest or Task the reader may not see is left out; not found for a repository they may not read."
      }
    }
  )
  .post(
    '/workspaces/:workspaceId/missions/:missionId/release',
    ({ params, body, ...context }) => {
      const { actor, run } = contextOf(context)

      return run(
        Effect.gen(function* () {
          const reader = yield* readerOf(actor, params.workspaceId)
          const preview = body?.preview === true

          const requestedByUserId = yield* requesterOf(
            actor,
            'A Release is started by a person or their delegated agent'
          )

          return yield* (yield* MissionReleases).release(reader, {
            projectId: params.missionId,
            milestoneId: body?.milestoneId,
            repoBindingId: body?.repoBindingId,
            when: body?.when,
            preview,
            confirm: body?.confirm,
            actor: actorRef(actor),
            requestedByUserId
          })
        })
      )
    },
    {
      params: standard(Schema.Struct({ workspaceId: Schema.String, missionId: Schema.String })),
      body: standard(Schema.UndefinedOr(MissionReleaseRequest)),
      response: { 200: standardResponse(MissionReleaseResult) },
      detail: {
        description:
          "Release now: starts Release for the Project by hand as the When Clause of Release its close's release.due Event starts, with that clause's Input Defaults. With milestoneId it acts as that Milestone's close, cutting a release candidate of the Project's version; without, as the Project's, cutting the version itself, or the next free patch once a full Release of it is out. It ships the Tasks whose merges Kitman recorded on the branch it tags, in each repository, or only repoBindingId; when several When Clauses apply, when names one. A scope whose latest Release published its tag and failed after is continued: continues names that tag, which the new Run deploys without cutting or publishing. Call it first with preview: true, which starts nothing and returns plan; then call it with confirm set to that plan, which starts exactly that plan or refuses with release_plan_changed when anything in it changed. Each repository says what it tags (tag, version and candidate, or scheme), the branch it tags, the ChangeRequest it merges first (merges) or none, the Tasks it ships, the Deploy Target, and the Input with each field's layer; runId is the Run it started, blocked why it started none. A repository the reader may not read is left out."
      }
    }
  )
