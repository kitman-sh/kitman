import { AtomRegistry, registryKey } from '@effect/atom-vue'
import type { InboxItem } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { useRouter } from '#imports'
import { flushPromises } from '@vue/test-utils'
import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import InboxDetail from './InboxDetail.vue'
import InboxItems from './InboxItems.vue'

mockNuxtImport('useKitmanLive', () => () => ({
  connect: async () => undefined,
  isTransportReady: ref(false),
  subscribe: async () => ({ close: async () => undefined })
}))

/*
 * happy-dom applies no stylesheets, so this cascades the app's own onto the mounted rows to check the declarations the
 * compact row relies on. It lays nothing out: the row's geometry is checked in a browser.
 */
const cssDirectory = `${import.meta.dirname}/../../assets/css`

const stylesheet = ['main.css', ...readdirSync(`${cssDirectory}/routes`).map(name => `routes/${name}`)]
  .map(name => readFileSync(`${cssDirectory}/${name}`, 'utf8'))
  .join('\n')
  .replace(/\/\*[\s\S]*?\*\//g, '')

const screenWidth = 1440

type Rule = { readonly selector: string; readonly declarations: string; readonly order: number }

const toPx = (value: string) => Number.parseFloat(value) * (value.trim().endsWith('rem') ? 16 : 1)

let forcedColors = false

const mediaMatches = (query: string) =>
  query.split(',').some(alternative => {
    const features = [...alternative.matchAll(/\(([^)]*)\)/g)]

    return (
      features.length > 0 &&
      features.every(([, feature = '']) => {
        const [name = '', value = ''] = feature.split(':').map(part => part.trim())

        if (name === 'min-width') return screenWidth >= toPx(value)

        if (name === 'max-width') return screenWidth <= toPx(value)

        if (name === 'forced-colors') return (value === 'active') === forcedColors

        return false
      })
    )
  })

const parseRules = (source: string, rules: Rule[] = []) => {
  let index = 0

  while (index < source.length) {
    const open = source.indexOf('{', index)

    if (open < 0) break

    const prelude = source
      .slice(index, open)
      .replace(/^[\s\S]*;/, '')
      .trim()

    let depth = 1
    let close = open + 1

    for (; close < source.length && depth > 0; close += 1) {
      if (source[close] === '{') depth += 1

      if (source[close] === '}') depth -= 1
    }

    const body = source.slice(open + 1, close - 1)

    if (prelude.startsWith('@media')) {
      if (mediaMatches(prelude.slice('@media'.length))) parseRules(body, rules)
    } else if (prelude.startsWith('@layer') || prelude.startsWith('@supports')) parseRules(body, rules)
    else if (!prelude.startsWith('@')) rules.push({ selector: prelude, declarations: body, order: rules.length })

    index = close
  }

  return rules
}

let rules = parseRules(stylesheet)

const specificity = (selector: string) => {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0
  const classes = selector.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g)?.length ?? 0

  const elements =
    selector.replace(/\.[\w-]+|#[\w-]+|\[[^\]]*\]|:+[\w-]+(\([^)]*\))?/g, ' ').match(/[a-z][\w-]*/gi)?.length ?? 0

  return ids * 10_000 + classes * 100 + elements
}

const matches = (element: Element, selector: string) => {
  try {
    return element.matches(selector)
  } catch {
    return false
  }
}

/** The utility classes the rows' components render that bear on these lines. */
const utilities = new Map([
  ['sr-only', { position: 'absolute' }],
  ['whitespace-nowrap', { 'white-space': 'nowrap' }],
  ['truncate', { 'white-space': 'nowrap' }],
  ['line-clamp-1', { display: '-webkit-box' }],
  ['hidden', { display: 'none' }]
])

const inherited = new Set(['color', 'font-size', 'white-space', 'font-weight'])

let cascaded = new WeakMap<Element, Map<string, { weight: [number, number, number]; value: string }>>()

