import { ForgeProviderError } from '@kitman/application'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import type { EventKind, ForgeProvider, ForgeVerb, RepoRef } from 'forges'
import {
  forgeCall,
  forgeLabel,
  forgeRead,
  fullySupported,
  refusal,
  requireVerb,
  unreadable,
  type ForgeCallError
} from './errors'
import { isGitHubProvider } from './provider'

/**
 * The operations `forges` 0.3.0 has no verb for, sent through the provider's own `request()`. Each is
 * gated on the closest verb and is a candidate to upstream into `forges`.
 */
export const rawOperations = {
  branchHead: { verb: 'contents.branches', label: 'reading a branch' },
  tagHead: { verb: 'contents.tags', label: 'reading a tag' },
  listTags: { verb: 'contents.tags', label: 'listing tags' },
  runPipeline: { verb: 'ci.rerunFailed', label: 'running a pipeline again' },
  changeRequestsFrom: { verb: 'threads.list', label: 'listing ChangeRequests by branch' },
  createBranch: { verb: 'contents.commitFiles', label: 'creating a branch at a commit' },
  moveBranch: { verb: 'contents.commitFiles', label: 'moving a branch to a commit' },
  deleteBranch: { verb: 'contents.commitFiles', label: 'deleting a branch' },
  setDraft: { verb: 'threads.update', label: 'changing a ChangeRequest draft state' },
  retarget: { verb: 'threads.update', label: "changing a ChangeRequest's target branch" },
  enqueueMerge: { verb: 'threads.merge', label: 'adding a ChangeRequest to the merge queue' },
  dequeueMerge: { verb: 'threads.merge', label: 'taking a ChangeRequest out of the merge queue' },
  queueEntry: { verb: 'threads.merge', label: 'reading the merge queue' },
  queueOrder: { verb: 'threads.merge', label: 'reading the order of the merge queue' },
  queueRemoval: { verb: 'threads.merge', label: 'reading why a ChangeRequest left the merge queue' },
  hasMergeQueue: { verb: 'threads.merge', label: 'reading whether a branch has a merge queue' },
  revert: { verb: 'threads.create', label: 'reverting a merged ChangeRequest' },
  isRebasing: { verb: 'threads.get', label: 'reading whether a ChangeRequest is being rebased' },
  patchIds: { verb: 'threads.get', label: "reading the patch ids of a ChangeRequest's heads" },
  approveAt: { verb: 'threads.approve', label: 'approving a ChangeRequest at a commit' },
  anchorComments: { verb: 'threads.createComment', label: 'commenting on lines of a ChangeRequest' },
  approvals: { verb: 'threads.approve', label: 'reading approvals' },
  groups: { verb: 'repos.byOwner', label: 'listing groups' },
  rulesets: { verb: 'repos.branchRules', label: 'reading rulesets' },
  checkRun: { verb: 'checks.report', label: 'publishing a check run' },
  projectHook: { verb: 'webhooks.create', label: 'creating a project webhook' },
  projectHookEvents: { verb: 'webhooks.update', label: "turning on a project webhook's events" }
} as const satisfies Record<string, { readonly verb: ForgeVerb; readonly label: string }>

export type RawOperation = keyof typeof rawOperations

export function isRawOperation(need: ForgeVerb | RawOperation): need is RawOperation {
  return Object.hasOwn(rawOperations, need)
}

type Raw<A> = Effect.Effect<A, ForgeCallError>

interface RawTable {
  /** The commit `branch` points at, or `null` when there is no such branch. */
  readonly branchHead: (repo: RepoRef, branch: string) => Raw<string | null>
  /** The commit `tag` points at, an annotated tag dereferenced, or `null` when there is no such tag. */
  readonly tagHead: (repo: RepoRef, tag: string) => Raw<string | null>
  /** Every tag on the repository mapped to its peeled commit SHA. */
  readonly listTags: (repo: RepoRef) => Raw<Readonly<Record<string, string>>>
  /** Runs the newest pipeline of `ref` again in full; its commit, or `null` when the ref has no pipeline to run. */
  readonly runPipeline: (repo: RepoRef, ref: string) => Raw<string | null>
  readonly changeRequestsFrom: (repo: RepoRef, source: string, target?: string) => Raw<readonly string[]>
  readonly createBranch: (repo: RepoRef, branch: string, sha: string) => Raw<BranchHead>
  readonly moveBranch: (repo: RepoRef, branch: string, sha: string) => Raw<BranchHead>
  readonly deleteBranch: (repo: RepoRef, branch: string) => Raw<void>
  /** Returns the draft state the forge confirms, if it confirms one for this ChangeRequest. */
  readonly setDraft: (repo: RepoRef, target: DraftTarget, draft: boolean) => Raw<boolean | undefined>
  readonly retarget: (repo: RepoRef, number: string, targetBranch: string) => Raw<void>
  readonly enqueueMerge: (repo: RepoRef, target: QueueTarget) => Raw<void>
  readonly dequeueMerge: (repo: RepoRef, target: QueueTarget) => Raw<void>
  /** Undefined for one not in it, as where the merge queue or train is missing. */
  readonly queueEntry: (repo: RepoRef, target: QueueTarget) => Raw<QueueEntry | undefined>
  /** The numbers of the ChangeRequests in `branch`'s merge queue, the next to merge first; undefined when it does not say. */
  readonly queueOrder: (repo: RepoRef, branch: string) => Raw<readonly string[] | undefined>
  /** The last time the merge queue let the ChangeRequest go; undefined when it never did. */
  readonly queueRemoval: (repo: RepoRef, target: QueueTarget) => Raw<QueueRemoval | undefined>
  /** Whether ChangeRequests into `branch` land through a merge queue, or a GitLab project's merge trains. */
  readonly hasMergeQueue: (repo: RepoRef, branch: string) => Raw<boolean>
  /** Returns the revert commit. */
  readonly revert: (repo: RepoRef, number: string, sha: string) => Raw<string | undefined>
  readonly isRebasing: (repo: RepoRef, number: string) => Raw<boolean>
  /** The patch id of each head the ChangeRequest has had, by commit; a head the forge gives none for is left out. */
  readonly patchIds: (repo: RepoRef, number: string) => Raw<ReadonlyMap<string, string>>
  readonly rulesets: (repo: RepoRef) => Raw<readonly Ruleset[]>
  /** Returns the approval the forge recorded. */
  readonly approveAt: (repo: RepoRef, number: string, sha: string) => Raw<Approval | undefined>
  readonly approvals: (repo: RepoRef, number: string) => Raw<Approvals>
  /** Comments on lines of the ChangeRequest's head, each on the new side of its diff. */
  readonly anchorComments: (repo: RepoRef, number: string, comments: readonly AnchorComment[]) => Raw<void>
  /** The groups the credential's account belongs to. */
  readonly groups: () => Raw<readonly Group[]>
  readonly checkRun: (repo: RepoRef, sha: string, run: CheckRun) => Raw<PublishedCheckRun>
  /** Returns the hook's id. */
  readonly projectHook: (repo: RepoRef, hook: ProjectHook) => Raw<string>
  /** Turns `nativeEvents` on for the hook, leaving its url, its other events and its secret as they are. */
  readonly projectHookEvents: (repo: RepoRef, id: string, nativeEvents: readonly string[]) => Raw<void>
}

