import type { ReadQuestion, RunArtifact } from '@kitman/core'
import {
  planQuotePlace,
  planReviewAnswer,
  planReviewNotes,
  type PlanAddressed,
  type PlanDeclined,
  type PlanReview as Review,
  readPlanReview
} from '@kitman/core/plan-review'
import * as Schema from 'effect/Schema'
import type { FileDiffMetadata } from '@pierre/diffs'
import { parseDiffFromFile, processFile } from '@pierre/diffs'
import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { diffRendererKey, type DiffRenderer } from '~/utils/diff-renderer'
import { rangeOf } from '~/utils/plan-selection'
import PlanReview from './PlanReview.vue'

const at = '2026-11-20T10:00:00.000Z'

const first = '# Single sign-on\n\nAdmins **sign in** with SSO.\n\n## Tickets\n\n### api: Build api\n\n- [ ] api works'

const second = first.replace('Admins', 'Everyone')

const review = {
  revision: 1,
  comments: [
    { id: 'c1', quote: 'Admins', body: 'Members too.', line: 3, start: 14, end: 20 },
    { id: 'c2', quote: 'Build api', body: 'Name it.', line: 7, start: 50, end: 59 }
  ]
}

const document_ = (
  revision: number,
  text: string,
  answered: {
    readonly review?: Review
    readonly addressed?: readonly PlanAddressed[]
    readonly declined?: readonly PlanDeclined[]
  } = {}
): RunArtifact => ({
  id: `artifact-${revision}`,
  runId: 'run-1',
  step: `document:${revision}`,
  kind: 'plan_document',
  title: 'Single sign-on',
  text,
  data: { revision, ...answered },
  createdAt: at
})

const revised = document_(2, second, {
  review,
  addressed: [{ comment: 'c1', how: 'Everyone signs in now' }],
  declined: [{ comment: 'c2', why: 'The key already names it' }]
})

const question = (stepKey: string, fields: Partial<ReadQuestion> = {}): ReadQuestion => ({
  id: `question-${stepKey}`,
  workspaceId: 'workspace-1',
  runId: 'run-1',
  stepKey,
  waitId: `wait-${stepKey}`,
  prompt: 'Review the plan',
  freeText: true,
  acceptsDrafts: false,
  askerWriting: false,
  responderPolicy: { eligibleMemberIds: [], allowWorkspaceAdmins: true },
  status: 'open',
  heldTasks: [],
  heldCount: 0,
  createdAt: at,
  updatedAt: at,
  ...fields
})

/** Writes the diff's added lines into its host, which is all these tests read. */
class TextFileDiff {
  render({
    fileDiff,
    containerWrapper
  }: {
    readonly fileDiff: FileDiffMetadata
    readonly containerWrapper: HTMLElement
  }) {
    containerWrapper.textContent = fileDiff.additionLines.join('')
  }

  setOptions() {}

  setLineAnnotations() {}

  setSelectedLines() {}

  rerender() {}

  cleanUp() {}
}

const renderer = async (): Promise<DiffRenderer> => ({ processFile, parseDiffFromFile, FileDiff: TextFileDiff })

const posted: { readonly url: string; readonly body: { readonly value: string; readonly question: string } }[] = []

beforeEach(() => {
  posted.length = 0
  window.localStorage.clear()
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    posted.push({
      url: input instanceof Request ? input.url : String(input),
      body: await new Response(init?.body).json()
    })

    return Response.json({ status: 'answered' })
  })
})

afterEach(() => vi.unstubAllGlobals())

const mountReview = async (
  props: {
    readonly artifacts: readonly RunArtifact[]
    readonly questions: readonly ReadQuestion[]
    readonly status?: string
  },
  route = '/runs/run-1'
) => {
  const wrapper = await mountSuspended(PlanReview, {
    props: { runId: 'run-1', status: 'blocked', ...props },
    route,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [diffRendererKey as symbol]: renderer } }
  })

  await flushPromises()

  return wrapper
}