const declared = (element: Element) => {
  const cached = cascaded.get(element)

  if (cached !== undefined) return cached

  const winners = new Map<string, { weight: [number, number, number]; value: string }>()

  for (const name of element.classList)
    for (const [property, value] of Object.entries(utilities.get(name) ?? {}))
      winners.set(property, { weight: [0, -1, -1], value })

  for (const rule of rules)
    for (const selector of rule.selector.split(',').map(part => part.trim())) {
      if (!matches(element, selector)) continue

      for (const declaration of rule.declarations.split(';')) {
        const colon = declaration.indexOf(':')

        if (colon < 0) continue

        const property = declaration.slice(0, colon).trim()
        const raw = declaration.slice(colon + 1).trim()
        const weight: [number, number, number] = [raw.endsWith('!important') ? 1 : 0, specificity(selector), rule.order]
        const value = raw.replace(/\s*!important$/, '')

        const longhands: Array<[string, string]> =
          property === 'flex'
            ? (([grow = '0', shrink = '1', basis = 'auto']) => [
                ['flex-grow', grow],
                ['flex-shrink', shrink],
                ['flex-basis', basis]
              ])(value.split(/\s+/))
            : [[property, value]]

        for (const [longhand, longhandValue] of longhands) {
          const current = winners.get(longhand)

          const wins =
            current === undefined ||
            weight[0] > current.weight[0] ||
            (weight[0] === current.weight[0] &&
              (weight[1] > current.weight[1] || (weight[1] === current.weight[1] && weight[2] >= current.weight[2])))

          if (wins) winners.set(longhand, { weight, value: longhandValue })
        }
      }
    }

  const inline = element instanceof HTMLElement ? element.style : undefined

  if (inline?.display) winners.set('display', { weight: [2, 0, 0], value: inline.display })

  cascaded.set(element, winners)

  return winners
}

const styleOf = (element: Element, property: string): string | undefined => {
  const own = declared(element).get(property)?.value

  if (own !== undefined) return own

  return inherited.has(property) && element.parentElement ? styleOf(element.parentElement, property) : undefined
}

const blockTags = new Set(['DIV', 'SECTION', 'OL', 'UL', 'LI', 'P', 'H1', 'H2', 'H3', 'MAIN', 'HEADER', 'NAV'])

const displayOf = (element: Element) =>
  styleOf(element, 'display') ?? (blockTags.has(element.tagName) ? 'block' : 'inline')

const takesSpace = (element: Element): boolean =>
  displayOf(element) !== 'none' &&
  styleOf(element, 'position') !== 'absolute' &&
  (element.parentElement === null || takesSpace(element.parentElement))

const ownText = (element: Element) =>
  [...element.childNodes]
    .flatMap(node => (node.nodeType === 3 ? [node.textContent ?? ''] : []))
    .join('')
    .trim()

const truncates = (element: Element) => ({
  minWidth: styleOf(element, 'min-width'),
  overflow: styleOf(element, 'overflow'),
  textOverflow: styleOf(element, 'text-overflow'),
  whiteSpace: styleOf(element, 'white-space')
})