export interface AnchorComment {
  readonly path: string
  readonly line: number
  readonly body: string
}

export interface ProjectHook {
  readonly url: string
  readonly secret: string
  /** The forge's own event flags to turn on; every other one stays off. */
  readonly nativeEvents: readonly string[]
  /** Kinds `forges` translates into the forge's own event names. */
  readonly events?: readonly EventKind[]
}

export interface CheckRun {
  readonly name: string
  readonly status: 'queued' | 'in_progress' | 'completed'
  readonly conclusion?: string
  readonly title: string
  readonly summary: string
  readonly externalId: string
}

export interface PublishedCheckRun {
  readonly id: string
  readonly sha?: string
  readonly externalId?: string
}

export interface Group {
  readonly fullPath: string
  readonly name: string
}

export interface Approvals {
  readonly approvals: readonly Approval[]
  /** Whether the forge's own approval rules are met, where it reports that. */
  readonly rulesMet?: boolean
}

export interface Approval {
  readonly reviewerId: string
  readonly approved: boolean
  /** The commit approved, where the forge pins approvals to one. */
  readonly commitSha?: string
}

/** The branch and commit a branch write reports. */
export interface BranchHead {
  readonly branch?: string
  readonly sha?: string
}

export interface DraftTarget {
  readonly number: string
  readonly nodeId?: string
  readonly title: string
}

/** An entry in the forge's merge queue. */
export interface QueueEntry {
  /** The forge says it cannot merge behind what is ahead of it. */
  readonly unmergeable: boolean
  /** The commit the queue made to run its checks on, where it got that far. */
  readonly revision?: string
}

/** An entry that left the forge's merge queue. */
export interface QueueRemoval {
  /** The forge's own word for why, such as `failed_checks`, `merge_conflict`, `manual` or `merged`. */
  readonly reason: string
  readonly at: string
  /** The commit the queue made and ran its checks on, where it got that far. */
  readonly revision?: string
}

export interface QueueTarget {
  readonly number: string
  readonly nodeId?: string
  readonly targetBranch: string
  readonly sourceSha: string
}

/** Forges number most objects, but a few answer with string ids. */
const Id = Schema.Union([Schema.String, Schema.Finite])

const GitHubRuleset = Schema.Struct({
  id: Id,
  name: Schema.String,
  target: Schema.String,
  enforcement: Schema.String,
  conditions: Schema.Struct({
    ref_name: Schema.Struct({ include: Schema.Array(Schema.String.check(Schema.isMinLength(1))) })
  }),
  rules: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      parameters: Schema.optionalKey(
        Schema.Struct({
          required_status_checks: Schema.optionalKey(Schema.Array(Schema.Struct({ context: Schema.String }))),
          required_approving_review_count: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
        })
      )
    })
  )
})

export type Ruleset = typeof GitHubRuleset.Type

const GitHubBranch = Schema.Struct({ commit: Schema.Struct({ sha: Schema.String }) })

const GitHubPull = Schema.Struct({ number: Id })

const GitHubRef = Schema.Struct({
  ref: Schema.optionalKey(Schema.String),
  object: Schema.optionalKey(Schema.Struct({ sha: Schema.optionalKey(Schema.String) }))
})

const DraftPayload = Schema.optionalKey(
  Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String, isDraft: Schema.Boolean })) })
)

const GitHubDraft = Schema.Struct({
  convertPullRequestToDraft: DraftPayload,
  markPullRequestReadyForReview: DraftPayload
})

const GitHubQueueNode = Schema.Struct({
  node: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      mergeQueueEntry: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            id: Schema.String,
            state: Schema.optionalKey(Schema.String),
            headCommit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ oid: Schema.String })))
          })
        )
      )
    })
  )
})

const GitHubQueueOrder = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      mergeQueue: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            entries: Schema.optionalKey(
              Schema.Struct({
                nodes: Schema.Array(
                  Schema.Struct({
                    position: Schema.Finite,
                    pullRequest: Schema.NullOr(Schema.Struct({ number: Id }))
                  })
                )
              })
            )
          })
        )
      )
    })
  )
})