/** Selects the `nth` `text` in the rendered plan, across its formatting, as a reader's drag would, and lets go. */
const select = async (wrapper: Awaited<ReturnType<typeof mountReview>>, text: string, nth = 0) => {
  const article = wrapper.get('article.kitman-plan-document').element
  const page = article.textContent ?? ''
  let start = page.indexOf(text)

  for (let skip = nth; skip > 0 && start >= 0; skip--) start = page.indexOf(text, start + text.length)

  const range = start < 0 ? undefined : rangeOf(article, start, start + text.length)

  if (range === undefined) throw new Error(`${text} is not in the plan`)

  window.getSelection()?.removeAllRanges()
  window.getSelection()?.addRange(range)
  await wrapper.get('article.kitman-plan-document').trigger('mouseup')
}

/** The comment drafted on the `nth` `text` selected in a plan of `markdown`, as the review would send it. */
const commentOn = async (markdown: string, text: string, nth = 0) => {
  const wrapper = await mountReview({ artifacts: [document_(1, markdown)], questions: [question('review:1')] })

  await select(wrapper, text, nth)
  await wrapper.get('form[aria-label="New comment"] textarea').setValue('Change it.')
  await wrapper.get('form[aria-label="New comment"]').trigger('submit')
  await flushPromises()
  await wrapper
    .findAll('button')
    .find(button => button.text().startsWith('Request changes'))
    ?.trigger('click')
  await flushPromises()

  const LegacyReviewAnswer = Schema.Struct({
    planReview: Schema.Struct({
      revision: Schema.Int,
      comments: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          body: Schema.String,
          quote: Schema.optionalKey(Schema.String),
          line: Schema.optionalKey(Schema.Int),
          start: Schema.optionalKey(Schema.Int),
          end: Schema.optionalKey(Schema.Int),
          from: Schema.optionalKey(Schema.Int),
          to: Schema.optionalKey(Schema.Int)
        })
      )
    })
  })

  const parsed = Schema.decodeOption(Schema.fromJsonString(LegacyReviewAnswer))(posted.at(-1)?.body.value ?? '')
  const sent = parsed._tag === 'Some' ? parsed.value.planReview : { revision: 1, comments: [] }
  const [comment] = readPlanReview(sent, markdown).comments

  return { quote: comment?.quote, line: comment?.line, placed: comment?.from !== undefined }
}