const truncated = { minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const item = (
  subject: { readonly kind: string; readonly id: string },
  fields: {
    readonly headline: string
    readonly body: string
    readonly unread: number
    readonly kind?: string
    readonly key?: string
    readonly title?: string
    readonly actorName?: string
    readonly action?: InboxItem['action']
  }
) => ({
  subject,
  ...(fields.action === undefined ? undefined : { action: fields.action }),
  unread: fields.unread,
  latestAt: minutesAgo(90),
  notifications: [
    {
      id: `n-${subject.id}`,
      workspaceId: 'ws-1',
      recipientUserId: 'user-1',
      kind: fields.kind ?? 'review_ready',
      subject,
      actorId: 'run-1',
      actorName: fields.actorName ?? 'Build',
      payload: {
        ...(fields.key === undefined ? undefined : { taskKey: fields.key }),
        ...(fields.title === undefined ? undefined : { taskTitle: fields.title })
      },
      title: fields.headline,
      body: fields.body,
      link: '/inbox',
      createdAt: minutesAgo(90),
      ...(fields.unread === 0 ? { readAt: minutesAgo(60) } : undefined)
    }
  ]
})

const task = (
  id: string,
  fields: {
    key: string
    title: string
    unread: number
    kind?: string
    headline?: string
    body?: string
    action?: InboxItem['action']
  }
) =>
  item(
    { kind: 'task', id },
    {
      kind: fields.kind ?? 'review_ready',
      headline: fields.headline ?? `${fields.key} is ready for review`,
      key: fields.key,
      title: fields.title,
      body: fields.body ?? 'A change is ready for your review.',
      unread: fields.unread,
      ...(fields.action === undefined ? undefined : { action: fields.action })
    }
  )

const question = (runId: string, fields: { readonly freeText: boolean }) => ({
  id: `q-${runId}`,
  workspaceId: 'ws-1',
  runId,
  stepKey: 'plan:1',
  waitId: `wait-${runId}`,
  prompt: 'Which store should the Inbox read its snoozes from?',
  options: ['Postgres', 'The Run state', 'Both, Postgres first'],
  freeText: fields.freeText,
  recommended: 'Postgres',
  status: 'open',
  createdAt: minutesAgo(90),
  updatedAt: minutesAgo(90)
})

const overview = (runId: string, questions: readonly ReturnType<typeof question>[]) => ({
  run: {
    id: runId,
    workspaceId: 'ws-1',
    teamId: 'team-1',
    loopId: 'plan',
    resourceVersion: 1,
    status: 'waiting',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: minutesAgo(95), metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: minutesAgo(95),
    createdAt: minutesAgo(95),
    updatedAt: minutesAgo(90)
  },
  header: { loopTitle: 'Plan', startedBy: { kind: 'person', name: 'Ada' } },
  display: { state: 'waiting', retried: false },
  graph: { columns: [], needs: [] },
  steps: [],
  questions,
  children: [],
  activities: [],
  artifacts: [],
  findings: [],
  events: [],
  evidence: [],
  steers: [],
  waiting: [],
  closures: []
})

const askingHeadline = 'Plan is waiting on your answer'

const asking = item(
  { kind: 'run', id: 'run-asking' },
  {
    kind: 'question_waiting',
    headline: askingHeadline,
    body: 'The Question "Which store should the Inbox read its snoozes from?" is open.',
    actorName: 'Plan for the Inbox snooze store, started by Ada Lovelace',
    unread: 1,
    action: 'answer'
  }
)

/** The open item as it is once opening it has read it, beside an unread and a read item, and rows headed by a title. */
const items = [
  task('t-open', {
    key: 'KIT-304',
    title: 'Keep the Inbox list readable when the detail pane is open',
    unread: 0,
    action: 'review'
  }),
  task('t-unread', { key: 'KIT-305', title: 'Show the Runner that took a Step', unread: 1, action: 'review' }),
  task('t-read', {
    key: 'KIT-306',
    title: 'Name the check a Step failed',
    unread: 0,
    kind: 'commented',
    headline: 'KIT-306 Name the check a Step failed',
    body: 'New comment.'
  }),
  item(
    { kind: 'proposal', id: 'p-long' },
    {
      kind: 'proposal_waiting',
      headline: 'Record every Runner that took a Step of a Run in its timeline, with the time it took it',
      body: 'A Proposal is waiting on your decision.',
      unread: 1,
      action: 'decide'
    }
  ),
  asking
]

/** One Task whose Run asks a Question with options only, beside another of its Runs that asks for a review. */
const groupedAsking = [
  item(
    { kind: 'run', id: 'run-grouped' },
    {
      kind: 'question_waiting',
      headline: 'Plan is waiting on your answer',
      body: 'KIT-310 Group the Inbox: the Question is open.',
      key: 'KIT-310',
      title: 'Group the Inbox',
      unread: 1,
      action: 'answer'
    }
  ),
  item(
    { kind: 'run', id: 'run-grouped-review' },
    {
      kind: 'review_ready',
      headline: 'KIT-310 is ready for review',
      body: 'A change is ready for your review.',
      key: 'KIT-310',
      title: 'Group the Inbox',
      unread: 1,
      action: 'review'
    }
  )
]

/** A Task whose Runner went offline, leading a Run of it that asks a Question. */
const offlineAsking = [
  item(
    { kind: 'run', id: 'run-offline' },
    {
      kind: 'runner_offline',
      headline: 'KIT-311 waits on an offline Runner',
      body: 'The Runner went offline.',
      key: 'KIT-311',
      title: 'Show who answered',
      unread: 1,
      action: 'runner_offline'
    }
  ),
  item(
    { kind: 'run', id: 'run-offline-asking' },
    {
      kind: 'question_waiting',
      headline: 'Plan is waiting on your answer',
      body: 'KIT-311 Show who answered: the Question is open.',
      key: 'KIT-311',
      title: 'Show who answered',
      unread: 1,
      action: 'answer'
    }
  )
]

const otherAskingHeadline = 'Build is waiting on your answer'

/** A second Run asking a Question, so one row's answer can be pending while another row's are shown. */
const otherAsking = item(
  { kind: 'run', id: 'run-other-asking' },
  {
    kind: 'question_waiting',
    headline: otherAskingHeadline,
    body: 'The Question "Which store should the Inbox read its snoozes from?" is open.',
    unread: 1,
    action: 'answer'
  }
)

const overviews = new Map([
  ['run-asking', overview('run-asking', [question('run-asking', { freeText: true })])],
  ['run-other-asking', overview('run-other-asking', [question('run-other-asking', { freeText: true })])],
  ['run-grouped', overview('run-grouped', [question('run-grouped', { freeText: false })])]
])

let mounted: { unmount: () => void } | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  vi.restoreAllMocks()
})

