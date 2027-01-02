import { ForgeProviderError } from '@kitman/application'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import type {
  Check,
  CheckState,
  Comparison,
  ForgeProvider,
  Release,
  ReleaseInput,
  RepoRef,
  ResolvedThreadRef,
  Review,
  ReviewComment,
  Thread
} from 'forges'
import { isUnsupported, UnsupportedOperationError } from 'forges'
import { upsertComment, withCommentMarker } from 'forges/helpers'
import { changedFiles, diffStatFromFiles } from './changed-files'
import {
  forgeCall,
  forgeLabel,
  forgeListing,
  forgeRead,
  fullySupported,
  requireVerb,
  type ForgeCallError
} from './errors'
import {
  rawCalls,
  rawSupported,
  type AnchorComment,
  type Approval,
  type Approvals,
  type CheckRun,
  type ProjectHook,
  type DraftTarget,
  type QueueRemoval,
  type QueueTarget
} from './raw'
import { jobLogTail } from './job-log'
import { isSignedOff } from './sign-off'

/** A job whose log `ci.log` reads: GitLab's own, or a check run of GitHub Actions, whose id is its job's. */
const isCiJob = ({ ref, run }: Check) => ref.type === 'job' || (ref.type === 'check_run' && run !== undefined)

/** A ChangeRequest as the forge reports it, in Kitman's terms. */
export interface ChangeRequestRecord {
  readonly number: string
  readonly title: string
  readonly body: string
  readonly state: 'opened' | 'closed' | 'merged'
  readonly draft: boolean
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly sourceSha?: string
  readonly targetSha?: string
  readonly sourceRepositoryId?: string
  readonly mergeSha?: string
  readonly mergedAt?: Date
  readonly url?: string
  /** The forge's global id for it, which some raw calls address it by. */
  readonly nodeId?: string
  readonly reviewers: readonly { readonly login: string; readonly team: boolean }[]
  /** The pipeline state the forge reports with the ChangeRequest, where it reports one. */
  readonly checkState?: 'pending' | 'success' | 'failure' | 'unknown'
  /** The forge's own payload, for the fields `forges` does not model. */
  readonly payload: unknown
}

export interface ReviewCommentRecord {
  readonly id: string
  readonly body: string
  readonly inReplyTo?: string
  readonly threadId?: string
}

export interface CheckRecord {
  readonly id: string
  readonly name: string
  /** The app that ran it, which only GitHub names. */
  readonly app?: string
  readonly state: CheckState
  readonly stateRaw: string
  readonly conclusionRaw?: string
  readonly externalId?: string
  readonly sha?: string
}

export interface RepositoryRecord {
  readonly id: string
  readonly owner: string
  readonly name: string
  readonly defaultBranch?: string
  readonly url?: string
  readonly archived: boolean
  readonly writeAccess?: boolean
}

function toChangeRequest(thread: Thread): ChangeRequestRecord {
  const branches = thread.branches

  return {
    number: thread.ref.number,
    title: thread.title,
    body: thread.body ?? '',
    state: Match.value(thread.state).pipe(
      Match.when('open', () => 'opened' as const),
      Match.when('merged', () => 'merged' as const),
      Match.orElse(() => 'closed' as const)
    ),
    draft: thread.isDraft,
    sourceBranch: branches?.head.ref ?? '',
    targetBranch: branches?.base.ref ?? '',
    ...(branches?.head.sha === undefined ? undefined : { sourceSha: branches.head.sha }),
    ...(branches?.base.sha === undefined ? undefined : { targetSha: branches.base.sha }),
    ...(branches?.head.repo?.externalId === undefined
      ? undefined
      : { sourceRepositoryId: branches.head.repo.externalId }),
    ...(branches?.mergeCommitSha === undefined ? undefined : { mergeSha: branches.mergeCommitSha }),
    ...(thread.mergedAt === undefined ? undefined : { mergedAt: thread.mergedAt }),
    ...(thread.url === undefined ? undefined : { url: thread.url }),
    ...(thread.ref.externalId === undefined ? undefined : { nodeId: thread.ref.externalId }),
    reviewers: thread.reviewers.map(reviewer => ({ login: reviewer.actor.login, team: reviewer.isTeam === true })),
    ...(thread.checks === undefined ? undefined : { checkState: thread.checks.state }),
    payload: thread.raw
  }
}

/** The fields of a forge's own payload, which `forges` keeps as `raw`, that Kitman reads. */
const CheckPayload = Schema.Struct({
  external_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  head_sha: Schema.optionalKey(Schema.String),
  sha: Schema.optionalKey(Schema.String)
})

const ReleasePayload = Schema.Struct({
  target_commitish: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String) }))
})

const ReviewPayload = Schema.Struct({ commit_id: Schema.optionalKey(Schema.NullOr(Schema.String)) })

function toCheck(check: Check): CheckRecord {
  const raw = Option.getOrUndefined(Schema.decodeUnknownOption(CheckPayload)(check.raw))
  const sha = raw?.head_sha ?? raw?.sha

  return {
    id: check.ref.id,
    name: check.name,
    ...(check.ref.app === undefined ? undefined : { app: check.ref.app }),
    state: check.state,
    stateRaw: check.stateRaw,
    ...(check.conclusionRaw === undefined ? undefined : { conclusionRaw: check.conclusionRaw }),
    ...(raw?.external_id === undefined || raw.external_id === null ? undefined : { externalId: raw.external_id }),
    ...(sha === undefined ? undefined : { sha })
  }
}

