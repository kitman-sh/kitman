import { AtomRegistry, registryKey } from '@effect/atom-vue'
import { readFileSync } from 'node:fs'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import RunTable from '~/components/runs/RunTable.vue'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from '~/utils/kitman-atoms'
import type { RunListRow } from '~/utils/run-list'
import { runStatus } from '~/utils/run-status'
import { presetQuery } from '~/utils/task-query'
import SavedViewTasks from './SavedViewTasks.vue'
import TaskPage from './TaskPage.vue'
import TaskQueryBar from './TaskQueryBar.vue'
import TaskRow from './TaskRow.vue'
import TeamTaskView from './TeamTaskView.vue'

mockNuxtImport('useToast', () => () => ({ add: () => {} }))

mockNuxtImport('useSelectedWorkspaceId', () => () => ref('ws-1'))

mockNuxtImport('useWorkspaceDirectoryQuery', () => () => ({ data: ref([{ id: 'ws-1', name: 'Acme' }]) }))

mockNuxtImport('useAuthSessionQuery', () => () => ({
  data: ref({ id: 'user-1', name: 'Ada', email: 'ada@example.test', workspaceRole: 'admin' }),
  isPending: ref(false),
  isError: ref(false)
}))

/** Marks what a tooltip wraps, with the tooltip's text. */
const TooltipStub = defineComponent({
  props: { text: String },
  setup:
    (props, { slots }) =>
    () =>
      h('div', { 'data-tooltip': props.text ?? '' }, slots.default?.())
})

const team = { id: 'team-1', key: 'PLA', name: 'Platform' } as const

const task = {
  id: 'task-1',
  key: 'PLA-1',
  workspaceId: 'ws-1',
  team,
  number: 1,
  title: 'Fit team Tasks and Runs to mobile width',
  acceptanceCriteria: [],
  state: { id: 's2', name: 'Backlog', category: 'backlog', position: 1, color: '#94a3b8', agentPickup: false },
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  type: { id: 'type-bug', name: 'Bug', color: '#e5484d', outcome: 'bug', defaultLoop: 'build' },
  sortKey: '0000000001',
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z',
  revision: 1
}

const registryFor = (fetchFake: (input: RequestInfo | URL) => Promise<Response>) =>
  AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

const listing = (tasks: readonly unknown[]) => async (input: RequestInfo | URL) =>
  Response.json(
    new URL(input instanceof Request ? input.url : input).pathname.endsWith('/tasks') ? { items: tasks } : { items: [] }
  )

const mountTeamTasks = async (tasks: readonly unknown[] = []) => {
  const wrapper = await mountSuspended(TeamTaskView, {
    // SAFETY: the view reads only the Team's id, key and name.
    props: { workspaceId: 'ws-1', team: team as never },
    route: '/',
    global: {
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      provide: { [registryKey as symbol]: registryFor(listing(tasks)) },
      stubs: { UTooltip: TooltipStub }
    }
  })

  await flushPromises()

  return wrapper
}

const mountTaskPage = async () => {
  const fetchFake = async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input)

    return Response.json(url.pathname.endsWith('/tasks/PLA-1') ? task : { items: [], files: [] })
  }

  const wrapper = await mountSuspended(TaskPage, {
    props: { workspaceId: 'ws-1', routeKey: 'PLA-1' },
    global: {
      // SAFETY: an InjectionKey is the symbol Vue provides the value under.
      provide: { [registryKey as symbol]: registryFor(fetchFake) },
      stubs: { UTooltip: TooltipStub }
    }
  })

  await flushPromises()
  await new Promise(resolve => setTimeout(resolve, 50))
  await flushPromises()

  return wrapper
}

/** Text a sighted person sees, leaving out what is only for a screen reader at some width. */
const visibleText = (element: Element): string =>
  [...element.childNodes]
    .map(node => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''

      if (!(node instanceof Element)) return ''

      return [...node.classList].some(name => name.endsWith('sr-only')) ? '' : visibleText(node)
    })
    .join('')
    .trim()

const iconOnlyButtons = (scope: Element) =>
  [...scope.querySelectorAll('button, a')].filter(
    control => control.querySelector('.iconify, svg') !== null && visibleText(control) === ''
  )