type Listing = readonly ReturnType<typeof item>[]

const mountInbox = async (options: {
  readonly route: string
  readonly filter?: 'inbox' | 'unread'
  readonly listed?: Listing
  readonly listedOnceRead?: Listing
  /** Answers stay unanswered until `answerHeld` is called. */
  readonly holdAnswers?: boolean
}) => {
  const media = Object.assign(new EventTarget(), { matches: true })

  // SAFETY: useWideLayout reads only `matches` and listens for `change`, which this stand-in has.
  vi.spyOn(window, 'matchMedia').mockReturnValue(media as never)

  const read: unknown[] = []
  const waiting: (() => void)[] = []
  const snoozed: unknown[] = []

  const fetchFake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const path = new URL(request.url).pathname

    if (path.endsWith('/inbox/read')) {
      read.push(await request.json())

      return new Response(encodeJsonStringSync({ items: 0, unread: 0 }))
    }

    if (path.endsWith('/inbox/snooze')) {
      snoozed.push(await request.json())

      return new Response(encodeJsonStringSync({ items: 0, unread: 0 }))
    }

    if (path.endsWith('/inbox')) {
      const listed = read.length > 0 && options.listedOnceRead !== undefined ? options.listedOnceRead : options.listed

      return new Response(encodeJsonStringSync({ items: listed ?? items }))
    }

    if (options.holdAnswers === true && path.endsWith('/answer')) {
      await new Promise<void>(resolve => waiting.push(resolve))

      return new Response('{}', { status: 409 })
    }

    const run = /\/runs\/([^/]+)\/overview$/.exec(path)?.[1]
    const found = run === undefined ? undefined : overviews.get(run)

    if (found !== undefined) return new Response(encodeJsonStringSync(found))

    return new Response('{}', { status: 404 })
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  const wrapper = await mountSuspended(InboxItems, {
    props: { workspaceId: 'ws-1', userId: 'user-1', filter: options.filter ?? 'inbox' },
    route: options.route,
    attachTo: document.body,
    // SAFETY: an InjectionKey is the symbol Vue provides the value under.
    global: { provide: { [registryKey as symbol]: registry } }
  })

  mounted = wrapper
  await flushPromises()

  const rowOf = (headline: string) =>
    wrapper
      .findAll('[data-inbox-row]')
      .map(row => row.element)
      .find(row => row.querySelector('strong')?.textContent?.trim() === headline)

  const pane = () => wrapper.find('.kitman-inbox-pane')

  const answerHeld = () => waiting.splice(0).forEach(answer => answer())

  return { wrapper, read, snoozed, rowOf, pane, answerHeld }
}

const mountWithPaneOpen = async () => {
  const mount = await mountInbox({ route: '/inbox?item=task:t-open' })

  if (!mount.pane().exists()) throw new Error('the item did not open')

  return { ...mount, rows: mount.wrapper.findAll('[data-inbox-row]').map(row => row.element) }
}

