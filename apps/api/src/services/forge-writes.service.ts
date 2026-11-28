import {
  ApplicationError,
  ForgeProviderError,
  ForgeWrites,
  type ChangeRequestRepository,
  type MergeRefusal
} from '@kitman/application'
import { canonicalSha256 } from '@kitman/core'
import { integrations } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Layer from 'effect/Layer'
import { ForbiddenError } from '../http-error'
import { Db } from '../infra/db'
import { ForgeClient } from '../forge-gateway/client'
import { forgeLabel, fullySupported } from '../forge-gateway/errors'
import { DeliveryForge } from '../forge-gateway/forge'
import { forgeProvider } from '../forge-gateway/provider'
import { mergeBlockers } from '../forge-gateway/refresh'
import { forgeConnectionSettings, ForgeConnectionService } from './forge-connection.service'
import { forgeFetch } from './forge-http'
import { integrationSettings } from './delivery-operation.service'

/**
 * The refusals a merge ends in that leave the target branch as it was, by what they tell the Loop; a source branch the
 * forge rebased stays rebased.
 */
const mergeRefusals: ReadonlyMap<string, MergeRefusal> = new Map([
  ['MERGE_CONFLICT', 'conflicts'],
  ['MERGE_NEEDS_REBASE', 'behind'],
  ['STALE_TARGET_SHA', 'behind'],
  ['MERGE_NOT_READY', 'not_ready']
])

const mergeRefusal = (error: Error) => (error instanceof ForgeProviderError ? mergeRefusals.get(error.code) : undefined)

/** What a configuration merge request needs of a forge. */
const configurationVerbs = ['contents.getFile', 'contents.commitFiles', 'threads.create', 'threads.get'] as const

const jobStatus = (state: string) =>
  Match.value(state).pipe(
    Match.when('success', () => 'success' as const),
    Match.when('failure', () => 'failed' as const),
    Match.when('neutral', () => 'skipped' as const),
    Match.orElse(() => 'running' as const)
  )

const requiredBranchHead = (forge: DeliveryForge, branch: string) =>
  Effect.gen(function* () {
    const head = yield* forge.readBranch(branch)

    if (head === null) return yield* new ApplicationError('step_refused', `Branch "${branch}" does not exist`)

    return head
  })

/** The ChangeRequest, with its target branch's head now. */
const readWithTarget = (forge: DeliveryForge, number: string) =>
  Effect.gen(function* () {
    const request = yield* forge.readChangeRequest(number)

    if (request === null) return yield* new ApplicationError('step_refused', `ChangeRequest ${number} does not exist`)

    return { ...request, baseSha: request.targetSha, targetSha: yield* requiredBranchHead(forge, request.targetBranch) }
  })

/**
 * Merges the ChangeRequest at `head`, rebased onto its target first where `rebase` allows; a refusal that leaves the
 * target as it was is a `conflict` with its reason, even once the source is rebased, and a head that is neither `head`
 * nor `head` rebased by then is `moved`.
 */
export const mergeOn = (
  forge: DeliveryForge,
  number: string,
  head: string | undefined,
  rebase: boolean,
  retries: Omit<Parameters<DeliveryForge['mergeWhenReady']>[1], 'rebase'> = {}
) =>
  Effect.gen(function* () {
    const request = yield* readWithTarget(forge, number)

    if (request.state === 'merged') return { status: 'merged' as const, revision: request.targetSha }

    const rebases = rebase && forge.rebases

    // Only the head that was checked is merged; one pushed since has not passed what the Loop waited for. Where the
    // forge rebases, a head that is the checked one replayed on the target merges, as `mergeWhenReady` proves.
    if (head !== undefined && request.sourceSha !== head && !rebases)
      return { status: 'moved' as const, head: request.sourceSha }

    // A merge request on an older target head does not merge as it is; GitLab sends no Event when its target
    // moves, so this is where that shows, as a conflict to merge the target in for, unless the forge rebases it.
    if (!rebases && request.baseSha !== request.targetSha)
      return { status: 'conflict' as const, reason: 'behind' as const }

    const revision = yield* forge.mergeWhenReady(
      {
        number,
        sourceBranch: request.sourceBranch,
        targetBranch: request.targetBranch,
        sourceSha: head ?? request.sourceSha,
        targetSha: request.targetSha
      },
      { ...retries, rebase: rebases }
    )

    return { status: 'merged' as const, revision }
  }).pipe(
    Effect.catch(error => {
      const reason = mergeRefusal(error)

      return reason === undefined ? Effect.fail(error) : Effect.succeed({ status: 'conflict' as const, reason })
    }),
    Effect.catchIf(
      (error): error is Extract<typeof error, { readonly code: string }> =>
        'code' in error && error.code === 'SOURCE_REWRITTEN',
      () =>
        Effect.map(readWithTarget(forge, number), request => ({ status: 'moved' as const, head: request.sourceSha }))
    )
  )

