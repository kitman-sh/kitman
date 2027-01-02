import { releasedBefore, type ReleasedDeploy, type ReleasedTag } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { releases, runs, runVerifications } from '@kitman/db'
import { and, desc, eq } from 'drizzle-orm'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import { deploysTo, namedDeploy } from './named-deploys'
import type { Transaction } from './program-journal'

type Verification = typeof runVerifications.$inferSelect

type RunRow = Pick<typeof runs.$inferSelect, 'inputJson' | 'inputSourcesJson' | 'triggerJson'>

/** A deploy whose tags do not let it run. */
export class ReleasedDeployRefused extends Data.TaggedError('ReleasedDeployRefused')<{ readonly message: string }> {}

const refused = (message: string) => new ReleasedDeployRefused({ message: `${message}, so nothing ran` })

const commitHash = /^[0-9a-f]{40}([0-9a-f]{24})?$/u

/** Kitman's Release of `tag` in a repository, if it has one. */
export const releaseOf = (tx: Transaction, repoBindingId: string, tag: string) =>
  Effect.map(
    tx
      .select({ id: releases.id, tag: releases.tag, revision: releases.revision, publishedAt: releases.publishedAt })
      .from(releases)
      .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, tag)))
      .limit(1),
    ([release]) => release
  )

const releasedAt = ({ tag, revision }: { readonly tag: string; readonly revision: string | null }) => {
  const commit = revision?.toLowerCase()

  return commit === undefined || !commitHash.test(commit)
    ? refused(`Kitman does not know yet which commit ${tag} was released at`)
    : Effect.succeed<ReleasedTag>({ tag, revision: commit })
}

/** The Input field a person names a newer released tag in, to supply the script of a rollback or rerun. */
const scriptTagField = 'scriptTag'

/** The `scriptTag` the Run was given; refused unless a person gave it, for this Run or the one it runs again. */
const chosenScriptTag = ({ inputJson, inputSourcesJson, triggerJson }: RunRow) => {
  const given = RuntimeType.isJsonObject(inputJson) ? inputJson[scriptTagField] : undefined

  if (!RuntimeType.isString(given) || given.trim() === '') return Effect.undefined
  const tag = given.trim()

  const defaulted = (inputSourcesJson ?? []).some(source => source.field === scriptTagField && source.layer !== 'run')

  return defaulted || !RuntimeType.isString(triggerJson.metadata?.['inputGivenBy'])
    ? refused(
        `Only a person may choose the tag that supplies the deploy script, in the Input of a Run they start, and no person chose ${tag}`
      )
    : Effect.succeed(tag)
}

/** The tag a deploy's verification deploys. */
export const deployedTag = ({ deployJson, commandJson }: Pick<Verification, 'deployJson' | 'commandJson'>) =>
  (deployJson?.tag ?? commandJson?.args?.[0])?.trim()

/**
 * What a deploy to a target that names Runners runs from: its tag, and the tag that supplies the script, each a Release
 * of the repository. Undefined for any other target, whose deploy runs the base branch's script.
 */
export const releasedDeployOf = (tx: Transaction, verification: Verification) =>
  Effect.gen(function* () {
    const [found] = yield* tx
      .select({
        named: namedDeploy,
        inputJson: runs.inputJson,
        inputSourcesJson: runs.inputSourcesJson,
        triggerJson: runs.triggerJson
      })
      .from(runVerifications)
      .innerJoin(runs, eq(runs.id, runVerifications.runId))
      .where(eq(runVerifications.id, verification.id))
      .limit(1)

    if (found === undefined) return undefined
    const scriptTag = yield* chosenScriptTag(found)

    if (found.named === null)
      return scriptTag === undefined
        ? undefined
        : yield* refused(
            `${scriptTag} can supply the deploy script only for a Deploy Target that names Runners, and this one names none`
          )

    const { target } = found.named
    const tag = deployedTag(verification)

    if (tag === undefined || tag === '')
      return yield* refused(`A deploy to ${target} names the released tag it deploys first, and this one names none`)

    const release = yield* releaseOf(tx, verification.repoBindingId, tag)

    if (release === undefined)
      return yield* refused(
        `${target} takes only released tags, and Kitman has no Release of ${tag} in this repository`
      )

    const deployed = yield* releasedAt(release)

    if (scriptTag === undefined) return { deployed, script: deployed } satisfies ReleasedDeploy

    const script = yield* releaseOf(tx, verification.repoBindingId, scriptTag)

    if (script === undefined)
      return yield* refused(
        `${scriptTag} cannot supply the deploy script, as Kitman has no Release of it in this repository`
      )

    if (releasedBefore(script, release))
      return yield* refused(
        `${scriptTag} cannot supply the deploy script, as it is older than ${tag}: choose a newer released tag`
      )

    return { deployed, script: yield* releasedAt(script) } satisfies ReleasedDeploy
  })

/** What the Run's latest deploy to `target` ran from and came to. */
export const latestDeployOf = (
  tx: Transaction,
  { runId, repoBindingId, target }: { readonly runId: string; readonly repoBindingId: string; readonly target: string }
) =>
  Effect.map(
    tx
      .select({ released: runVerifications.releasedJson, result: runVerifications.resultJson })
      .from(runVerifications)
      .where(
        and(eq(runVerifications.runId, runId), eq(runVerifications.repoBindingId, repoBindingId), deploysTo(target))
      )
      .orderBy(desc(runVerifications.createdAt), desc(runVerifications.id))
      .limit(1),
    ([latest]) => latest
  )

/** The released tag whose script a deploy ran; undefined when none did, or a branch's. */
export const scriptTagOf = (deploy: Effect.Success<ReturnType<typeof latestDeployOf>>) => {
  const status = RuntimeType.isJsonObject(deploy?.result) ? deploy.result.status : undefined

  // A refused deploy has no result.
  return status === undefined || status === 'missing' || status === 'none' ? undefined : deploy?.released?.script.tag
}