const labelledButtons = (row: Element) =>
  [...row.querySelectorAll<HTMLElement>('.kitman-inbox-controls button')].filter(
    button => button.textContent?.trim() !== ''
  )

/** Lets a navigation the list started, and the watchers it sets off, finish. */
const settle = async () => {
  for (let round = 0; round < 5; round += 1) {
    await flushPromises()
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

describe('the Inbox list beside an open item', () => {
  test('each row lays out its key, title, what happened, time and one action on two lines', async () => {
    const { rows } = await mountWithPaneOpen()

    expect(rows).toHaveLength(items.length)

    for (const row of rows) {
      const key = row.querySelector('.kitman-inbox-row-heading > strong')
      const name = key?.textContent?.trim() ?? ''

      if (key === null) throw new Error('a row has no headline')

      expect(takesSpace(key), `row ${name} shows its key`).toBe(true)
      expect(styleOf(row, 'display'), `row ${name} is a grid`).toBe('grid')
      expect(styleOf(row, 'grid-template-columns'), `row ${name}'s second line`).toBe('minmax(0, 1fr) auto')
      expect(
        styleOf(row.querySelector('.kitman-inbox-row-main') ?? row, 'grid-column'),
        `row ${name}'s first line`
      ).toBe('1 / -1')

      const meta = row.querySelector(':scope > .kitman-inbox-meta')

      if (meta === null) throw new Error(`row ${name} has no time`)

      const bareText = [...meta.childNodes].filter(node => node.nodeType === 3 && node.textContent?.trim() !== '')

      expect(bareText, `row ${name} sizes every part of its second line`).toEqual([])
      expect(styleOf(meta, 'display'), `row ${name}'s second line`).toBe('flex')
      expect(styleOf(meta, 'min-width')).toBe('0')

      for (const shrinking of meta.querySelectorAll('.kitman-inbox-actor, .kitman-inbox-event'))
        expect(truncates(shrinking), `row ${name} clips "${shrinking.textContent}"`).toEqual(truncated)

      const time = meta.querySelector('time')

      if (time === null) throw new Error(`row ${name} has no time`)

      expect(takesSpace(time), `row ${name} shows its time`).toBe(true)
      expect(styleOf(time, 'flex-shrink'), `row ${name} keeps its time whole`).toBe('0')

      const controls = row.querySelector('.kitman-inbox-controls')

      if (controls === null) throw new Error(`row ${name} has no controls`)

      expect(styleOf(controls, 'flex-wrap'), `row ${name}'s controls`).toBe('nowrap')
      expect(labelledButtons(row).length, `row ${name} offers at most one action`).toBeLessThanOrEqual(1)

      for (const button of labelledButtons(row)) expect(styleOf(button, 'max-width')).toBe('8rem')
    }

    const titled = rows.filter(row => row.classList.contains('has-title'))

    expect(titled.map(row => row.querySelector('strong')?.textContent?.trim())).toEqual([
      'KIT-304',
      'KIT-305',
      'KIT-306'
    ])

    for (const row of titled) {
      const key = row.querySelector('.kitman-inbox-row-heading > strong')
      const title = row.querySelector('.kitman-inbox-row-title')
      const event = row.querySelector(':scope > .kitman-inbox-meta > .kitman-inbox-event')
      const name = key?.textContent?.trim() ?? ''

      if (key === null || title === null || event === null)
        throw new Error(`row ${name} lacks its title or what happened`)

      expect(takesSpace(title), `row ${name} shows its Task's title`).toBe(true)
      expect(truncates(title), `row ${name} clips its title to one line`).toEqual(truncated)
      expect(styleOf(key, 'flex-shrink'), `row ${name} keeps its key whole beside a long title`).toBe('0')
      expect(takesSpace(event), `row ${name} tells what happened beside its time`).toBe(true)
      expect(row.querySelector('.kitman-inbox-actor'), `row ${name} leaves who to the pane`).toBeNull()
    }

    const comment = rows[2]

    expect(comment?.querySelector('.kitman-inbox-event')?.textContent, 'a comment says so beside its time').toBe(
      'New comment. · '
    )
  })

  test("a date picked from the pane's Snooze snoozes the item it was picked for, though another opened meanwhile", async () => {
    const { wrapper, snoozed, pane } = await mountWithPaneOpen()

    wrapper.findComponent(InboxDetail).vm.$emit('pickSnooze')
    await useRouter().push({ query: { item: 'task:t-unread' } })
    await settle()

    expect(pane().attributes('aria-label')).toBe('Open item: KIT-305')

    const field = document.querySelector<HTMLInputElement>('input[name="snooze-until"]')

    if (!field) throw new Error('the snooze date did not open')

    field.value = '2099-03-04T14:15'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    document.querySelector('#snooze-date-form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

    await vi.waitFor(() =>
      expect(snoozed).toEqual([
        { subjects: [{ kind: 'task', id: 't-open' }], until: new Date(2099, 2, 4, 14, 15).toISOString() }
      ])
    )
  })

  test("an agent's idea draft shows as an item for its Run's Delivery Owner", async () => {
    const headline = 'An agent drafted an idea for Kitman'

    const { rowOf } = await mountInbox({
      route: '/inbox',
      listed: [
        item(
          { kind: 'run', id: 'run-drafting' },
          {
            kind: 'idea_drafted',
            headline,
            body: 'The Run drafted it; read, edit and send it as your own, or discard it.',
            unread: 1
          }
        )
      ]
    })

    const row = rowOf(headline)

    if (row === undefined) throw new Error('the draft row did not render')

    expect(row.textContent).toContain('read, edit and send it as your own')
  })

  test('a Question row offers one Answer that opens its Question in the pane', async () => {
    const { wrapper, rowOf, pane } = await mountWithPaneOpen()

    const row = rowOf(askingHeadline)

    if (row === undefined) throw new Error('the Question row did not render')

    const buttons = labelledButtons(row)

    expect(buttons.map(button => button.textContent?.trim())).toEqual(['Answer'])

    buttons[0]?.click()

    await vi.waitFor(() => expect(pane().attributes('aria-label')).toBe(`Open item: ${askingHeadline}`))
    expect(wrapper.find('[data-inbox-row].is-open strong').text()).toBe(askingHeadline)
  })

  test("a Task's row led by a Question with only options still offers Answer, and names its other actions", async () => {
    const { rowOf } = await mountInbox({ route: '/inbox?item=task:t-open', listed: [...items, ...groupedAsking] })

    const row = rowOf('KIT-310')

    if (row === undefined) throw new Error('the grouped row did not render')

    const buttons = labelledButtons(row)

    expect(buttons.map(button => button.textContent?.trim())).toEqual(['Answer +1'])
    expect(buttons[0]?.getAttribute('aria-label')).toBe(
      'Answer, Review: Which store should the Inbox read its snoozes from?'
    )
  })

  test("Answer on a Task's row led by another item opens the Question, in the Question's colour", async () => {
    const { rowOf, pane } = await mountInbox({
      route: '/inbox?item=task:t-open',
      listed: [...items, ...offlineAsking]
    })

    const row = rowOf('KIT-311')

    if (row === undefined) throw new Error('the grouped row did not render')

    const [answer, ...others] = labelledButtons(row)

    if (answer === undefined) throw new Error('the grouped row offers no Answer')

    expect([answer.textContent?.trim(), others]).toEqual(['Answer +1', []])
    expect(answer.className).not.toContain('warning')

    answer.click()

    await vi.waitFor(() => expect(useRouter().currentRoute.value.query.item).toBe('run:run-offline-asking'))
    expect(pane().attributes('aria-label')).toBe('Open item: KIT-311')
  })

  test('an item the list does not hold opens no pane, and the rows keep their answers', async () => {
    const { rowOf, pane } = await mountInbox({ route: '/inbox?item=run:gone' })

    expect(pane().exists()).toBe(false)

    const row = rowOf(askingHeadline)

    if (row === undefined) throw new Error('the Question row did not render')

    expect(labelledButtons(row).map(button => button.textContent?.trim())).toEqual([
      'Answer “Postgres”',
      'Answer “The Run state”',
      'Answer “Both, Postgres first”',
      'Answer'
    ])
    expect(styleOf(row, 'display')).not.toBe('grid')
  })

  test('while one inline answer is sent, it spins and every other answer, on its row or another, says why it waits', async () => {
    const { rowOf, answerHeld } = await mountInbox({
      route: '/inbox',
      listed: [asking, otherAsking],
      holdAnswers: true
    })

    const answers = (headline: string) => {
      const row = rowOf(headline)

      if (row === undefined) throw new Error(`the row "${headline}" did not render`)

      return labelledButtons(row).filter(button => button.textContent?.trim().startsWith('Answer “'))
    }

    const [recommended, other] = answers(askingHeadline)

    expect(recommended?.getAttribute('title')).toBe('Recommended')
    expect(other?.getAttribute('title')).toBeNull()

    recommended?.click()
    await flushPromises()

    expect(recommended?.querySelector('.animate-spin')).not.toBeNull()

    const waitingAnswers = [...answers(askingHeadline).slice(1), ...answers(otherAskingHeadline)]

    expect(waitingAnswers).toHaveLength(5)

    for (const button of waitingAnswers) {
      expect(button.hasAttribute('disabled')).toBe(true)
      expect(button.querySelector('.animate-spin')).toBeNull()
      expect(button.getAttribute('title')).toBe('Wait for your other answer to be sent')
      expect(button.className).toContain('disabled:bg-muted')
    }

    answerHeld()
    await flushPromises()
  })

  test('in Unread, the Question that Answer opens stays open once opening reads it', async () => {
    const { read, rowOf, pane } = await mountInbox({
      route: '/inbox?item=task:t-open',
      filter: 'unread',
      listed: items,
      listedOnceRead: items.filter(listed => listed !== asking)
    })

    const answer = labelledButtons(rowOf(askingHeadline) ?? document.body)[0]

    if (answer === undefined) throw new Error('the Question row offers no Answer')

    answer.click()

    await vi.waitFor(() => expect(read).toEqual([{ subjects: [asking.subject] }]))
    await vi.waitFor(() => expect(rowOf(askingHeadline), 'the Unread list no longer holds it').toBeUndefined())
    await settle()

    expect(pane().attributes('aria-label')).toBe(`Open item: ${askingHeadline}`)
  })

  test('the open row is highlighted and keeps its key in full colour once it is read', async () => {
    const { rows } = await mountWithPaneOpen()

    const [open, , read] = rows

    if (open === undefined || read === undefined) throw new Error('the rows did not render')

    const highlight = (row: Element) => [styleOf(row, 'background'), styleOf(row, 'box-shadow')]

    expect(highlight(open), 'the open row looks like the other read rows').not.toEqual(highlight(read))

    const key = [...open.querySelectorAll('*')].find(element => ownText(element) === 'KIT-304' && takesSpace(element))

    if (key === undefined) throw new Error('the open row shows no key')

    expect(styleOf(key, 'color'), 'the open row greys its key').not.toBe('var(--ui-text-muted)')
  })

  test('the open row stays marked in a forced-colors mode, which drops backgrounds and shadows', async () => {
    const { rows } = await mountWithPaneOpen()

    const [open, , read] = rows

    if (open === undefined || read === undefined) throw new Error('the rows did not render')

    forcedColors = true
    rules = parseRules(stylesheet)
    cascaded = new WeakMap()

    try {
      const marker = (row: Element) => [styleOf(row, 'outline'), styleOf(row, 'border-left')]

      expect(marker(open), 'the open row looks like the other read rows').not.toEqual(marker(read))
    } finally {
      forcedColors = false
      rules = parseRules(stylesheet)
      cascaded = new WeakMap()
    }
  })
})

describe('the Review queue beside an open item', () => {
  test('keeps its own row layout', () => {
    const split = document.createElement('div')

    split.className = 'kitman-inbox-split is-open is-wide'
    split.innerHTML =
      '<ol class="kitman-inbox-list"><li class="kitman-inbox-row"><span class="kitman-inbox-meta"></span></li></ol>'
    document.body.append(split)

    try {
      const row = split.querySelector('.kitman-inbox-row')

      if (row === null) throw new Error('the row did not render')

      expect(styleOf(row, 'display')).toBe('flex')
    } finally {
      split.remove()
    }
  })
})