const GitHubQueueRemovalNode = Schema.Struct({
  node: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      timelineItems: Schema.Struct({
        nodes: Schema.Array(
          Schema.Struct({
            createdAt: Schema.String,
            reason: Schema.NullOr(Schema.String),
            beforeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String }))
          })
        )
      })
    })
  )
})

const GitHubBranchQueue = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({ mergeQueue: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String }))) })
  )
})

const GitHubReview = Schema.Struct({
  user: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Id }))),
  state: Schema.optionalKey(Schema.String),
  commit_id: Schema.optionalKey(Schema.NullOr(Schema.String))
})

const GitHubCheckRun = Schema.Struct({
  id: Id,
  head_sha: Schema.optionalKey(Schema.String),
  external_id: Schema.optionalKey(Schema.NullOr(Schema.String))
})

const GitLabBranch = Schema.Struct({ commit: Schema.Struct({ id: Schema.String }) })

const GitHubTagRef = Schema.Struct({ object: Schema.Struct({ sha: Schema.String, type: Schema.String }) })

const GitHubAnnotatedTag = Schema.Struct({
  object: Schema.Struct({ sha: Schema.String, type: Schema.String })
})

const GitHubListedTag = Schema.Struct({ name: Schema.String, commit: Schema.Struct({ sha: Schema.String }) })

const GitLabListedTag = Schema.Struct({ name: Schema.String, commit: Schema.Struct({ id: Schema.String }) })

const GiteaTag = Schema.Struct({
  name: Schema.String,
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  commit: Schema.optionalKey(Schema.NullOr(Schema.Struct({ sha: Schema.optionalKey(Schema.NullOr(Schema.String)) })))
})

const GiteaAnnotatedTag = Schema.Struct({
  object: Schema.Struct({ sha: Schema.String, type: Schema.String })
})

const GitHubWorkflowRuns = Schema.Struct({
  workflow_runs: Schema.Array(Schema.Struct({ id: Id, head_sha: Schema.String }))
})

const GitLabPipeline = Schema.Struct({ sha: Schema.String })

const GitLabMergeRequest = Schema.Struct({ iid: Id })

const GitLabDiffRefs = Schema.Struct({
  diff_refs: Schema.Struct({ base_sha: Schema.String, start_sha: Schema.String, head_sha: Schema.String })
})

const GitLabRebasing = Schema.Struct({ rebase_in_progress: Schema.optionalKey(Schema.NullOr(Schema.Boolean)) })

const GitLabVersion = Schema.Struct({
  head_commit_sha: Schema.String,
  patch_id_sha: Schema.optionalKey(Schema.NullOr(Schema.String))
})

const GitLabDiff = Schema.Struct({ old_path: Schema.String, new_path: Schema.String })

const GitLabCreatedBranch = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String) }))
})

const GitLabTrain = Schema.Array(Schema.Struct({ merge_request: Schema.optionalKey(Schema.Struct({ iid: Id })) }))

/** Left out on a tier without merge trains. */
const GitLabTrains = Schema.Struct({ merge_trains_enabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)) })

const GitLabRevert = Schema.Struct({ merge_commit_sha: Schema.optionalKey(Schema.NullOr(Schema.String)) })

const GitLabApprovals = Schema.Struct({
  approved_by: Schema.Array(Schema.Struct({ user: Schema.optionalKey(Schema.Struct({ id: Id })) })),
  approved: Schema.optionalKey(Schema.Boolean)
})

const GitLabGroup = Schema.Struct({ full_path: Schema.String, full_name: Schema.String })

const GitLabHook = Schema.Struct({ id: Id })

const GitLabHookUrl = Schema.Struct({ url: Schema.String })

const GiteaBranch = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String) }))
})

const GiteaPull = Schema.Struct({
  number: Id,
  head: Schema.Struct({ ref: Schema.String }),
  base: Schema.Struct({ ref: Schema.String })
})

const writes = new Set<RawOperation>([
  'createBranch',
  'moveBranch',
  'deleteBranch',
  'setDraft',
  'retarget',
  'enqueueMerge',
  'dequeueMerge',
  'revert',
  'approveAt',
  'anchorComments',
  'runPipeline',
  'checkRun',
  'projectHook',
  'projectHookEvents'
])

type RequestOptions = Parameters<ForgeProvider['request']>[2]

