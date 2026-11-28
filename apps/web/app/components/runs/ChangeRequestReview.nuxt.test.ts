import { parseDiffFromFile, processFile, type FileDiffOptions } from '@pierre/diffs'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { diffRendererKey, type DiffRenderer } from '~/utils/diff-renderer'
import ChangeRequestDiff from './ChangeRequestDiff.vue'

const head = '562e173be03b8ff2efb05345d12df18815438a4b'

type SignedIn = { person: string | undefined }

const signedIn = vi.hoisted((): SignedIn => ({ person: 'user-1' }))

mockNuxtImport('useSignedInPersonId', () => () => computed(() => signedIn.person))

const listed = {
  forge: 'GitLab',
  url: 'https://gitlab.com/acme/app/-/merge_requests/591',
  headSha: head,
  files: [
    {
      path: 'src/intake.ts',
      status: 'modified',
      additions: 2,
      deletions: 1,
      patch: '@@ -10,3 +10,4 @@\n keep\n-old\n+new\n+added\n tail',
      patchState: 'shown'
    }
  ]
}

/** The options each rendered diff was made with, so a test can select lines as a reader would. */
const made: FileDiffOptions<string, undefined>[] = []

class SelectableFileDiff {
  constructor(options: FileDiffOptions<string, undefined>) {
    made.push(options)
  }

  render() {}

  setOptions() {}

  setLineAnnotations() {}

  setSelectedLines() {}

  rerender() {}

  cleanUp() {}
}

const renderer = async (): Promise<DiffRenderer> => ({ processFile, parseDiffFromFile, FileDiff: SelectableFileDiff })

class OnScreenObserver {
  constructor(private readonly callback: IntersectionObserverCallback) {}

  observe(target: Element) {
    // SAFETY: the component reads only isIntersecting.
    this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as never)
  }

  unobserve() {}

  disconnect() {}
}

const comment = {
  id: 'comment-1',
  changeRequestId: 'cr-1',
  reviewId: 'review-1',
  path: 'src/intake.ts',
  side: 'head',
  startLine: 11,
  endLine: 12,
  headCommitSha: head,
  body: 'Name it for what it holds.',
  createdAt: '2026-11-20T10:00:00.000Z'
}

type Sent = { readonly url: string; readonly body?: unknown }

type ShownComment = typeof comment & { readonly status: { readonly state: string; readonly runId?: string } }

type SubmittedBody = {
  readonly review?: { readonly id: string; readonly outcome: string }
  readonly comments?: readonly ShownComment[]
  readonly delivery?: { readonly state: string; readonly runId?: string }
}

const serve = (submitted: SubmittedBody) => {
  const sent: Sent[] = []
  let comments: readonly ShownComment[] = []

  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const text = await new Response(init?.body ?? null).text()

    sent.push({ url, ...(text.length === 0 ? undefined : { body: JSON.parse(text) }) })

    if (url.endsWith('/files')) return Response.json(listed)

    if (url.endsWith('/review-comments')) return Response.json({ items: comments })

    if (url.endsWith('/review-submissions')) {
      comments = submitted.comments ?? []

      return Response.json(submitted)
    }

    return Response.json({})
  })

  return sent
}

const mountReview = async (changeRequestId: string) => {
  const wrapper = await mountSuspended(ChangeRequestDiff, {
    props: { changeRequestId },
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [diffRendererKey as symbol]: renderer } }
  })

  await flushPromises()

  return wrapper
}

beforeEach(() => {
  made.length = 0
  signedIn.person = 'user-1'
  window.localStorage.clear()
  vi.stubGlobal('IntersectionObserver', OnScreenObserver)
})

afterEach(() => vi.unstubAllGlobals())

const buttonNamed = (wrapper: Awaited<ReturnType<typeof mountReview>>, label: string) => {
  const button = wrapper.findAll('button').find(candidate => candidate.text() === label)

  if (button === undefined) throw new Error(`no ${label} button`)

  return button
}