function toReviewComment(comment: Pick<ReviewComment, 'ref' | 'body' | 'inReplyTo' | 'thread'>): ReviewCommentRecord {
  return {
    id: comment.ref?.id ?? '',
    body: comment.body,
    ...(comment.inReplyTo === undefined ? undefined : { inReplyTo: comment.inReplyTo }),
    ...(comment.thread === undefined ? undefined : { threadId: comment.thread.id })
  }
}

/** Whether approvals can be read, natively or through the raw-call table. */
export function approvalsSupported(provider: ForgeProvider) {
  return fullySupported(provider, 'threads.reviews') || rawSupported(provider, 'approvals')
}

/** The commit a release tags, which `forges` keeps only in the forge's own payload. */
export function releaseRevision(release: Release) {
  const raw = Option.getOrUndefined(Schema.decodeUnknownOption(ReleasePayload)(release.raw))
  const revision = raw?.target_commitish ?? raw?.commit?.id

  return revision === undefined || revision.length === 0 ? undefined : revision
}

/** Each reviewer's latest review; a review naming no reviewer cannot be trusted as anyone's. */
function latestApprovals(reviews: readonly Review[]): Effect.Effect<Approvals, ForgeProviderError> {
  const latest = new Map<string, Approval>()

  for (const review of [...reviews].sort(
    (left, right) => (left.submittedAt?.getTime() ?? 0) - (right.submittedAt?.getTime() ?? 0)
  )) {
    const commitSha = Option.getOrUndefined(Schema.decodeUnknownOption(ReviewPayload)(review.raw))?.commit_id
    const reviewerId = review.author?.id

    if (reviewerId === undefined)
      return Effect.fail(new ForgeProviderError('MALFORMED_PROVIDER_RESPONSE', 'A review names no reviewer'))

    latest.set(reviewerId, {
      reviewerId,
      approved: review.state === 'approved',
      ...(commitSha === undefined || commitSha === null ? undefined : { commitSha })
    })
  }

  return Effect.succeed({ approvals: [...latest.values()] })
}

/** A file's patch, as forges send it from its first hunk on, reduced to the lines it removes and adds. */
function changedLines(patch: string) {
  return patch
    .split('\n')
    .filter(line => line.startsWith('+') || line.startsWith('-'))
    .join('\n')
}

/** GitLab says from 18.4 on whether it left a file's changed lines out. */
const GitLabDiffs = Schema.Struct({
  diffs: Schema.Array(
    Schema.Struct({
      collapsed: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
      too_large: Schema.optionalKey(Schema.NullOr(Schema.Boolean))
    })
  )
})

/** Whether the forge left out the changed lines of each file compared; where it does not say, one with no patch may be. */
function linesLeftOut({ files, raw }: Pick<Comparison, 'files' | 'raw'>) {
  const diffs = Option.getOrUndefined(Schema.decodeUnknownOption(GitLabDiffs)(raw))?.diffs

  return files.map((file, index) => {
    const flags = [diffs?.[index]?.collapsed, diffs?.[index]?.too_large]

    return flags.includes(true) || (!flags.includes(false) && (file.patch ?? '') === '')
  })
}

/** Whether a patch only says that a binary file differs, as git words it. */
const isBinaryPatch = (patch = '') => patch.startsWith('Binary files ')

/** The most files the Review page lists of one ChangeRequest. */
const fileLimit = 300

/** The most items GitHub and GitLab send on one page of a listing; their defaults are 30 and 20. */
const listingPage = 100

/** The most commits of a ChangeRequest read for their sign-off. */
const unsignedLimit = 1000

/** Whether a comparison read with `limit` left no commit out. */
const hasEveryCommit = ({ aheadBy, commits }: Pick<Comparison, 'aheadBy' | 'commits'>, limit: number) =>
  aheadBy === undefined ? commits.length < limit : aheadBy <= commits.length

/** One repository on one forge, through `forges`, in Kitman's terms. */

const CheckCommit = Schema.Union([
  Schema.Struct({ head_sha: Schema.String }),
  Schema.Struct({ commit: Schema.Struct({ id: Schema.String }) }),
  Schema.Struct({ pipeline: Schema.Struct({ sha: Schema.String }) })
])

/** The commit a check ran on, as GitHub's check run or GitLab's job carries it; unknown for another forge. */
const checkCommit = <Raw>(raw: Raw) =>
  Option.getOrUndefined(
    Option.map(Schema.decodeUnknownOption(CheckCommit)(raw), commit =>
      'head_sha' in commit ? commit.head_sha : 'commit' in commit ? commit.commit.id : commit.pipeline.sha
    )
  )

export class ForgeClient {
  readonly provider: ForgeProvider
  readonly repo: RepoRef

  constructor(
    provider: ForgeProvider,
    repository: { readonly owner: string; readonly name: string; readonly id?: string }
  ) {
    this.provider = provider
    this.repo = {
      forge: provider.forge,
      instance: provider.instance,
      owner: repository.owner,
      name: repository.name,
      ...(repository.id === undefined ? undefined : { externalId: repository.id })
    }
  }

  get forge() {
    return this.provider.forge
  }

  private thread(number: string): ResolvedThreadRef {
    return {
      forge: this.provider.forge,
      instance: this.provider.instance,
      repo: this.repo,
      kind: 'pull_request',
      number
    }
  }

  private raw() {
    return (this.calls ??= rawCalls(this.provider))
  }

  private calls: ReturnType<typeof rawCalls> | undefined