const accessibleName = (control: Element) => (control.getAttribute('aria-label') ?? control.textContent ?? '').trim()

/** A tooltip of Nuxt UI, or the browser's own from a title. */
const tooltipText = (control: Element) =>
  control.closest('[data-tooltip]')?.getAttribute('data-tooltip') ?? control.getAttribute('title') ?? ''

/** Each control as a person meets it: its accessible name and its tooltip. */
const namesAndTooltips = (controls: Element[]) =>
  controls.map(control => ({ name: accessibleName(control), tooltip: tooltipText(control) }))

const phoneWidth = 390

/** Answers a width media query as a 390px wide window would. */
const phoneMedia = (query: string) => {
  const bounds = [...query.matchAll(/\((min|max)-width:\s*([\d.]+)(px|r?em)\)/g)]

  const matches = bounds.every(([, bound, size = '0', unit]) => {
    const pixels = Number(size) * (unit === 'px' ? 1 : 16)

    return bound === 'min' ? phoneWidth >= pixels : phoneWidth <= pixels
  })

  return Object.assign(new EventTarget(), {
    matches,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {}
  })
}

const mainCss = readFileSync(`${import.meta.dirname}/../../assets/css/main.css`, 'utf8')

const remPixels = 16

/** The rules of a stylesheet that apply in a 390px wide window, in source order. */
const phoneRules = (source: string) => {
  const rules: { selector: string; declarations: Map<string, string> }[] = []
  const open: { selector: string; applies: boolean }[] = []
  let text = ''

  for (const char of source.replaceAll(/\/\*[\s\S]*?\*\/|@import[^;]*;/g, '')) {
    if (char === '{') {
      const head = text.trim()

      const atRule = /^@(media|container)\b.*\((min|max)-width/.test(head)
        ? phoneMedia(head).matches
        : head.startsWith('@layer')

      open.push({ selector: head.startsWith('@') ? '' : head, applies: head.startsWith('@') ? atRule : true })
      text = ''
    } else if (char === '}') {
      const rule = open.pop()

      if (rule && rule.selector !== '' && rule.applies && open.every(parent => parent.applies))
        rules.push({
          selector: rule.selector,
          declarations: new Map(
            text
              .split(';')
              .map(declaration => declaration.split(':'))
              .filter(([property = '']) => property.trim() !== '')
              .map(([property = '', ...value]) => [property.trim(), value.join(':').trim()])
          )
        })

      text = ''
    } else text += char
  }

  return rules
}

/** Whether a selector matches, counting one the DOM cannot parse as not matching. */
const matchesSafely = (element: Element, selector: string) => {
  try {
    return element.matches(selector)
  } catch {
    return false
  }
}

/** The value a property ends with on an element, or on its ::after, by source order. */
const declared = (rules: ReturnType<typeof phoneRules>, element: Element, property: string, pseudo = '') =>
  rules
    .filter(rule =>
      rule.selector.split(/,(?![^(]*\))/).some(selector => {
        const [base = '', rest] = selector.trim().split('::')

        return (rest ?? '') === pseudo.replace('::', '') && base !== '' && matchesSafely(element, base)
      })
    )
    .flatMap(rule => (rule.declarations.has(property) ? [rule.declarations.get(property) ?? ''] : []))
    .at(-1)

/** Pixels of a length such as 2.75rem, 0 or calc(100% - 2.5rem), within a box `whole` pixels wide. */
const pixels = (length: string, whole: number): number => {
  const calc = /^calc\((.+) ([+-]) (.+)\)$/.exec(length)

  if (calc) return pixels(calc[1] ?? '', whole) + (calc[2] === '-' ? -1 : 1) * pixels(calc[3] ?? '', whole)

  const [, size = '0', unit = ''] = /^([\d.]+)(px|rem|%)?$/.exec(length) ?? []

  return Number(size) * (unit === 'rem' ? remPixels : unit === '%' ? whole / 100 : 1)
}

describe('team Tasks at a phone width', () => {
  beforeEach(() => {
    vi.stubGlobal('innerWidth', phoneWidth)
    vi.stubGlobal('matchMedia', phoneMedia)
  })

  afterEach(() => vi.unstubAllGlobals())

  test('collapses the list filters and arrangement behind one button', async () => {
    const wrapper = await mountTeamTasks()

    const toggles = wrapper
      .findAll('button[aria-expanded]')
      .filter(button => /filter/i.test(accessibleName(button.element)))

    const toggle = toggles.find(button => button.attributes('aria-expanded') === 'false')

    expect(toggle).toBeDefined()

    const region = wrapper.find(`#${toggle?.attributes('aria-controls') ?? 'no-region'}`)

    expect(region.classes()).toContain('max-sm:hidden')

    await toggle?.trigger('click')
    await flushPromises()

    expect(toggle?.attributes('aria-expanded')).toBe('true')
    expect(region.classes()).not.toContain('max-sm:hidden')
    expect(region.find('[aria-label="Group by"]').exists()).toBe(true)
    expect(region.find('[aria-label="Order by"]').exists()).toBe(true)
  })
})

describe('a team Task row with a checkbox at a phone width', () => {
  test('keeps the checkbox, priority, key and title on its first line, and its controls under the key', async () => {
    const wrapper = await mountSuspended(TaskRow, {
      // SAFETY: the row reads only the fields the fixture has.
      props: { workspaceId: 'ws-1', task: task as never, selected: false },
      global: {
        // SAFETY: an InjectionKey is the symbol Vue provides the value under.
        provide: { [registryKey as symbol]: registryFor(async () => Response.json({ items: [] })) }
      }
    })

    const row = wrapper.element
    const rules = phoneRules(mainCss)
    const style = (element: Element, property: string, pseudo = '') => declared(rules, element, property, pseudo)
    const orderOf = (element: Element) => Number(style(element, 'order') ?? 0)

    expect(style(row, 'flex-basis', '::after')).toBe('100%')

    const lineBreak = Number(style(row, 'order', '::after') ?? 0)
    const shown = [...row.children].filter(child => !child.classList.contains('max-sm:hidden'))

    // Items of equal order keep source order, and the ::after is last, so it breaks the line after every item of its order.
    const firstLine = shown
      .toSorted((left, right) => orderOf(left) - orderOf(right) || shown.indexOf(left) - shown.indexOf(right))
      .filter(element => orderOf(element) <= lineBreak)

    expect(firstLine.map(element => [...element.classList].find(name => name.startsWith('kitman-')))).toEqual([
      'kitman-task-select',
      'kitman-task-row-priority',
      'kitman-task-row-link'
    ])

    const contentWidth = phoneWidth - 2 * pixels('0.5rem', phoneWidth)
    const gap = pixels(style(row, 'gap') ?? '0', contentWidth)
    const [link, ...reversedLeading] = firstLine.toReversed()

    const leading = reversedLeading.map(element =>
      pixels(style(element, 'min-width') ?? style(element, 'width') ?? '0', contentWidth)
    )

    const beforeKey = leading.reduce((sum, width) => sum + width + gap, 0)

    expect(leading.every(width => width > 0)).toBe(true)

    const linkFlex = link ? style(link, 'flex') : undefined

    const linkBasis = pixels(
      linkFlex?.split(' ')[2] ?? (link ? style(link, 'flex-basis') : undefined) ?? '0',
      contentWidth
    )

    expect(beforeKey + linkBasis).toBeLessThanOrEqual(contentWidth)
    expect(contentWidth - beforeKey).toBeGreaterThan(contentWidth / 2)

    const labels = row.querySelector('.kitman-task-row-labels')
    const lead = style(row, '--kitman-task-row-lead') ?? ''
    const indent = labels ? style(labels, 'margin-left')?.replace('var(--kitman-task-row-lead)', lead) : undefined

    expect(pixels(indent ?? '0', contentWidth)).toBe(beforeKey)
  })
})

const savedView = {
  id: 'view-1',
  name: 'Mobile bugs',
  scope: { kind: 'workspace' },
  query: presetQuery('active'),
  createdBy: 'user-1',
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z'
}

const savedViewAnswer = (input: RequestInfo | URL) =>
  new URL(input instanceof Request ? input.url : input).pathname.endsWith('/saved-views/view-1')
    ? savedView
    : { items: [] }

describe('icon-only buttons', () => {
  test('have an accessible label and a tooltip in the team Tasks header', async () => {
    const wrapper = await mountTeamTasks()

    const controls = namesAndTooltips(iconOnlyButtons(wrapper.get('.kitman-page-head').element))

    expect(controls).not.toEqual([])
    expect(controls.filter(control => control.name === '' || control.tooltip === '')).toEqual([])
  })

  test('have an accessible label and a tooltip anywhere on the team Tasks page with a Task listed', async () => {
    const wrapper = await mountTeamTasks([task])

    expect(wrapper.findAll('[data-task-row]')).toHaveLength(1)

    const controls = namesAndTooltips(iconOnlyButtons(wrapper.element))

    expect(controls.map(control => control.name)).toContain('Actions for PLA-1: Start run or move…')
    expect(controls.filter(control => control.name === '' || control.tooltip === '')).toEqual([])
  })

  test('have an accessible label and a tooltip on a filter chip', async () => {
    const wrapper = await mountSuspended(TaskQueryBar, {
      props: {
        workspaceId: 'ws-1',
        teamId: 'team-1',
        query: {
          ...presetQuery('active'),
          filter: { match: 'all', conditions: [{ field: 'priority', op: 'in', value: ['high'] }] }
        }
      },
      global: {
        // SAFETY: an InjectionKey is the symbol Vue provides the value under.
        provide: { [registryKey as symbol]: registryFor(async () => Response.json({ items: [] })) },
        stubs: { UTooltip: TooltipStub }
      }
    })

    await flushPromises()

    const controls = namesAndTooltips(iconOnlyButtons(wrapper.get('[aria-label="Filters"]').element))

    expect(controls.map(control => control.name)).toContain('Remove Priority filter')
    expect(controls.filter(control => control.name === '' || control.tooltip === '')).toEqual([])
  })

  test('have an accessible label and a tooltip in a saved view header', async () => {
    const wrapper = await mountSuspended(SavedViewTasks, {
      props: { workspaceId: 'ws-1', viewId: 'view-1' },
      route: '/work/views/view-1',
      global: {
        // SAFETY: an InjectionKey is the symbol Vue provides the value under.
        provide: { [registryKey as symbol]: registryFor(async input => Response.json(savedViewAnswer(input))) },
        stubs: { UTooltip: TooltipStub }
      }
    })

    await flushPromises()

    const controls = namesAndTooltips(iconOnlyButtons(wrapper.get('.kitman-page-head').element))

    expect(controls.map(control => control.name)).toEqual(['Favourite Mobile bugs', 'Keyboard shortcuts'])
    expect(controls.filter(control => control.name === '' || control.tooltip === '')).toEqual([])
  })

  test('have an accessible label and a tooltip in the Task page toolbar, including those whose label hides on a phone', async () => {
    const wrapper = await mountTaskPage()

    const controls = namesAndTooltips(iconOnlyButtons(wrapper.get('.kitman-task-bar').element))

    expect(controls).not.toEqual([])
    expect(controls.filter(control => control.name === '' || control.tooltip === '')).toEqual([])
  })
})

describe('a Runs card', () => {
  test('puts its Task key in the title link, ahead of the title', async () => {
    const row: RunListRow = {
      id: 'run-1',
      to: '/runs/run-1',
      key: 'PLA-1',
      title: 'Fit team Tasks and Runs to mobile width',
      loop: 'Build',
      loopId: 'build',
      status: runStatus('running', 'Run of Build'),
      retried: false,
      startedAt: '2026-11-14T10:00:00.000Z',
      duration: '5m',
      miniGraph: [],
      steps: []
    }

    const wrapper = await mountSuspended(RunTable, { props: { rows: [row], labelledby: 'runs', busy: false } })
    const link = wrapper.get('[data-run-link]')

    expect(link.get('.kitman-runs-key').text()).toBe('PLA-1')
    expect(link.text()).toMatch(/^PLA-1\s*Fit team Tasks/)
  })
})