/** The provider's raw transport, with every answer decoded and every failure in Kitman's terms. */
function transport(provider: ForgeProvider) {
  const decode =
    <A>(operation: RawOperation, schema: Schema.Decoder<A>) =>
    (response: { readonly data: unknown }) =>
      Schema.decodeUnknownEffect(schema)(response.data).pipe(
        Effect.mapError(() => unreadable(provider.forge, operation, writes.has(operation)))
      )

  const send = (operation: RawOperation, method: string, path: string, options?: RequestOptions) =>
    forgeCall(provider, operation, writes.has(operation), () => provider.request<unknown>(method, path, options))

  return {
    send,
    /** Sends the request and decodes its answer with `schema`. */
    read: <A>(
      operation: RawOperation,
      schema: Schema.Decoder<A>,
      method: string,
      path: string,
      options?: RequestOptions
    ) => send(operation, method, path, options).pipe(Effect.flatMap(decode(operation, schema))),
    /** As `read` for a GET, with an absent object read as `null`. */
    readOrAbsent: <A>(operation: RawOperation, schema: Schema.Decoder<A>, path: string) =>
      forgeRead(provider, operation, () => provider.request<unknown>('GET', path)).pipe(
        Effect.flatMap(response => (response === null ? Effect.succeed(null) : decode(operation, schema)(response)))
      ),
    /**
     * Every page of a listing, one hundred items at a time. Gitea-family forges cap the page at an
     * instance-configured size instead, so their listing ends only at an empty page.
     */
    list: <A>(
      operation: RawOperation,
      item: Schema.Decoder<A>,
      path: string,
      query: Record<string, string>,
      paging: 'per_page' | 'until_empty' = 'per_page',
      options: { readonly failOnCap?: boolean } = {}
    ) =>
      Effect.gen(function* () {
        const items: A[] = []
        const maxPages = 1000

        for (let page = 1; page <= maxPages; page += 1) {
          const found = yield* send(operation, 'GET', path, {
            query: { ...query, ...(paging === 'per_page' ? { per_page: '100' } : undefined), page: String(page) }
          }).pipe(Effect.flatMap(decode(operation, Schema.Array(item))))

          items.push(...found)

          if (found.length === 0 || (paging === 'per_page' && found.length < 100)) break

          if (page === maxPages && options.failOnCap === true)
            return yield* new ForgeProviderError(
              'TAG_LIST_INCOMPLETE',
              `${forgeLabel(provider.forge)} ${rawOperations[operation].label} exceeded ${maxPages} pages`
            )
        }

        return items
      }),
    graphql: <A>(
      operation: RawOperation,
      schema: Schema.Decoder<A>,
      query: string,
      variables: Record<string, string | undefined>
    ) =>
      forgeCall(provider, operation, writes.has(operation), () => {
        if (!isGitHubProvider(provider)) throw new TypeError('GitHub GraphQL is unavailable')

        return provider.graphql<unknown>(query, variables)
      }).pipe(Effect.flatMap(data => decode(operation, schema)({ data })))
  }
}

const draftPrefix = /^(?:Draft:|WIP:)\s*/i