/** Writes to a ChangeRequest's forge with the Workspace's connected credentials for that host. */
export const ForgeWritesLive = Layer.effect(
  ForgeWrites,
  Effect.gen(function* () {
    const db = yield* Db
    const forgeConnections = yield* ForgeConnectionService

    /** The repository's forge, with the Workspace's connected credentials for that host. */
    const connect = (repository: ChangeRequestRepository) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(integrations)
          .where(
            and(
              eq(integrations.workspaceId, repository.workspaceId),
              eq(integrations.provider, repository.provider),
              eq(integrations.status, 'connected')
            )
          )
          .limit(100)

        const connection = rows.find(
          row => integrationSettings(row).host?.toLowerCase() === repository.host.toLowerCase()
        )

        const encrypted = connection?.encryptedCredentialsJson

        const externalAccountId =
          connection === undefined ? undefined : integrationSettings(connection).externalAccountId

        if (
          connection === undefined ||
          encrypted === null ||
          encrypted === undefined ||
          encrypted.version !== 1 ||
          encrypted.algorithm !== 'AES-256-GCM' ||
          externalAccountId === undefined
        )
          return yield* new ForbiddenError(`No connected ${repository.provider} credentials for ${repository.host}`)

        const access = yield* forgeConnections.access(connection)

        const accountScopeDigest = canonicalSha256({
          contract: `${connection.provider}-account-scope.v1`,
          connectionId: connection.id,
          host: repository.host,
          externalAccountId
        })

        const { baseUrl, tls } = forgeConnectionSettings(connection)

        const provider = forgeProvider(
          {
            forge: repository.provider,
            host: repository.host,
            ...(baseUrl === undefined ? undefined : { baseUrl }),
            token: access.token,
            installation: integrationSettings(connection).authKind === 'github_app'
          },
          yield* forgeFetch(repository.provider, tls)
        )

        const client = new ForgeClient(provider, {
          owner: repository.owner,
          name: repository.name,
          id: repository.providerRepositoryId
        })

        const forge = new DeliveryForge(client, externalAccountId)

        return { adapterVersion: `${repository.provider}.v1`, client, forge, accountScopeDigest }
      })

    return ForgeWrites.of({
      comments: repository =>
        Effect.map(connect(repository), ({ adapterVersion, forge, accountScopeDigest }) => ({
          adapterVersion,
          accountScopeDigest,
          post: ({ number, body, marker }) => forge.postComment({ number, body, effectMarker: marker }),
          find: ({ number, marker }) => forge.findComment({ number, effectMarker: marker }),
          reply: ({ number, threadId, body, marker }) =>
            forge.replyOnThread({ number, threadId, body, effectMarker: marker }),
          findReply: ({ number, threadId, marker }) =>
            forge.findThreadReply({ number, threadId, effectMarker: marker }),
          anchor: ({ number, anchors, marker }) => forge.postAnchored({ number, anchors, effectMarker: marker }),
          findAnchored: ({ number, count, marker }) => forge.findAnchored({ number, count, effectMarker: marker }),
          upsert: input => forge.upsertComment(input),
          findUpserted: input => forge.findUpsertedComment(input)
        })),
      changeRequests: repository =>
        Effect.map(connect(repository), ({ adapterVersion, client, forge, accountScopeDigest }) => {
          const requiredHead = (branch: string) => requiredBranchHead(forge, branch)
          const read = (number: string) => readWithTarget(forge, number)

          const ensureBranch = (branch: string, from: string) =>
            Effect.gen(function* () {
              const existing = yield* forge.readBranch(branch)

              if (existing !== null) return { revision: existing }

              return { revision: yield* forge.createBranch(branch, yield* requiredHead(from)) }
            })

          return {
            adapterVersion,
            accountScopeDigest,
            repositoryId: forge.repositoryId(),
            open: input => forge.openRunChangeRequest(input),
            find: input => forge.findRunChangeRequest(input),
            rewrite: input => forge.rewriteRunChangeRequest(input),
            close: ({ number, head }) =>
              Effect.gen(function* () {
                const current = yield* forge.readChangeRequest(number)

                if (current === null) return { status: 'not_open' } as const
                const now = { head: current.sourceSha }

                if (current.state !== 'opened') return { status: 'not_open', ...now } as const

                if (head !== undefined && head !== current.sourceSha) return { status: 'moved', ...now } as const
                yield* forge.closeRunChangeRequest({ number })

                return { status: 'closed', ...now } as const
              }),
            rerunFailed: ({ number }) =>
              Effect.gen(function* () {
                const { sourceSha } = yield* read(number)

                return { head: sourceSha, pipelines: yield* client.rerunFailed(number, sourceSha) }
              }),
            describe: ({ number }) => Effect.map(client.changeRequest(number), request => request?.body ?? ''),
            rerunAt: ({ ref, all }) => (all === true ? client.runAgainAt(ref) : client.rerunAt(ref)),
            ensureBranch: ({ branch, from }) => ensureBranch(branch, from),
            merge: ({ number, head, rebase }) => mergeOn(forge, number, head, rebase === true),
            findMerge: ({ number }) =>
              Effect.map(read(number), request =>
                request.state === 'merged' ? { revision: request.targetSha } : null
              ),
            pipeline: ({ number }) =>
              Effect.gen(function* () {
                const record = yield* client.changeRequest(number)

                if (record?.sourceSha === undefined)
                  return yield* new ApplicationError('step_refused', `ChangeRequest ${number} does not exist`)
                const checks = yield* client.pipeline(number, record.sourceSha)

                return {
                  head: record.sourceSha,
                  jobs: checks.map(({ state, ...check }) => ({ ...check, status: jobStatus(state) })),
                  ...mergeBlockers(client.forge, record)
                }
              }),
            pipelineAt: ({ branch }) =>
              Effect.gen(function* () {
                const head = yield* client.branch(branch)

                if (head === null) return null
                const checks = yield* client.checks(head)

                return { head, jobs: checks.map(check => ({ name: check.name, status: jobStatus(check.state) })) }
              }),
            reviewThreads: ({ number }) => client.openReviewThreads(number),
            openBy: ({ author }) =>
              Effect.map(client.openChangeRequestsBy(author), requests =>
                requests.flatMap(request =>
                  request.url === undefined || request.sourceSha === undefined
                    ? []
                    : [
                        {
                          number: request.number,
                          title: request.title,
                          body: request.body,
                          url: request.url,
                          author: request.author,
                          sourceBranch: request.sourceBranch,
                          head: request.sourceSha
                        }
                      ]
                )
              )
          }
        }),
      configuration: repository =>
        Effect.map(connect(repository), ({ client }) => ({
          forge: forgeLabel(repository.provider),
          supported: configurationVerbs.every(verb => fullySupported(client.provider, verb)),
          readText: ({ path, ref }) => client.textFile(path, ref),
          commit: input => Effect.asVoid(client.commitFiles(input)),
          open: input =>
            Effect.map(client.openChangeRequest(input), opened => ({
              number: opened.number,
              ...(opened.url === undefined ? undefined : { url: opened.url })
            })),
          state: number =>
            Effect.map(client.changeRequest(number), found =>
              found === null ? null : found.state === 'opened' ? 'open' : found.state
            )
        })),
      releases: repository =>
        Effect.map(connect(repository), ({ adapterVersion, forge, accountScopeDigest }) => ({
          adapterVersion,
          accountScopeDigest,
          publish: input =>
            Effect.gen(function* () {
              // A ref that names no branch is taken as the revision itself.
              const sha = (yield* forge.readBranch(input.ref)) ?? input.ref

              return yield* forge.publishRelease({
                tag: input.tag,
                sha,
                title: input.title,
                notes: input.notes,
                effectMarker: input.effectMarker
              })
            }),
          find: input => forge.findRelease(input)
        }))
    })
  })
)