  repository() {
    return Effect.andThen(requireVerb(this.provider, 'repos.get', 'reading a repository'), () =>
      forgeCall(this.provider, 'repository_read', false, () => this.provider.repos.get(this.repo)).pipe(
        Effect.map((repo): RepositoryRecord => ({
          id: repo.ref.externalId ?? '',
          owner: repo.ref.owner,
          name: repo.ref.name,
          ...(repo.defaultBranch === undefined ? undefined : { defaultBranch: repo.defaultBranch }),
          ...(repo.url === undefined ? undefined : { url: repo.url }),
          archived: repo.isArchived,
          ...(repo.permissions === undefined
            ? undefined
            : { writeAccess: repo.permissions.push === true || repo.permissions.admin === true })
        }))
      )
    )
  }

  /** The commit `branch` points at, or `null` when there is no such branch. */
  branch(branch: string) {
    return this.raw().branchHead(this.repo, branch)
  }

  commitParents(sha: string) {
    return Effect.andThen(requireVerb(this.provider, 'commits.get', 'reading a commit'), () =>
      forgeCall(this.provider, 'commit_read', false, () =>
        this.provider.commits.get({
          forge: this.provider.forge,
          instance: this.provider.instance,
          repo: this.repo,
          sha
        })
      ).pipe(Effect.map(commit => commit.parents))
    )
  }

  isAncestor(ancestor: string, head: string) {
    return Effect.andThen(requireVerb(this.provider, 'contents.compare', 'comparing commits'), () =>
      forgeCall(this.provider, 'compare', false, () => this.provider.contents.compare(this.repo, ancestor, head)).pipe(
        Effect.map(comparison => comparison.behindBy === 0 && comparison.mergeBaseSha === ancestor)
      )
    )
  }

  /**
   * What `head` has from where it forked off `base`: its commits, oldest first, and each file's change, as the lines
   * it removes and adds. A file whose changed lines the forge leaves out, as GitLab does for a large one, has no `lines`;
   * a `binary` one has none to list.
   */
  changesSince(base: string, head: string) {
    return Effect.andThen(requireVerb(this.provider, 'contents.compare', 'comparing commits'), () =>
      forgeCall(this.provider, 'compare', false, () => this.provider.contents.compare(this.repo, base, head)).pipe(
        Effect.map(comparison => {
          const leftOut = linesLeftOut(comparison)

          return {
            commits: comparison.commits.toReversed().map(commit => ({
              sha: commit.sha,
              parents: commit.parents,
              message: commit.message,
              author: [commit.author?.name, commit.author?.email, commit.author?.date].join('\n')
            })),
            files: comparison.files
              .map((file, index) => ({
                path: file.path,
                previousPath: file.previousPath,
                status: file.status,
                binary: isBinaryPatch(file.patch),
                lines: leftOut[index] === true ? undefined : changedLines(file.patch ?? '')
              }))
              .toSorted((left, right) => left.path.localeCompare(right.path))
          }
        })
      )
    )
  }

  /**
   * The commits `head` has from where it forked off `base`, oldest first, that neither author nor committer signed off;
   * undefined where it has more than `unsignedLimit` and those read are signed off, as an older one may not be.
   */
  unsignedCommits(base: string, head: string) {
    return Effect.andThen(requireVerb(this.provider, 'contents.compare', 'comparing commits'), () =>
      forgeCall(this.provider, 'compare', false, () =>
        this.provider.contents.compare(this.repo, base, head, { commitLimit: unsignedLimit, files: false })
      ).pipe(
        Effect.map(comparison => {
          const unsigned = comparison.commits
            .filter(commit => !isSignedOff(commit))
            .map(commit => commit.sha)
            .toReversed()

          return unsigned.length > 0 || hasEveryCommit(comparison, unsignedLimit) ? unsigned : undefined
        })
      )
    )
  }

