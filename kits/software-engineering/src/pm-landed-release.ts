import { getMission, type MissionWithPermissions, type RecordedEvent, startRun } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { deriveGrantDeployPlan, type GrantDeployPlan } from './delivery-grant-plan'
import { action, refusedCause } from './pm-action'
import { clipped } from './pm-reason'
import { grantWords } from './pm-reserved'
import release from './release'

/** The `mission.land_merged` data of a merge no Release holds yet, which nothing but the PM releases. */
const UnreleasedLand = Schema.Struct({
  repoBindingId: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
  releaseTrigger: Schema.Literal('manual'),
  alreadyReleased: Schema.optionalKey(Schema.Literal(false))
})

const decodeUnreleasedLand = Schema.decodeUnknownOption(UnreleasedLand)

type Grant = NonNullable<MissionWithPermissions['deliveryGrant']>

/** `order` is undefined for a repository `getMission` does not list, whose order may hold targets the grant leaves out. */
const deployPlanOf = (grant: Grant, order: readonly string[] | undefined): GrantDeployPlan =>
  order === undefined && grant.ceiling === 'deploy'
    ? { kind: 'ask', reason: "the order of the repository's Deploy Targets is unknown" }
    : deriveGrantDeployPlan(grant, order ?? [])

/** Release's deploy Input under the grant, and the same in words. */
const deployOf = (grant: Grant, order: readonly string[] | undefined) => {
  const plan = deployPlanOf(grant, order)

  // Left out, Release would deploy to `production` without asking.
  if (plan.kind === 'ask')
    return { input: { deploy: false }, words: `it deploys nothing, as a person decides where: ${plan.reason}` }

  if (!plan.deploy) return { input: { deploy: false }, words: 'it deploys nothing' }

  const { deploy, deployTarget, deployPromote } = plan

  return {
    input: { deploy, deployTarget, deployPromote },
    words: `it deploys ${deployPromote ? `through the Deploy Targets up to ${deployTarget}` : `to ${deployTarget}`}`
  }
}

/**
 * Starts a Release at a merge into the default branch under a `manual` release trigger, when the Mission's delivery grant
 * covers tagging it, and journals it. `released` holds what this PM already started a Release at.
 * When `journalSkipped` is true (e.g. draining after `mission.completed`), journals `release_not_started` if no live
 * delivery grant covers tagging the merge.
 */
export const releaseLanded = (
  missionId: string,
  event: RecordedEvent,
  released: Set<string>,
  options?: { readonly journalSkipped?: boolean }
) =>
  Effect.gen(function* () {
    const landed = Option.getOrUndefined(decodeUnreleasedLand(event.data))

    if (landed === undefined) return

    const { repoBindingId, revision } = landed
    const key = `${repoBindingId}:${revision}`

    if (released.has(key)) return

    const { deliveryGrant, repositoryDeployTargets = [] } = yield* getMission(`mission:${event.sequence}`, missionId)

    if (deliveryGrant === undefined || deliveryGrant.ceiling === 'merge') {
      if (options?.journalSkipped === true)
        yield* action(`release_not_started:${event.sequence}`, {
          v: 1,
          at: event.occurredAt,
          kind: 'release_not_started',
          subject: { type: 'mission', id: missionId },
          fact: {
            kind: 'release_not_started',
            missionId,
            revision,
            cause: { kind: deliveryGrant === undefined ? 'no-delivery-grant' : 'merge-only-grant' }
          }
        })

      return
    }

    const order = repositoryDeployTargets.find(repository => repository.repoBindingId === repoBindingId)?.deployTargets
    const { input, words } = deployOf(deliveryGrant, order)

    yield* startRun(
      `landed_release:${event.sequence}`,
      release,
      { revision, repoBindingId, ...input },
      {
        purpose: 'pm:release',
        scope: { missionId },
        idempotencyKey: `pm-release:${missionId}:${key}`
      }
    ).pipe(
      Effect.tap(() => Effect.sync(() => released.add(key))),
      Effect.andThen(started =>
        action(`release_started:${event.sequence}`, {
          v: 1,
          at: event.occurredAt,
          kind: 'release_started',
          subject: { type: 'mission', id: missionId },
          fact: {
            kind: 'release_started',
            missionId,
            startedRunId: started.runId,
            revision,
            detail: clipped(`As ${grantWords(deliveryGrant)}; ${words}`)
          }
        })
      ),
      Effect.catchTag('StepFailed', refused =>
        action(`release_not_started:${event.sequence}`, {
          v: 1,
          at: event.occurredAt,
          kind: 'release_not_started',
          subject: { type: 'mission', id: missionId },
          fact: {
            kind: 'release_not_started',
            missionId,
            revision,
            cause: refusedCause(refused)
          }
        })
      )
    )
  })