describe('Reviewing a ChangeRequest in its diff', () => {
  test('selecting lines opens a comment box anchored to the file, side, lines and head commit', async () => {
    serve({})
    const wrapper = await mountReview('cr-anchor')

    made[0]?.onLineSelected?.({ start: 11, end: 12, side: 'additions' })
    await flushPromises()

    expect(wrapper.get('.kitman-diff-comment-box').text()).toContain(
      'Comment on Lines 11–12 new of src/intake.ts at 562e173'
    )
  })

  test('keeps comments pending until Request changes submits them all, then shows where the note went', async () => {
    const sent = serve({
      review: { id: 'review-1', outcome: 'changes_requested' },
      comments: [{ ...comment, status: { state: 'queued', runId: 'run-1' } }],
      delivery: { state: 'queued', runId: 'run-1' }
    })

    const wrapper = await mountReview('cr-request')

    made[0]?.onLineSelected?.({ start: 11, end: 12, side: 'additions' })
    await flushPromises()
    await wrapper.get('.kitman-diff-comment-box textarea').setValue('Name it for what it holds.')
    await wrapper.get('.kitman-diff-comment-box').trigger('submit')

    expect(wrapper.text()).toContain('Pending review: 1 comment, not sent until you submit.')
    expect(wrapper.get('.kitman-diff-comments').text()).toContain('Pending')
    expect(sent.some(request => request.url.endsWith('/review-submissions'))).toBe(false)

    await buttonNamed(wrapper, 'Request changes').trigger('click')
    await flushPromises()

    expect(sent.find(request => request.url.endsWith('/review-submissions'))?.body).toEqual({
      outcome: 'changes_requested',
      headCommitSha: head,
      comments: [
        expect.objectContaining({
          path: 'src/intake.ts',
          side: 'head',
          startLine: 11,
          endLine: 12,
          headCommitSha: head,
          body: 'Name it for what it holds.'
        })
      ]
    })
    expect(wrapper.text()).toContain('Queued for the Run working on the change')
    expect(wrapper.get('.kitman-diff-comments').text()).toContain('Queued for the agent')
    expect(wrapper.text()).not.toContain('Pending review')
  })

  test('shows each submitted comment’s status: Addressed only where the Run pushed and the lines changed', async () => {
    serve({})
    vi.stubGlobal('fetch', async (url: string) =>
      url.endsWith('/review-comments')
        ? Response.json({
            items: [
              {
                ...comment,
                headCommitSha: 'aaaaaaa',
                linesDigest: 'stale',
                status: { state: 'sent', runId: 'run-1', pushed: 'abcdef0123456' }
              },
              { ...comment, id: 'comment-2', body: 'Left alone.', status: { state: 'sent', pushed: 'abcdef0123456' } },
              {
                ...comment,
                id: 'comment-3',
                headCommitSha: 'aaaaaaa',
                linesDigest: 'stale',
                body: 'Moved on.',
                status: { state: 'resolved' }
              }
            ]
          })
        : Response.json(listed)
    )

    const wrapper = await mountReview('cr-status')
    const [addressed, untouched, resolved] = wrapper.findAll('.kitman-diff-comment')

    expect(addressed?.text()).toContain('Addressed in abcdef0')
    expect(addressed?.text()).toContain('Outdated')
    expect(untouched?.text()).toContain('Sent')
    expect(untouched?.text()).not.toContain('Addressed')
    expect(resolved?.text()).toContain('Resolved')
    expect(resolved?.text()).toContain('Outdated')
  })

  test('keeps comments on a file the diff no longer shows, with their status, lines and controls', async () => {
    serve({})
    window.localStorage.setItem(
      'kitman:review-pending:user-1:cr-gone',
      JSON.stringify([
        {
          key: 'pending-1',
          path: 'src/gone.ts',
          side: 'head',
          startLine: 4,
          endLine: 4,
          headCommitSha: head,
          body: 'Drop it.'
        }
      ])
    )
    vi.stubGlobal('fetch', async (url: string) =>
      url.endsWith('/review-comments')
        ? Response.json({
            items: [{ ...comment, path: 'src/renamed.ts', status: { state: 'sent', runId: 'run-1' } }]
          })
        : Response.json(listed)
    )

    const wrapper = await mountReview('cr-gone')
    const list = wrapper.get('[aria-label="Comments on files this diff no longer shows"]')
    const [submitted, pendingOne] = list.findAll('.kitman-diff-comment')

    expect(submitted?.text()).toContain('src/renamed.ts')
    expect(submitted?.text()).toContain('Lines 11–12 new at 562e173')
    expect(submitted?.text()).toContain('Sent')
    expect(submitted?.findAll('button').map(button => button.text())).toContain('Resolve')
    expect(pendingOne?.text()).toContain('Drop it.')
    expect(pendingOne?.findAll('button').map(button => button.text())).toContain('Remove')
  })

  test('offers Send again for a request for changes without comments whose note reached no agent', async () => {
    const sent: Sent[] = []

    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      sent.push({ url })

      if (url.endsWith('/files')) return Response.json(listed)

      if (url.endsWith('/review-comments'))
        return Response.json({
          items: [],
          notDelivered: [{ reviewId: 'review-9', reason: 'The Run settled before an agent read the note' }]
        })

      return init?.method === 'POST'
        ? Response.json({ review: { id: 'review-9', outcome: 'changes_requested' }, comments: [] })
        : Response.json({})
    })

    const wrapper = await mountReview('cr-summary-only')

    expect(wrapper.text()).toContain('A request for changes reached no agent.')
    expect(wrapper.text()).toContain('The Run settled before an agent read the note')

    await buttonNamed(wrapper, 'Send again').trigger('click')
    await flushPromises()

    expect(
      sent.some(request => request.url.endsWith('/v1/change-requests/cr-summary-only/reviews/review-9/deliveries'))
    ).toBe(true)
  })

  test('locks the draft while a review is submitting, so nothing added then is lost', async () => {
    let answer: (response: Response) => void = () => {}

    serve({})
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/files')) return Response.json(listed)

      if (url.endsWith('/review-comments')) return Response.json({ items: [] })

      return new Promise<Response>(resolve => (answer = resolve))
    })

    const wrapper = await mountReview('cr-locked')

    made[0]?.onLineSelected?.({ start: 11, end: 11, side: 'additions' })
    await flushPromises()
    await wrapper.get('.kitman-diff-comment-box textarea').setValue('First.')
    await wrapper.get('.kitman-diff-comment-box').trigger('submit')

    await buttonNamed(wrapper, 'Comment').trigger('click')
    made[0]?.onLineSelected?.({ start: 12, end: 12, side: 'additions' })
    await flushPromises()
    await wrapper.get('.kitman-diff-comment-box textarea').setValue('Second.')

    expect(buttonNamed(wrapper, 'Add to review').attributes('disabled')).toBeDefined()
    expect(wrapper.get('.kitman-diff-review textarea').attributes('disabled')).toBeDefined()

    answer(Response.json({ review: { id: 'review-1', outcome: 'commented' }, comments: [] }))
    await flushPromises()
  })

  test('keeps each reviewer’s pending comments to themselves in a shared browser', async () => {
    serve({})
    const first = await mountReview('cr-shared')

    made[0]?.onLineSelected?.({ start: 11, end: 11, side: 'additions' })
    await flushPromises()
    await first.get('.kitman-diff-comment-box textarea').setValue('Mine.')
    await first.get('.kitman-diff-comment-box').trigger('submit')
    first.unmount()

    signedIn.person = 'user-2'
    const other = await mountReview('cr-shared')

    expect(other.text()).not.toContain('Mine.')
    expect(other.text()).toContain('Select lines in the diff to comment on them.')
    other.unmount()

    signedIn.person = 'user-1'
    const back = await mountReview('cr-shared')

    expect(back.text()).toContain('Mine.')
  })
})