  /**
   * The open ChangeRequests `author` opened, newest first as the forge lists them. A forge that cannot filter by author
   * lists them all, so the author is checked here too. GitHub lists pull requests as issues, with no branches, so
   * each is read again for its head.
   */
  openChangeRequestsBy(author: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.list', 'listing ChangeRequests'), () =>
      Stream.runCollect(
        forgeListing(
          this.provider,
          'change_request_list',
          this.provider.threads.list(this.repo, { kind: 'pull_request', state: 'open', author })
        )
      ).pipe(
        Effect.flatMap(threads =>
          Effect.forEach(
            threads.filter(thread => thread.author?.login === author),
            thread => {
              const listed = toChangeRequest(thread)

              // ponytail: one read per listed pull request lacking its head; a bot keeps few open.
              return listed.sourceSha === undefined
                ? Effect.map(this.changeRequest(listed.number), read => ({ ...(read ?? listed), author }))
                : Effect.succeed({ ...listed, author })
            },
            { concurrency: 4 }
          )
        )
      )
    )
  }

  changeRequest(number: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.get', 'reading a ChangeRequest'), () =>
      forgeRead(this.provider, 'change_request_read', () => this.provider.threads.get(this.thread(number))).pipe(
        Effect.map(thread => (thread === null ? null : toChangeRequest(thread)))
      )
    )
  }

  /** The files a ChangeRequest changes, at most `fileLimit`; none where the forge does not list them. */
  files(number: string) {
    if (!fullySupported(this.provider, 'threads.files')) return Effect.succeed({})

    return Stream.runCollect(
      forgeListing(this.provider, 'change_request_files_read', this.provider.threads.files(this.thread(number))).pipe(
        Stream.take(fileLimit + 1)
      )
    ).pipe(
      Effect.map(files => ({
        files: changedFiles(files.slice(0, fileLimit)),
        ...(files.length > fileLimit ? { more: true } : undefined)
      }))
    )
  }

  /**
   * The files `head` changes since it forked off `base`, under both names when renamed, with `more` when there may be
   * more than the forge lists; undefined where it cannot compare revisions.
   */
  changedSince(base: string, head: string) {
    if (!fullySupported(this.provider, 'contents.compare')) return Effect.undefined

    return forgeCall(this.provider, 'compare', false, () => this.provider.contents.compare(this.repo, base, head)).pipe(
      Effect.map(comparison => ({
        paths: comparison.files.flatMap(file =>
          file.previousPath === undefined ? [file.path] : [file.path, file.previousPath]
        ),
        ...(comparison.files.length >= fileLimit ? { more: true } : undefined)
      }))
    )
  }

  /**
   * The changed files and line counts between the merge base of `base` and `head` and `head`, marking `truncated` when
   * the forge may have capped the list; undefined where the forge cannot compare revisions.
   */
  diffStatSince(base: string, head: string) {
    if (!fullySupported(this.provider, 'contents.compare')) return Effect.undefined

    return forgeCall(this.provider, 'compare', false, () => this.provider.contents.compare(this.repo, base, head)).pipe(
      Effect.map(comparison => {
        const { files, truncated } = diffStatFromFiles(comparison.files, { limit: fileLimit })

        return {
          baseSha: comparison.mergeBaseSha ?? comparison.base,
          files,
          ...(truncated ? { truncated: true } : undefined)
        }
      })
    )
  }

  /**
   * The changed files and unified patches between the merge base of `base` and `head` and `head`, marking `truncated`
   * when the forge may have capped the list; undefined where the forge cannot compare revisions.
   */
  diffPatchesSince(base: string, head: string) {
    if (!fullySupported(this.provider, 'contents.compare')) return Effect.undefined

    return forgeCall(this.provider, 'compare', false, () => this.provider.contents.compare(this.repo, base, head)).pipe(
      Effect.map(comparison => ({
        baseSha: comparison.mergeBaseSha ?? comparison.base,
        files: comparison.files.slice(0, fileLimit).map(file => ({
          path: file.path,
          ...(file.previousPath === undefined ? undefined : { previousPath: file.previousPath }),
          ...(file.patch === undefined ? undefined : { patch: file.patch }),
          ...(file.isBinary === true ? { isBinary: true } : undefined)
        })),
        ...(comparison.files.length >= fileLimit ? { truncated: true } : undefined)
      }))
    )
  }

  /** Every file of the repository at `ref`, with `more` when the forge left some out; undefined where it cannot list them. */
  filesAt(ref: string) {
    if (isUnsupported(this.provider.support('contents.tree'))) return Effect.undefined

    const listing = this.provider.contents.tree(this.repo, { ref, recursive: true, perPage: 100 })

    return Stream.runCollect(forgeListing(this.provider, 'contents_read', listing)).pipe(
      Effect.map(entries => ({
        paths: entries.filter(entry => entry.type === 'file' || entry.type === 'symlink').map(entry => entry.path),
        ...(listing.warnings.length === 0 ? undefined : { more: true })
      }))
    )
  }

  /**
   * What the directory at `path` holds at commit `revision`, by name, each with its git hash; the root for an empty path.
   * `hash` is the directory's own, which a forge that lists no path is asked by. With `more` when the forge left some out;
   * undefined where it cannot list them.
   */
  directoryAt({ revision, path, hash }: { readonly revision: string; readonly path: string; readonly hash?: string }) {
    if (isUnsupported(this.provider.support('contents.tree'))) return Effect.undefined

    const listing = this.provider.contents.tree(this.repo, {
      perPage: 100,
      ...(this.provider.forge === 'gitlab'
        ? { ref: revision, ...(path === '' ? undefined : { path }) }
        : { ref: hash ?? revision })
    })

    return Stream.runCollect(forgeListing(this.provider, 'contents_read', listing)).pipe(
      Effect.map(entries => ({
        entries: entries.map(({ path: listed, type, sha }) => ({ name: listed.split('/').at(-1) ?? '', type, sha })),
        ...(listing.warnings.length === 0 ? undefined : { more: true })
      }))
    )
  }

  /** The ChangeRequests from `sourceBranch`, in any state. */
  changeRequestsFrom(sourceBranch: string, targetBranch?: string) {
    return this.raw()
      .changeRequestsFrom(this.repo, sourceBranch, targetBranch)
      .pipe(
        Effect.andThen(numbers => Effect.forEach(numbers, number => this.changeRequest(number))),
        Effect.map(found => found.filter(changeRequest => changeRequest !== null))
      )
  }

  openChangeRequest(input: {
    readonly sourceBranch: string
    readonly targetBranch: string
    readonly title: string
    readonly body?: string
    readonly draft?: boolean
  }) {
    return Effect.andThen(requireVerb(this.provider, 'threads.create', 'opening a ChangeRequest'), () =>
      forgeCall(this.provider, 'create_change_request', true, () =>
        this.provider.threads.create(this.repo, {
          kind: 'pull_request',
          title: input.title,
          head: input.sourceBranch,
          base: input.targetBranch,
          ...(input.body === undefined ? undefined : { body: input.body }),
          ...(input.draft === undefined ? undefined : { draft: input.draft })
        })
      ).pipe(Effect.map(toChangeRequest))
    )
  }

  updateChangeRequest(
    number: string,
    update: { readonly title?: string; readonly body?: string; readonly state?: 'open' | 'closed' }
  ) {
    return Effect.andThen(requireVerb(this.provider, 'threads.update', 'updating a ChangeRequest'), () =>
      forgeCall(this.provider, 'update_change_request', true, () =>
        this.provider.threads.update(this.thread(number), update)
      ).pipe(Effect.map(toChangeRequest))
    )
  }

  setDraft(target: DraftTarget, draft: boolean) {
    return this.raw().setDraft(this.repo, target, draft)
  }

  retarget(number: string, targetBranch: string) {
    return this.raw().retarget(this.repo, number, targetBranch)
  }

  requestReview(number: string, reviewers: readonly string[], teams: readonly string[]) {
    return Effect.andThen(requireVerb(this.provider, 'threads.requestReview', 'requesting review'), () =>
      forgeCall(this.provider, 'request_review', true, () =>
        this.provider.threads.requestReview(this.thread(number), [
          ...reviewers,
          ...teams.map(team => ({
            forge: this.provider.forge,
            instance: this.provider.instance,
            login: team,
            id: team,
            typeRaw: 'Team',
            isBotHint: false
          }))
        ])
      )
    )
  }

  /** The account the credential acts as. */
  me() {
    return Effect.andThen(requireVerb(this.provider, 'users.me', 'reading the acting account'), () =>
      forgeCall(this.provider, 'principal_read', false, () => this.provider.users.me()).pipe(
        Effect.map(user => user.id)
      )
    )
  }

  approveAt(number: string, sha: string) {
    return this.raw().approveAt(this.repo, number, sha)
  }

  /** Each reviewer's latest approval state; through `threads.reviews` where the forge has it natively. */
  approvals(number: string) {
    if (!fullySupported(this.provider, 'threads.reviews')) return this.raw().approvals(this.repo, number)

    return Stream.runCollect(
      forgeListing(this.provider, 'approval_read', this.provider.threads.reviews(this.thread(number)))
    ).pipe(Effect.flatMap(latestApprovals))
  }

  /** Comments on lines of the ChangeRequest's head. */
  anchorComments(number: string, comments: readonly AnchorComment[]) {
    return this.raw().anchorComments(this.repo, number, comments)
  }

  reviewComments(number: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.reviewThreads', 'reading review threads'), () =>
      Stream.runCollect(
        forgeListing(this.provider, 'review_thread_read', this.provider.threads.reviewThreads(this.thread(number)))
      ).pipe(Effect.map(threads => threads.flatMap(thread => thread.comments.map(toReviewComment))))
    )
  }

  replyToReviewComment(number: string, comment: ReviewCommentRecord, body: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.replyToReviewComment', 'replying to a review'), () =>
      forgeCall(this.provider, 'reply_review_thread', true, () =>
        this.provider.threads.replyToReviewComment(
          this.thread(number),
          {
            ref: {
              forge: this.provider.forge,
              instance: this.provider.instance,
              thread: this.thread(number),
              id: comment.id
            },
            ...(comment.threadId === undefined ? undefined : { thread: { id: comment.threadId, resolved: false } }),
            ...(comment.inReplyTo === undefined ? undefined : { inReplyTo: comment.inReplyTo })
          },
          body
        )
      ).pipe(Effect.map(toReviewComment))
    )
  }

  comments(number: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.comments', 'reading comments'), () =>
      Stream.runCollect(
        forgeListing(this.provider, 'comment_read', this.provider.threads.comments(this.thread(number)))
      ).pipe(Effect.map(comments => comments.map(comment => ({ id: comment.ref.id, body: comment.body }))))
    )
  }

  comment(number: string, body: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.createComment', 'commenting'), () =>
      forgeCall(this.provider, 'comment', true, () =>
        this.provider.threads.createComment(this.thread(number), body)
      ).pipe(Effect.map(comment => ({ id: comment.ref.id, body: comment.body })))
    )
  }

  /** Posts the ChangeRequest's comment for `key`, or edits the one an earlier call with `key` left. */
  upsertComment(number: string, key: string, body: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.updateComment', 'editing a comment'), () =>
      forgeCall(this.provider, 'comment', true, () =>
        upsertComment(this.provider, this.thread(number), { key, body })
      ).pipe(Effect.map(result => ({ id: result.comment.ref.id, body: result.comment.body })))
    )
  }

  /** `body` as the comment for `key` reads once posted. */
  keyedComment(key: string, body: string) {
    return withCommentMarker(body, key)
  }

  checks(sha: string) {
    return Effect.andThen(requireVerb(this.provider, 'checks.list', 'reading checks'), () =>
      forgeCall(this.provider, 'read_checks', false, () => this.provider.checks.list(this.repo, sha)).pipe(
        Effect.map(page => page.items.map(toCheck))
      )
    )
  }

  /** The checks on commit `sha`, read whole. */
  allChecks(sha: string) {
    return Effect.andThen(requireVerb(this.provider, 'checks.list', 'reading checks'), () =>
      this.wholeChecks(() => this.provider.checks.list(this.repo, sha)).pipe(
        Effect.map(page => page.items.map(toCheck))
      )
    )
  }

  /** The ChangeRequest's head checks, read whole. */
  private headChecks(number: string) {
    return this.wholeChecks(() => this.provider.threads.checks(this.thread(number)))
  }

  /** Fails a read of checks that the forge left some out of, as for an endpoint that answers 403. */
  private wholeChecks(read: () => ReturnType<ForgeProvider['checks']['list']>) {
    return forgeCall(this.provider, 'read_checks', false, read).pipe(
      Effect.filterOrFail(
        page => (page.warnings ?? []).length === 0,
        () =>
          new ForgeProviderError(
            `${this.provider.forge.toUpperCase()}_CHECKS_INCOMPLETE`,
            `${forgeLabel(this.provider.forge)} left some of the pipeline's checks unread`
          )
      )
    )
  }

  /**
   * The checks of the ChangeRequest's head pipeline (GitLab's pipeline jobs, GitHub's check runs), each failed CI job
   * with the redacted tail of its log where the forge serves job logs. Only checks of `head` count: just after a push
   * the forge still names the previous commit's pipeline, which says nothing about the head.
   */
  pipeline(number: string, head: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.checks', 'reading a pipeline'), () =>
      this.headChecks(number).pipe(
        Effect.flatMap(page =>
          Effect.forEach(
            page.items.filter(check => (checkCommit(check.raw) ?? head) === head),
            check => this.withLogTail(check)
          )
        )
      )
    )
  }

  /**
   * The checks on commit `sha` that `wanted` takes, each failed CI job with the end of its log, longer than `pipeline`
   * gives it where few failed.
   */
  checksWithLogs(sha: string, wanted: (check: CheckRecord) => boolean) {
    return Effect.andThen(requireVerb(this.provider, 'checks.list', 'reading checks'), () =>
      this.wholeChecks(() => this.provider.checks.list(this.repo, sha)).pipe(
        Effect.flatMap(page => {
          const checks = page.items.filter(check => wanted(toCheck(check)))
          const maxChars = Math.min(12_000, Math.max(4_000, Math.floor(40_000 / checks.length)))

          return Effect.forEach(checks, check => this.withLogTail(check, maxChars), { concurrency: 4 })
        })
      )
    )
  }

  private withLogTail(check: Check, maxChars?: number) {
    const logTail =
      check.state !== 'failure' || !isCiJob(check) || !fullySupported(this.provider, 'ci.log')
        ? Effect.undefined
        : forgeCall(this.provider, 'read_job_log', false, () =>
            this.provider.ci
              .log({
                forge: check.ref.forge,
                instance: check.ref.instance,
                repo: check.ref.repo,
                id: check.ref.id,
                ...(check.run === undefined ? undefined : { run: check.run })
              })
              .then(log => new Response(log).text())
          ).pipe(
            Effect.map(log => jobLogTail(log, maxChars)),
            // A job whose log cannot be read is still reported, without a tail.
            Effect.orElseSucceed(() => undefined)
          )

    return Effect.map(logTail, tail => ({
      name: check.name,
      state: check.state,
      ...(check.url === undefined ? undefined : { url: check.url }),
      ...(tail === undefined ? undefined : { logTail: tail })
    }))
  }

  /** Runs the failed jobs of each pipeline at `head` again, and says how many pipelines that was. */
  rerunFailed(number: string, head: string) {
    return Effect.andThen(requireVerb(this.provider, 'ci.rerunFailed', 'running failed jobs again'), () =>
      this.headChecks(number).pipe(
        Effect.flatMap(page => {
          const failed = new Map(
            page.items.flatMap(check =>
              check.state === 'failure' && check.run !== undefined && (checkCommit(check.raw) ?? head) === head
                ? [[check.run.id, check.run] as const]
                : []
            )
          )

          return Effect.as(
            Effect.forEach(
              failed.values(),
              run => forgeCall(this.provider, 'rerun_failed_jobs', true, () => this.provider.ci.rerunFailed(run)),
              { discard: true }
            ),
            failed.size
          )
        })
      )
    )
  }

  /**
   * Runs the failed CI runs at `ref`'s newest commit again, as a person retries a failed deploy; says that commit and
   * how many reran.
   */
  rerunAt(ref: string) {
    return Effect.andThen(requireVerb(this.provider, 'ci.rerunFailed', 'running failed jobs again'), () =>
      forgeCall(this.provider, 'read_ci_runs', false, () =>
        this.provider.ci.runs(this.repo, { branch: ref, perPage: 20 }).page()
      ).pipe(
        Effect.flatMap(page => {
          // ponytail: newest 20 runs of the ref; a ref with more runs at one commit pages through them.
          const head = page.items[0]?.sha ?? ''
          const failed = page.items.filter(run => run.sha === head && run.state === 'failure')

          return Effect.as(
            Effect.forEach(
              failed,
              run => forgeCall(this.provider, 'rerun_failed_jobs', true, () => this.provider.ci.rerunFailed(run.ref)),
              { discard: true }
            ),
            { head, pipelines: failed.length }
          )
        })
      )
    )
  }

  /** Runs the newest pipeline of `ref` again in full, as a rollback redeploys an earlier tag. */
  runAgainAt(ref: string) {
    return Effect.map(this.raw().runPipeline(this.repo, ref), head => ({
      head: head ?? '',
      pipelines: head === null ? 0 : 1
    }))
  }

  /** The review conversations not yet resolved, each with its comments oldest first. */
  openReviewThreads(number: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.reviewThreads', 'reading review threads'), () =>
      Stream.runCollect(
        forgeListing(this.provider, 'review_thread_read', this.provider.threads.reviewThreads(this.thread(number)))
      ).pipe(
        Effect.map(threads =>
          threads
            .filter(thread => !thread.resolved)
            .map(thread => ({
              id: thread.id,
              ...(thread.path === undefined ? undefined : { path: thread.path }),
              ...(thread.line === undefined ? undefined : { line: thread.line }),
              ...(thread.outdated === undefined ? undefined : { outdated: thread.outdated }),
              comments: thread.comments.map(comment => ({
                ...(comment.author === undefined ? undefined : { author: comment.author.login }),
                body: comment.body
              }))
            }))
        )
      )
    )
  }

  /** On GitHub a check run, which `forges` writes only for an App it authenticates itself. */
  reportCheck(
    sha: string,
    report: CheckRun & { readonly state: Exclude<CheckState, 'unknown'> }
  ): Effect.Effect<CheckRecord, ForgeCallError> {
    if (rawSupported(this.provider, 'checkRun'))
      return this.raw()
        .checkRun(this.repo, sha, report)
        .pipe(Effect.map(run => ({ ...run, name: report.name, state: report.state, stateRaw: report.status })))

    const input = {
      name: report.name,
      state: report.state,
      description: report.summary.slice(0, 255),
      externalId: report.externalId
    }

    return Effect.andThen(requireVerb(this.provider, 'checks.report', 'publishing a check'), () =>
      forgeCall(this.provider, 'publish_check', true, () => this.provider.checks.report(this.repo, sha, input)).pipe(
        Effect.map(toCheck)
      )
    )
  }

  /** The commit `tag` points at, `null` when there is none, or `undefined` where the forge cannot say. */
  tagHead(tag: string) {
    return rawSupported(this.provider, 'tagHead') ? this.raw().tagHead(this.repo, tag) : Effect.undefined
  }

  /** Every tag on the repository mapped to its peeled commit SHA. */
  listTags() {
    return this.raw().listTags(this.repo)
  }

  release(tag: string) {
    return Effect.andThen(requireVerb(this.provider, 'releases.getByTag', 'reading a release'), () =>
      forgeRead(this.provider, 'release_read', () => this.provider.releases.getByTag(this.repo, tag))
    )
  }

  /** Publishes the release; one marked a prerelease is published as a plain release on a forge without prereleases. */
  publishRelease(input: ReleaseInput) {
    return Effect.andThen(requireVerb(this.provider, 'releases.create', 'publishing a release'), () =>
      forgeCall(this.provider, 'publish_release', true, () =>
        this.provider.releases
          .create(this.repo, input)
          .catch((cause: unknown) =>
            input.prerelease === true && cause instanceof UnsupportedOperationError
              ? this.provider.releases.create(this.repo, { ...input, prerelease: false })
              : Promise.reject(cause)
          )
      )
    )
  }

  /** Each tag of the repository with the commit it points at. */
  tags() {
    return Effect.andThen(requireVerb(this.provider, 'contents.tags', 'listing tags'), () =>
      Stream.runCollect(
        forgeListing(this.provider, 'tag_list', this.provider.contents.tags(this.repo, { perPage: listingPage }))
      ).pipe(Effect.map(tags => tags.map(tag => ({ name: tag.name, commit: tag.sha }))))
    )
  }

  /** The commit a tag, branch or sha names; null when it names none. */
  resolveRef(ref: string) {
    return Effect.andThen(requireVerb(this.provider, 'contents.resolveRef', 'resolving a ref'), () =>
      forgeRead(this.provider, 'ref_read', () => this.provider.contents.resolveRef(this.repo, ref))
    )
  }

  /**
   * The commits `head` has and `base` lacks, newest first, at most `limit` of them; `complete` is false when the forge
   * had more.
   */
  commitsBetween(base: string, head: string, limit: number) {
    return Effect.andThen(requireVerb(this.provider, 'contents.compare', 'comparing revisions'), () =>
      forgeCall(this.provider, 'compare', false, () =>
        this.provider.contents.compare(this.repo, base, head, { commitLimit: limit, files: false })
      ).pipe(
        Effect.map(comparison => ({
          commits: comparison.commits.map(commit => commit.sha),
          complete: hasEveryCommit(comparison, limit)
        }))
      )
    )
  }

  /** The commits leading to `head`, newest first, at most `limit` of them; `complete` is false when there are more. */
  commitsTo(head: string, limit: number) {
    return Effect.andThen(requireVerb(this.provider, 'commits.list', 'listing commits'), () =>
      Stream.runCollect(
        forgeListing(
          this.provider,
          'commit_list',
          this.provider.commits.list(this.repo, { ref: head, perPage: listingPage })
        ).pipe(Stream.take(limit + 1))
      ).pipe(
        Effect.map(commits => ({
          commits: commits.slice(0, limit).map(commit => commit.sha),
          complete: commits.length <= limit
        }))
      )
    )
  }

  merge(number: string, sha: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.merge', 'merging a ChangeRequest'), () =>
      forgeCall(this.provider, 'merge', true, () =>
        // A GitLab project that fixes another merge method (rebase, or squash always) refuses a merge commit: take the
        // one it allows.
        this.provider.threads
          .merge(this.thread(number), { method: 'merge', sha })
          .catch((cause: unknown) =>
            this.provider.forge === 'gitlab' && cause instanceof UnsupportedOperationError
              ? this.provider.threads.merge(this.thread(number), { sha })
              : Promise.reject(cause)
          )
      )
    )
  }

  enqueueMerge(target: QueueTarget) {
    return this.raw().enqueueMerge(this.repo, target)
  }

  dequeueMerge(target: QueueTarget) {
    return this.raw().dequeueMerge(this.repo, target)
  }

  /** The ChangeRequest's place in the forge's merge queue; undefined for one not in it. */
  queueEntry(target: QueueTarget) {
    return this.raw().queueEntry(this.repo, target)
  }

  isQueued(target: QueueTarget) {
    return Effect.map(this.queueEntry(target), entry => entry !== undefined)
  }

  /** The numbers of the ChangeRequests in `branch`'s merge queue, in order; undefined on a forge that does not say. */
  queueOrder(branch: string): Effect.Effect<readonly string[] | undefined, ForgeCallError> {
    return rawSupported(this.provider, 'queueOrder') ? this.raw().queueOrder(this.repo, branch) : Effect.undefined
  }

  /** The last time the forge's merge queue let the ChangeRequest go; undefined on a forge that does not say. */
  queueRemoval(target: QueueTarget): Effect.Effect<QueueRemoval | undefined, ForgeCallError> {
    return rawSupported(this.provider, 'queueRemoval') ? this.raw().queueRemoval(this.repo, target) : Effect.undefined
  }

  /** Whether ChangeRequests into `branch` land through the forge's own merge queue; false on a forge that has none. */
  hasMergeQueue(branch: string) {
    return this.forge === 'github' || this.forge === 'gitlab'
      ? this.raw().hasMergeQueue(this.repo, branch)
      : Effect.succeed(false)
  }

  revert(number: string, sha: string) {
    return this.raw().revert(this.repo, number, sha)
  }

  /** Whether the forge rebases a ChangeRequest onto its target on request, and says when it is done. */
  get rebases() {
    return fullySupported(this.provider, 'threads.updateBranch') && rawSupported(this.provider, 'isRebasing')
  }

  /** Asks the forge to rebase the ChangeRequest at `sha` onto its target; it does so in the background. */
  rebase(number: string, sha: string) {
    return Effect.andThen(requireVerb(this.provider, 'threads.updateBranch', 'rebasing a ChangeRequest'), () =>
      forgeCall(this.provider, 'rebase', true, () =>
        this.provider.threads.updateBranch(this.thread(number), { method: 'rebase', sha })
      )
    )
  }

  isRebasing(number: string) {
    return this.raw().isRebasing(this.repo, number)
  }

  /** Whether commits `head` and `other` both hold a file at `path`, with the same content. */
  sameContent(path: string, head: string, other: string) {
    const names = path.split('/')
    const name = names.pop()

    const hashAt = (revision: string) =>
      Effect.map(
        this.directoryAt({ revision, path: names.join('/') }),
        listing => listing?.entries.find(entry => entry.name === name)?.sha
      )

    return Effect.map(
      Effect.all([hashAt(head), hashAt(other)], { concurrency: 2 }),
      ([hash, others]) => hash !== undefined && hash === others
    )
  }

  /** Whether the forge gives two heads the ChangeRequest has had the same patch id: the same changes, wherever they sit. */
  samePatch(number: string, head: string, other: string) {
    return Effect.map(this.raw().patchIds(this.repo, number), patchIds => {
      const patchId = patchIds.get(head.toLowerCase())

      return patchId !== undefined && patchId === patchIds.get(other.toLowerCase())
    })
  }

  createBranch(branch: string, sha: string) {
    return this.raw().createBranch(this.repo, branch, sha)
  }

  moveBranch(branch: string, sha: string) {
    return this.raw().moveBranch(this.repo, branch, sha)
  }

  deleteBranch(branch: string) {
    return this.raw().deleteBranch(this.repo, branch)
  }

  branchRules(branch: string) {
    return Effect.andThen(requireVerb(this.provider, 'repos.branchRules', 'reading branch rules'), () =>
      forgeCall(this.provider, 'branch_rules', false, () => this.provider.repos.branchRules(this.repo, branch))
    )
  }

  rulesets() {
    return this.raw().rulesets(this.repo)
  }

  textFile(path: string, ref: string) {
    return Effect.andThen(requireVerb(this.provider, 'contents.getFile', 'reading a file'), () =>
      forgeRead(this.provider, 'contents_read', () =>
        this.provider.contents.getFile(this.repo, path, { ref, as: 'text' })
      ).pipe(Effect.map(file => (file?.encoding === 'utf-8' ? file.content : undefined)))
    )
  }

  /** Commits `changes` to `branch`, a new branch made from `from`. */
  commitFiles(input: {
    readonly branch: string
    readonly from: string
    readonly message: string
    readonly changes: readonly { readonly path: string; readonly content: string }[]
  }) {
    return Effect.andThen(requireVerb(this.provider, 'contents.commitFiles', 'committing files'), () =>
      forgeCall(this.provider, 'commit_files', true, () =>
        this.provider.contents.commitFiles(this.repo, {
          branch: input.branch,
          createFrom: input.from,
          message: input.message,
          changes: [...input.changes]
        })
      )
    )
  }

  /** Returns the hook's id. */
  createWebhook(hook: ProjectHook) {
    if (rawSupported(this.provider, 'projectHook')) return this.raw().projectHook(this.repo, hook)

    return Effect.andThen(requireVerb(this.provider, 'webhooks.create', 'registering a webhook'), () =>
      forgeCall(this.provider, 'webhook_create', true, () =>
        this.provider.webhooks.create(this.repo, {
          url: hook.url,
          secret: hook.secret,
          nativeEvents: [...hook.nativeEvents],
          ...(hook.events === undefined ? undefined : { events: [...hook.events] })
        })
      ).pipe(Effect.map(created => created.ref.id))
    )
  }

  /** Turns `nativeEvents` on for the project hook `id`, as GitLab has; its url, other events and secret stay as they are. */
  subscribeWebhook(id: string, nativeEvents: readonly string[]) {
    return this.raw().projectHookEvents(this.repo, id, nativeEvents)
  }

  deleteWebhook(id: string) {
    return Effect.andThen(requireVerb(this.provider, 'webhooks.delete', 'removing a webhook'), () =>
      forgeCall(this.provider, 'webhook_delete', true, () =>
        this.provider.webhooks.delete({
          forge: this.provider.forge,
          instance: this.provider.instance,
          target: this.repo,
          id
        })
      )
    )
  }
}