describe('PlanReview', () => {
  test('renders the plan as formatted Markdown, not its raw text', async () => {
    const wrapper = await mountReview({ artifacts: [document_(1, first)], questions: [question('review:1')] })
    const article = wrapper.get('article.kitman-plan-document')

    expect(article.get('h1').text()).toBe('Single sign-on')
    expect(article.get('h3').text()).toBe('api: Build api')
    expect(article.get('strong').text()).toBe('sign in')
    expect(article.find('input[type="checkbox"]').exists()).toBe(true)
    expect(article.text()).not.toContain('**')
  })

  test('a comment on a selected word goes to the planner with its quote, position and revision on Request changes', async () => {
    const wrapper = await mountReview({ artifacts: [document_(1, first)], questions: [question('review:1')] })

    await select(wrapper, 'Admins')

    const composer = wrapper.get('form[aria-label="New comment"]')

    expect(composer.get('blockquote').text()).toBe('Admins')

    await composer.get('textarea').setValue('Members sign in too.')
    await composer.trigger('submit')
    await flushPromises()

    expect(wrapper.find('form[aria-label="New comment"]').exists()).toBe(false)

    const send = wrapper.findAll('button').find(button => button.text().startsWith('Request changes'))

    expect(send?.text()).toBe('Request changes (1)')

    await send?.trigger('click')
    await flushPromises()

    expect(posted).toHaveLength(1)
    expect(posted[0]?.url).toMatch(/\/v1\/runs\/run-1\/answer$/u)
    expect(posted[0]?.body.question).toBe('question-review:1')

    const position = planQuotePlace(first, 'Admins', 3)

    expect(JSON.parse(posted[0]?.body.value ?? '')).toEqual({
      planReview: {
        revision: 1,
        comments: [{ id: expect.any(String), body: 'Members sign in too.', from: position?.from, to: position?.to }]
      }
    })
    expect(wrapper.emitted('answered')).toHaveLength(1)
  })

  test('a word that repeats on one line is placed on the line the selection is on', async () => {
    const repeated = '# SSO\n\nAdmins and Admins sign in.\n\nAdmins sign out.'
    const wrapper = await mountReview({ artifacts: [document_(1, repeated)], questions: [question('review:1')] })

    await select(wrapper, 'Admins', 2)
    await wrapper.get('form[aria-label="New comment"] textarea').setValue('Members too.')
    await wrapper.get('form[aria-label="New comment"]').trigger('submit')
    await flushPromises()

    expect(wrapper.get('[aria-labelledby="plan-review-heading"]').text()).toContain('Line 5')
  })

  test.each([
    ['an identifier in a code span', '# Plan\n\nStore it as a `plan_document` artifact.', 'plan_document', 0, 3, true],
    [
      'a sentence with a code span',
      '# Plan\n\nStore it as a `plan_document` artifact.',
      'Store it as a plan_document artifact.',
      0,
      3,
      false
    ],
    [
      'a sentence with nested emphasis',
      '# Plan\n\nAllow ***Admins*** to sign in.',
      'Allow Admins to sign in.',
      0,
      3,
      false
    ],
    ['a sentence with a padded code span', '# Plan\n\nUse ` code ` here.', 'Use code here.', 0, 3, false],
    ['nested same-marker emphasis', '# Plan\n\na *foo *bar* baz*', 'a foo bar baz', 0, 3, false],
    ['mixed strong and emphasis', '# Plan\n\nx **a *b***', 'x a b', 0, 3, false],
    ['bold beside triple stars', '# Plan\n\n**bold** and ***bold***', 'bold and bold', 0, 3, false],
    ['an escaped star inside emphasis', '# Plan\n\nSee *a\\*b* now.', 'a*b', 0, 3, false],
    [
      'a word in a fence another fence marker cannot close',
      '# Plan\n\n```text\n~~~Admins\n```\n\nAdmins can read.',
      'Admins',
      0,
      4,
      true
    ],
    ['the word after that fence', '# Plan\n\n```text\n~~~Admins\n```\n\nAdmins can read.', 'Admins', 1, 7, true],
    ['a word in a four-backtick fence', '# Plan\n\n````\n```\nAdmins\n````\n\nAdmins can read.', 'Admins', 0, 5, true],
    ['indented code after a thematic break', '# Plan\n\n---\n\n    ---', '---', 0, 5, true],
    ['a paragraph of equals signs', '===\n\nUse === here.', '===', 0, 1, true],
    ['the equals signs after it', '===\n\nUse === here.', '===', 1, 3, true],
    ['a second literal star pattern', 'foo*.*bar\n\nx\n\nfoo*.*bar', 'foo*.*bar', 1, 5, true],
    ['a word after a code span across lines', '# Plan\n\nUse `a\nb` then\nAdmins here.', 'Admins', 0, 5, true],
    ['a word after a hard break', '# Plan\n\nOne  \nAdmins two.', 'Admins', 0, 4, true],
    ['a table cell', '# Plan\n\n| a | b |\n| - | - |\n| c | d |\n| e | Admins |', 'Admins', 0, 6, true],
    ['a quoted line', '# Plan\n\n> quote\n> Admins more', 'Admins', 0, 4, true],
    ['a nested task item', '# Plan\n\n- [ ] one\n  - [ ] Admins two', 'Admins', 0, 4, true],
    ['a setext heading', 'Plan\n====\n\nAdmins', 'Plan', 0, 1, true],
    ['a word inside a code span across lines', '# Plan\n\nUse `a\nAdmins` here.', 'Admins', 0, 4, true],
    ['a word on a code span’s second line', '# Plan\n\n`a\nb\nAdmins`', 'Admins', 0, 5, true],
    ['a word after a code span opening on a line end', '# Plan\n\nUse `\nAdmins` here.', 'Admins', 0, 4, true],
    ['an item after a bare bullet', '# Plan\n\n-\n  Admins', 'Admins', 0, 4, true],
    ['an item after a bare ordered marker', '# Plan\n\n1.\n   Admins', 'Admins', 0, 4, true],
    ['a nested item after an empty opener', '# Plan\n\n- one\n  -\n    Admins', 'Admins', 0, 5, true],
    ['a quote after a bare marker', '# Plan\n\n>\n> Admins', 'Admins', 0, 4, true],
    ['a task item after a bare marker', '# Plan\n\n- [ ]\n  Admins', 'Admins', 0, 4, true],
    ['a checked task item after a bare marker', '# Plan\n\n- [x]\n  Admins', 'Admins', 0, 4, true],
    [
      'a word after a task item marker that ends a setext heading',
      '# Plan\n\n- [ ]\n  Admins\n  ---',
      'Admins',
      0,
      4,
      true
    ],
    ['a bracket pair opening a paragraph outside a list', '# Plan\n\n[ ]\nAdmins', '[ ]', 0, 3, true],
    ['the word after a bracket pair outside a list', '# Plan\n\n[ ]\nAdmins', 'Admins', 0, 4, true],
    ['the word after a bracket pair opening a quote', '# Plan\n\n> [ ]\n> Admins', 'Admins', 0, 4, true],
    ['a code span in a link label', '# Plan\n\nSee [the `api` docs](https://x.test) now.', 'api', 0, 3, true],
    ['a code span on a link label\u2019s second line', '# Plan\n\n[x\n`Admins`](u)', 'Admins', 0, 4, true],
    ['the word after a link label with a code span', '# Plan\n\n[`a`\nb](u)\nAdmins', 'Admins', 0, 5, true],
    ['a word after a decimal newline entity', '# Plan\n\nOne &#10; Admins', 'Admins', 0, 3, true],
    ['a word after a named newline entity', '# Plan\n\nOne &NewLine; Admins', 'Admins', 0, 3, true],
    ['a word after a hex newline entity', '# Plan\n\na&#xA;b Admins', 'Admins', 0, 3, true]
  ])('%s goes to the planner on the line the selection is on', async (_, markdown, text, nth, line, placed) => {
    expect(await commentOn(markdown, text, nth)).toEqual({ quote: text, line, placed })
  })

  test.each([
    ['in a link label', 'See [the `api` docs](https://x.test) now.', 'api'],
    ['in a reference link label', 'See [the `api` docs][r] now.\n\n[r]: https://x.test', 'api'],
    ['of only spaces', 'Use `   ` here.', '   ']
  ])('renders a code span %s as its code', async (_, markdown, code) => {
    const wrapper = await mountReview({ artifacts: [document_(1, markdown)], questions: [question('review:1')] })

    expect(wrapper.get('article.kitman-plan-document code').element.textContent).toBe(code)
  })

  test('a comment on the whole plan keeps Approve plan from dropping it', async () => {
    const wrapper = await mountReview({ artifacts: [document_(1, first)], questions: [question('review:1')] })
    const approve = () => wrapper.findAll('button').find(button => button.text() === 'Approve plan')

    expect(approve()?.attributes('disabled')).toBeUndefined()

    await wrapper.get('textarea[aria-label="Comment on the whole plan"]').setValue('Split the api ticket.')

    expect(approve()?.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('Send or remove your comments before you approve.')
  })

  test('Approve plan answers the review Question in the format its Loop reads, and waits until then', async () => {
    const approving = async (asked: ReadQuestion) => {
      posted.length = 0
      const wrapper = await mountReview({ artifacts: [document_(1, first)], questions: [asked] })

      expect(wrapper.text()).toContain('Until then the Run waits.')

      await wrapper
        .findAll('button')
        .find(button => button.text() === 'Approve plan')
        ?.trigger('click')
      await flushPromises()

      return posted.map(entry => entry.body.value)
    }

    expect(
      await approving(
        question('planReviewed[1]/review', {
          freeText: false,
          answerSchema: planReviewNotes(1),
          decision: {
            options: [
              { id: 'approve', label: 'Approve', action: 'Approve plan', consequence: 'Approves this revision.' },
              { id: 'request_changes', label: 'Request changes', consequence: 'Requests changes.' }
            ],
            recommendation: { option: 'approve', why: 'Looks good.' }
          }
        })
      )
    ).toEqual(['approve'])
    // A Loop before 5.0.0 declares no schema and approves on its old words.
    expect(await approving(question('review:1'))).toEqual(['Approve plan'])
  })

  test('says the planner is revising once changes were requested', async () => {
    const wrapper = await mountReview({
      status: 'running',
      artifacts: [document_(1, first)],
      questions: [
        question('review:1', {
          status: 'answered',
          answer: { value: planReviewAnswer(review), idempotencyKey: 'key', answeredAt: at }
        })
      ]
    })

    expect(wrapper.get('[role="status"]').text()).toContain('The planner is revising revision 1')
    expect(wrapper.find('button[aria-label]').exists()).toBe(false)
  })

  test('the next revision shows what changed since the last, and marks each comment addressed or open', async () => {
    const wrapper = await mountReview({
      artifacts: [document_(1, first), revised],
      questions: [
        question('review:1', {
          status: 'answered',
          answer: { value: planReviewAnswer(review), idempotencyKey: 'key', answeredAt: at }
        }),
        question('review:2')
      ]
    })

    const answered = wrapper.get('[aria-labelledby="plan-answered-heading"]')

    expect(answered.text()).toContain('Review of revision 1')

    const items = answered.findAll('li').map(item => item.text())

    expect(items[0]).toContain('Members too.')
    expect(items[0]).toContain('Addressed')
    expect(items[0]).toContain('Everyone signs in now')
    expect(items[1]).toContain('Name it.')
    expect(items[1]).toContain('Open')
    expect(items[1]).toContain('The key already names it')

    await wrapper
      .findAll('button')
      .find(button => button.text() === 'Changes since revision 1')
      ?.trigger('click')
    await vi.waitFor(() =>
      expect(wrapper.get('article[aria-label="Changes from revision 1 to 2"]').text()).toContain('Everyone')
    )
  })
})

describe('the revision and view shown', () => {
  const twoRevisions = { artifacts: [document_(1, first), revised], questions: [question('review:2')] }

  test('are in the URL, so a refresh or a link shows the same revision and view', async () => {
    const wrapper = await mountReview(twoRevisions)

    await wrapper
      .get('[aria-label="Plan revisions"]')
      .findAll('button')
      .find(tab => tab.text() === 'Revision 1')
      ?.trigger('mousedown')
    await vi.waitFor(() => expect(useRouter().currentRoute.value.query.revision).toBe('1'))

    const latest = await mountReview(twoRevisions)

    await latest
      .findAll('button')
      .find(button => button.text() === 'Changes since revision 1')
      ?.trigger('click')
    await vi.waitFor(() => expect(useRouter().currentRoute.value.query.plan).toBe('changes'))
  })

  test('come back from the URL', async () => {
    const older = await mountReview(twoRevisions, '/runs/run-1?revision=1')

    expect(older.get('article.kitman-plan-document').attributes('aria-label')).toBe('Revision 1 of the plan')

    const changes = await mountReview(twoRevisions, '/runs/run-1?plan=changes')

    expect(changes.find('article[aria-label="Changes from revision 1 to 2"]').exists()).toBe(true)
  })
})