function githubTable(provider: ForgeProvider): Partial<RawTable> {
  const { send, read, readOrAbsent, list, graphql } = transport(provider)
  const path = (repo: RepoRef) => `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
  const ref = (branch: string) => encodeURIComponent(`heads/${branch}`)

  const head = (written: typeof GitHubRef.Type): BranchHead => ({
    ...(written.ref === undefined
      ? undefined
      : { branch: written.ref.startsWith('refs/heads/') ? written.ref.slice(11) : written.ref }),
    ...(written.object?.sha === undefined ? undefined : { sha: written.object.sha })
  })

  return {
    branchHead: (repo, branch) =>
      readOrAbsent('branchHead', GitHubBranch, `${path(repo)}/branches/${encodeURIComponent(branch)}`).pipe(
        Effect.map(found => found?.commit.sha ?? null)
      ),
    tagHead: (repo, tag) => {
      const peel = (sha: string, depth: number): Raw<string> =>
        depth > 5
          ? Effect.fail(new ForgeProviderError('TAG_UNREADABLE', 'GitHub tag indirection exceeded maximum depth'))
          : read('tagHead', GitHubAnnotatedTag, 'GET', `${path(repo)}/git/tags/${encodeURIComponent(sha)}`).pipe(
              Effect.flatMap(annotated => {
                if (annotated.object.type === 'tag') return peel(annotated.object.sha, depth + 1)

                if (annotated.object.type === 'commit') return Effect.succeed(annotated.object.sha)

                return Effect.fail(
                  new ForgeProviderError(
                    'TAG_UNREADABLE',
                    `GitHub tag object points at unsupported type "${annotated.object.type}"`
                  )
                )
              })
            )

      return readOrAbsent('tagHead', GitHubTagRef, `${path(repo)}/git/ref/tags/${encodeURIComponent(tag)}`).pipe(
        Effect.flatMap(found =>
          found === null || found.object.type !== 'tag'
            ? Effect.succeed(found?.object.sha ?? null)
            : peel(found.object.sha, 0)
        )
      )
    },
    listTags: repo =>
      // GitHub's REST `/repos/:owner/:repo/tags` endpoint dereferences annotated tags to `commit.sha`.
      list('listTags', GitHubListedTag, `${path(repo)}/tags`, {}, 'per_page', { failOnCap: true }).pipe(
        Effect.map(tags => Object.fromEntries(tags.map(tag => [tag.name, tag.commit.sha] as const)))
      ),
    runPipeline: (repo, ref) =>
      read('runPipeline', GitHubWorkflowRuns, 'GET', `${path(repo)}/actions/runs`, {
        query: { branch: ref, per_page: '1' }
      }).pipe(
        Effect.flatMap(({ workflow_runs: [newest] }) =>
          newest === undefined
            ? Effect.succeed(null)
            : Effect.as(send('runPipeline', 'POST', `${path(repo)}/actions/runs/${newest.id}/rerun`), newest.head_sha)
        )
      ),
    changeRequestsFrom: (repo, source, target) =>
      list('changeRequestsFrom', GitHubPull, `${path(repo)}/pulls`, {
        state: 'all',
        head: `${repo.owner}:${source}`,
        ...(target === undefined ? undefined : { base: target })
      }).pipe(Effect.map(pulls => pulls.map(pull => String(pull.number)))),
    createBranch: (repo, branch, sha) =>
      read('createBranch', GitHubRef, 'POST', `${path(repo)}/git/refs`, {
        body: { ref: `refs/heads/${branch}`, sha }
      }).pipe(Effect.map(head)),
    moveBranch: (repo, branch, sha) =>
      read('moveBranch', GitHubRef, 'PATCH', `${path(repo)}/git/refs/${ref(branch)}`, {
        body: { sha, force: false }
      }).pipe(Effect.map(head)),
    deleteBranch: (repo, branch) =>
      Effect.asVoid(send('deleteBranch', 'DELETE', `${path(repo)}/git/refs/${ref(branch)}`)),
    setDraft: (_repo, target, draft) => {
      const mutation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview'

      return graphql(
        'setDraft',
        GitHubDraft,
        `mutation($pullRequestId:ID!){${mutation}(input:{pullRequestId:$pullRequestId}){pullRequest{id isDraft}}}`,
        { pullRequestId: target.nodeId }
      ).pipe(
        Effect.map(response => {
          const pullRequest = response[mutation]?.pullRequest

          return pullRequest?.id === target.nodeId ? pullRequest?.isDraft : undefined
        })
      )
    },
    retarget: (repo, number, targetBranch) =>
      Effect.asVoid(
        send('retarget', 'PATCH', `${path(repo)}/pulls/${encodeURIComponent(number)}`, { body: { base: targetBranch } })
      ),
    enqueueMerge: (_repo, target) =>
      Effect.asVoid(
        graphql(
          'enqueueMerge',
          Schema.Unknown,
          'mutation($pullRequestId:ID!,$expectedHeadOid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$pullRequestId,expectedHeadOid:$expectedHeadOid}){mergeQueueEntry{id}}}',
          { pullRequestId: target.nodeId, expectedHeadOid: target.sourceSha }
        )
      ),
    dequeueMerge: (_repo, target) =>
      Effect.asVoid(
        graphql(
          'dequeueMerge',
          Schema.Unknown,
          'mutation($pullRequestId:ID!){dequeuePullRequest(input:{id:$pullRequestId}){mergeQueueEntry{id}}}',
          { pullRequestId: target.nodeId }
        )
      ),
    queueEntry: (_repo, target) =>
      graphql(
        'queueEntry',
        GitHubQueueNode,
        'query($pullRequestId:ID!){node(id:$pullRequestId){... on PullRequest{id mergeQueueEntry{id state headCommit{oid}}}}}',
        { pullRequestId: target.nodeId }
      ).pipe(
        Effect.flatMap(({ node }) => {
          if (node === null || node.id !== target.nodeId)
            return Effect.fail(unreadable(provider.forge, 'queueEntry', false))
          const entry = node.mergeQueueEntry

          return Effect.succeed(
            entry === undefined || entry === null
              ? undefined
              : {
                  unmergeable: entry.state === 'UNMERGEABLE',
                  ...(entry.headCommit === undefined || entry.headCommit === null
                    ? undefined
                    : { revision: entry.headCommit.oid })
                }
          )
        })
      ),
    queueOrder: (repo, branch) =>
      graphql(
        'queueOrder',
        GitHubQueueOrder,
        'query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){entries(first:100){nodes{position pullRequest{number}}}}}}',
        { owner: repo.owner, name: repo.name, branch }
      ).pipe(
        Effect.map(({ repository }) =>
          repository?.mergeQueue?.entries?.nodes
            .toSorted((one, other) => one.position - other.position)
            .flatMap(({ pullRequest }) => (pullRequest === null ? [] : [String(pullRequest.number)]))
        )
      ),
    queueRemoval: (_repo, target) =>
      graphql(
        'queueRemoval',
        GitHubQueueRemovalNode,
        'query($pullRequestId:ID!){node(id:$pullRequestId){... on PullRequest{id timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt reason beforeCommit{oid}}}}}}}',
        { pullRequestId: target.nodeId }
      ).pipe(
        Effect.flatMap(({ node }) => {
          if (node === null || node.id !== target.nodeId)
            return Effect.fail(unreadable(provider.forge, 'queueRemoval', false))

          const removal = node.timelineItems.nodes.at(-1)

          return Effect.succeed(
            removal === undefined
              ? undefined
              : {
                  reason: removal.reason ?? 'unknown',
                  at: removal.createdAt,
                  ...(removal.beforeCommit === null ? undefined : { revision: removal.beforeCommit.oid })
                }
          )
        })
      ),
    hasMergeQueue: (repo, branch) =>
      graphql(
        'hasMergeQueue',
        GitHubBranchQueue,
        'query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){id}}}',
        { owner: repo.owner, name: repo.name, branch }
      ).pipe(Effect.map(({ repository }) => repository?.mergeQueue !== undefined && repository.mergeQueue !== null)),
    rulesets: repo => list('rulesets', GitHubRuleset, `${path(repo)}/rulesets`, { includes_parents: 'true' }),
    approveAt: (repo, number, sha) =>
      read('approveAt', GitHubReview, 'POST', `${path(repo)}/pulls/${encodeURIComponent(number)}/reviews`, {
        body: { event: 'APPROVE', commit_id: sha }
      }).pipe(
        Effect.map(review =>
          review.user === undefined ||
          review.user === null ||
          review.commit_id === undefined ||
          review.commit_id === null
            ? undefined
            : { reviewerId: String(review.user.id), approved: review.state === 'APPROVED', commitSha: review.commit_id }
        )
      ),
    anchorComments: (repo, number, comments) =>
      Effect.asVoid(
        send('anchorComments', 'POST', `${path(repo)}/pulls/${encodeURIComponent(number)}/reviews`, {
          body: {
            event: 'COMMENT',
            comments: comments.map(comment => ({ ...comment, side: 'RIGHT' }))
          }
        })
      ),
    checkRun: (repo, sha, run) =>
      read('checkRun', GitHubCheckRun, 'POST', `${path(repo)}/check-runs`, {
        body: {
          name: run.name,
          head_sha: sha,
          external_id: run.externalId,
          status: run.status,
          ...(run.conclusion === undefined ? undefined : { conclusion: run.conclusion }),
          output: { title: run.title, summary: run.summary }
        }
      }).pipe(
        Effect.map(published => ({
          id: String(published.id),
          ...(published.head_sha === undefined ? undefined : { sha: published.head_sha }),
          ...(published.external_id === undefined || published.external_id === null
            ? undefined
            : { externalId: published.external_id })
        }))
      )
  }
}

function gitlabTable(provider: ForgeProvider): Partial<RawTable> {
  const { send, read, readOrAbsent, list } = transport(provider)
  const path = (repo: RepoRef) => `/projects/${encodeURIComponent(`${repo.owner}/${repo.name}`)}`
  const mergeRequest = (repo: RepoRef, number: string) => `${path(repo)}/merge_requests/${encodeURIComponent(number)}`

  return {
    branchHead: (repo, branch) =>
      readOrAbsent('branchHead', GitLabBranch, `${path(repo)}/repository/branches/${encodeURIComponent(branch)}`).pipe(
        Effect.map(found => found?.commit.id ?? null)
      ),
    tagHead: (repo, tag) =>
      readOrAbsent('tagHead', GitLabBranch, `${path(repo)}/repository/tags/${encodeURIComponent(tag)}`).pipe(
        Effect.map(found => found?.commit.id ?? null)
      ),
    listTags: repo =>
      // GitLab's `commit.id` is always the peeled commit SHA; `target` is the tag object SHA for annotated tags.
      list('listTags', GitLabListedTag, `${path(repo)}/repository/tags`, {}, 'per_page', { failOnCap: true }).pipe(
        Effect.map(tags => Object.fromEntries(tags.map(tag => [tag.name, tag.commit.id] as const)))
      ),
    runPipeline: (repo, ref) =>
      read('runPipeline', GitLabPipeline, 'POST', `${path(repo)}/pipeline`, { body: { ref } }).pipe(
        Effect.map(created => created.sha)
      ),
    changeRequestsFrom: (repo, source, target) =>
      list('changeRequestsFrom', GitLabMergeRequest, `${path(repo)}/merge_requests`, {
        state: 'all',
        source_branch: source,
        ...(target === undefined ? undefined : { target_branch: target })
      }).pipe(Effect.map(entries => entries.map(entry => String(entry.iid)))),
    createBranch: (repo, branch, sha) =>
      read('createBranch', GitLabCreatedBranch, 'POST', `${path(repo)}/repository/branches`, {
        query: { branch, ref: sha }
      }).pipe(
        Effect.map(created => ({
          ...(created.name === undefined ? undefined : { branch: created.name }),
          ...(created.commit?.id === undefined ? undefined : { sha: created.commit.id })
        }))
      ),
    deleteBranch: (repo, branch) =>
      Effect.asVoid(send('deleteBranch', 'DELETE', `${path(repo)}/repository/branches/${encodeURIComponent(branch)}`)),
    setDraft: (repo, target, draft) => {
      const title = draft ? `Draft: ${target.title.replace(draftPrefix, '')}` : target.title.replace(draftPrefix, '')

      return forgeCall(provider, 'setDraft', true, () =>
        provider.threads.update(
          { forge: provider.forge, instance: provider.instance, repo, kind: 'pull_request', number: target.number },
          { title }
        )
      ).pipe(Effect.map(updated => updated.isDraft))
    },
    enqueueMerge: (repo, target) =>
      Effect.asVoid(
        send('enqueueMerge', 'POST', `${path(repo)}/merge_trains/merge_requests/${encodeURIComponent(target.number)}`, {
          body: { sha: target.sourceSha }
        })
      ),
    queueEntry: (repo, target) =>
      readOrAbsent(
        'queueEntry',
        GitLabTrain,
        `${path(repo)}/merge_trains/${encodeURIComponent(target.targetBranch)}`
      ).pipe(
        Effect.map(train =>
          (train ?? []).some(entry => String(entry.merge_request?.iid) === target.number)
            ? { unmergeable: false }
            : undefined
        )
      ),
    hasMergeQueue: repo =>
      read('hasMergeQueue', GitLabTrains, 'GET', path(repo)).pipe(
        Effect.map(project => project.merge_trains_enabled === true)
      ),
    revert: (repo, number, sha) =>
      read('revert', GitLabRevert, 'POST', `${mergeRequest(repo, number)}/revert`, { query: { sha }, body: {} }).pipe(
        Effect.map(reverted => reverted.merge_commit_sha ?? undefined)
      ),
    // GitLab reports `rebase_in_progress` only when asked for it.
    isRebasing: (repo, number) =>
      read('isRebasing', GitLabRebasing, 'GET', mergeRequest(repo, number), {
        query: { include_rebase_in_progress: 'true' }
      }).pipe(Effect.map(found => found.rebase_in_progress === true)),
    // GitLab lists the newest version first, and a head has several once its target branch changed.
    patchIds: (repo, number) =>
      list('patchIds', GitLabVersion, `${mergeRequest(repo, number)}/versions`, {}).pipe(
        Effect.map(
          versions =>
            new Map(
              versions
                .toReversed()
                .flatMap(({ head_commit_sha: head, patch_id_sha: patchId }) =>
                  patchId === undefined || patchId === null ? [] : [[head.toLowerCase(), patchId] as const]
                )
            )
        )
      ),
    approveAt: (repo, number, sha) =>
      send('approveAt', 'POST', `${mergeRequest(repo, number)}/approve`, { body: { sha } }).pipe(Effect.as(undefined)),
    // GitLab has no review to batch them in, so each line gets its own diff discussion. A position names the file on
    // both sides, so a renamed file's comment carries the path it had before.
    anchorComments: (repo, number, comments) =>
      Effect.gen(function* () {
        const { diff_refs } = yield* read('anchorComments', GitLabDiffRefs, 'GET', mergeRequest(repo, number))
        const diffs = yield* list('anchorComments', GitLabDiff, `${mergeRequest(repo, number)}/diffs`, {})
        const before = new Map(diffs.map(diff => [diff.new_path, diff.old_path]))

        yield* Effect.forEach(
          comments,
          comment =>
            send('anchorComments', 'POST', `${mergeRequest(repo, number)}/discussions`, {
              body: {
                body: comment.body,
                position: {
                  position_type: 'text',
                  ...diff_refs,
                  old_path: before.get(comment.path) ?? comment.path,
                  new_path: comment.path,
                  new_line: comment.line
                }
              }
            }),
          { discard: true }
        )
      }),
    approvals: (repo, number) =>
      read('approvals', GitLabApprovals, 'GET', `${mergeRequest(repo, number)}/approvals`).pipe(
        Effect.map(body => ({
          approvals: body.approved_by.flatMap(entry =>
            entry.user === undefined ? [] : [{ reviewerId: String(entry.user.id), approved: true }]
          ),
          ...(body.approved === undefined ? undefined : { rulesMet: body.approved })
        }))
      ),
    groups: () =>
      list('groups', GitLabGroup, '/groups', { min_access_level: '10' }).pipe(
        Effect.map(groups => groups.map(group => ({ fullPath: group.full_path, name: group.full_name })))
      ),
    // GitLab turns push events on unless a hook turns them off.
    projectHook: (repo, hook) =>
      read('projectHook', GitLabHook, 'POST', `${path(repo)}/hooks`, {
        body: {
          url: hook.url,
          token: hook.secret,
          push_events: false,
          enable_ssl_verification: true,
          ...Object.fromEntries(hook.nativeEvents.map(event => [event, true]))
        }
      }).pipe(Effect.map(created => String(created.id))),
    // GitLab needs the hook's url on every edit, and drops its token when the url changes.
    projectHookEvents: (repo, id, nativeEvents) =>
      read('projectHookEvents', GitLabHookUrl, 'GET', `${path(repo)}/hooks/${encodeURIComponent(id)}`).pipe(
        Effect.flatMap(({ url }) =>
          send('projectHookEvents', 'PUT', `${path(repo)}/hooks/${encodeURIComponent(id)}`, {
            body: { url, ...Object.fromEntries(nativeEvents.map(event => [event, true])) }
          })
        ),
        Effect.asVoid
      )
  }
}

/** Forgejo and Gitea share Gitea's API; creating a branch at a commit needs Gitea 1.21 or Forgejo 7. */
function giteaTable(provider: ForgeProvider): Partial<RawTable> {
  const { read, readOrAbsent, list } = transport(provider)
  const path = (repo: RepoRef) => `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
  const branchPath = (branch: string) => branch.split('/').map(encodeURIComponent).join('/')
  const label = forgeLabel(provider.forge)

  const peelTag = (operation: 'tagHead' | 'listTags', repo: RepoRef, sha: string, depth = 0): Raw<string> =>
    depth > 5
      ? Effect.fail(new ForgeProviderError('TAG_UNREADABLE', `${label} tag indirection exceeded maximum depth`))
      : read(operation, GiteaAnnotatedTag, 'GET', `${path(repo)}/git/tags/${encodeURIComponent(sha)}`).pipe(
          Effect.flatMap(annotated => {
            if (annotated.object.type === 'tag') return peelTag(operation, repo, annotated.object.sha, depth + 1)

            if (annotated.object.type === 'commit') return Effect.succeed(annotated.object.sha)

            return Effect.fail(
              new ForgeProviderError(
                'TAG_UNREADABLE',
                `${label} tag object points at unsupported type "${annotated.object.type}"`
              )
            )
          })
        )

  const resolveTag = (operation: 'tagHead' | 'listTags', repo: RepoRef, tag: typeof GiteaTag.Type): Raw<string> => {
    const commitSha = tag.commit?.sha

    if (commitSha !== undefined && commitSha !== null && commitSha.length > 0) return Effect.succeed(commitSha)

    if (tag.id !== undefined && tag.id !== null && tag.id.length > 0) return peelTag(operation, repo, tag.id)

    return Effect.fail(
      new ForgeProviderError('MALFORMED_PROVIDER_RESPONSE', `${label} tag "${tag.name}" is missing its commit SHA`)
    )
  }

  return {
    branchHead: (repo, branch) =>
      readOrAbsent('branchHead', GiteaBranch, `${path(repo)}/branches/${branchPath(branch)}`).pipe(
        Effect.map(found => found?.commit?.id ?? null)
      ),
    tagHead: (repo, tag) =>
      readOrAbsent('tagHead', GiteaTag, `${path(repo)}/tags/${encodeURIComponent(tag)}`).pipe(
        Effect.flatMap(found => (found === null ? Effect.succeed(null) : resolveTag('tagHead', repo, found)))
      ),
    listTags: repo =>
      list('listTags', GiteaTag, `${path(repo)}/tags`, {}, 'until_empty', { failOnCap: true }).pipe(
        Effect.flatMap(tags =>
          Effect.forEach(tags, tag => Effect.map(resolveTag('listTags', repo, tag), sha => [tag.name, sha] as const), {
            concurrency: 4
          })
        ),
        Effect.map(entries => Object.fromEntries(entries))
      ),
    // ponytail: Gitea's pull listing has no head filter, so this reads every pull; upstream a filter if it gets slow.
    changeRequestsFrom: (repo, source, target) =>
      list('changeRequestsFrom', GiteaPull, `${path(repo)}/pulls`, { state: 'all' }, 'until_empty').pipe(
        Effect.map(pulls =>
          pulls
            .filter(pull => pull.head.ref === source && (target === undefined || pull.base.ref === target))
            .map(pull => String(pull.number))
        )
      ),
    createBranch: (repo, branch, sha) =>
      read('createBranch', GiteaBranch, 'POST', `${path(repo)}/branches`, {
        body: { new_branch_name: branch, old_ref_name: sha }
      }).pipe(
        Effect.map(created => ({
          ...(created.name === undefined ? undefined : { branch: created.name }),
          ...(created.commit?.id === undefined ? undefined : { sha: created.commit.id })
        }))
      )
  }
}

function table(provider: ForgeProvider): Partial<RawTable> {
  return Match.value(provider.forge).pipe(
    Match.when('github', () => githubTable(provider)),
    Match.when('gitlab', () => gitlabTable(provider)),
    Match.when('forgejo', () => giteaTable(provider)),
    Match.when('gitea', () => giteaTable(provider)),
    Match.orElse(() => ({}))
  )
}

/** Whether `provider`'s forge has `operation` and its gating verb is fully supported. */
export function rawSupported(provider: ForgeProvider, operation: RawOperation) {
  return table(provider)[operation] !== undefined && fullySupported(provider, rawOperations[operation].verb)
}

/** The raw calls for `provider`, each refused unless its forge has it and its gating verb is fully supported. */
export function rawCalls(provider: ForgeProvider) {
  const calls = table(provider)

  function run<Operation extends RawOperation, Result>(
    operation: Operation,
    call: (implementation: NonNullable<RawTable[Operation]>) => Raw<Result>
  ): Raw<Result> {
    const implementation = calls[operation]
    const { verb, label } = rawOperations[operation]

    if (implementation === undefined) return Effect.fail(refusal(provider.forge, label))

    // SAFETY: `calls[operation]` is the table entry for `operation`, checked present above.
    return Effect.andThen(requireVerb(provider, verb, label), () =>
      call(implementation as NonNullable<RawTable[Operation]>)
    )
  }

  return {
    branchHead: (repo: RepoRef, branch: string) => run('branchHead', branchHead => branchHead(repo, branch)),
    tagHead: (repo: RepoRef, tag: string) => run('tagHead', tagHead => tagHead(repo, tag)),
    listTags: (repo: RepoRef) => run('listTags', listTags => listTags(repo)),
    runPipeline: (repo: RepoRef, ref: string) => run('runPipeline', start => start(repo, ref)),
    changeRequestsFrom: (repo: RepoRef, source: string, target?: string) =>
      run('changeRequestsFrom', list => list(repo, source, target)),
    createBranch: (repo: RepoRef, branch: string, sha: string) =>
      run('createBranch', create => create(repo, branch, sha)),
    moveBranch: (repo: RepoRef, branch: string, sha: string) => run('moveBranch', move => move(repo, branch, sha)),
    deleteBranch: (repo: RepoRef, branch: string) => run('deleteBranch', remove => remove(repo, branch)),
    setDraft: (repo: RepoRef, target: DraftTarget, draft: boolean) => run('setDraft', set => set(repo, target, draft)),
    retarget: (repo: RepoRef, number: string, targetBranch: string) =>
      run('retarget', retarget => retarget(repo, number, targetBranch)),
    enqueueMerge: (repo: RepoRef, target: QueueTarget) => run('enqueueMerge', enqueue => enqueue(repo, target)),
    hasMergeQueue: (repo: RepoRef, branch: string) => run('hasMergeQueue', has => has(repo, branch)),
    dequeueMerge: (repo: RepoRef, target: QueueTarget) => run('dequeueMerge', dequeue => dequeue(repo, target)),
    queueEntry: (repo: RepoRef, target: QueueTarget) => run('queueEntry', entry => entry(repo, target)),
    queueOrder: (repo: RepoRef, branch: string) => run('queueOrder', order => order(repo, branch)),
    queueRemoval: (repo: RepoRef, target: QueueTarget) => run('queueRemoval', removal => removal(repo, target)),
    revert: (repo: RepoRef, number: string, sha: string) => run('revert', revert => revert(repo, number, sha)),
    isRebasing: (repo: RepoRef, number: string) => run('isRebasing', isRebasing => isRebasing(repo, number)),
    patchIds: (repo: RepoRef, number: string) => run('patchIds', patchIds => patchIds(repo, number)),
    rulesets: (repo: RepoRef) => run('rulesets', rulesets => rulesets(repo)),
    approveAt: (repo: RepoRef, number: string, sha: string) => run('approveAt', approve => approve(repo, number, sha)),
    approvals: (repo: RepoRef, number: string) => run('approvals', approvals => approvals(repo, number)),
    anchorComments: (repo: RepoRef, number: string, comments: readonly AnchorComment[]) =>
      run('anchorComments', anchor => anchor(repo, number, comments)),
    groups: () => run('groups', groups => groups()),
    checkRun: (repo: RepoRef, sha: string, checkRun: CheckRun) =>
      run('checkRun', publish => publish(repo, sha, checkRun)),
    projectHook: (repo: RepoRef, hook: ProjectHook) => run('projectHook', create => create(repo, hook)),
    projectHookEvents: (repo: RepoRef, id: string, nativeEvents: readonly string[]) =>
      run('projectHookEvents', update => update(repo, id, nativeEvents))
  }
}
