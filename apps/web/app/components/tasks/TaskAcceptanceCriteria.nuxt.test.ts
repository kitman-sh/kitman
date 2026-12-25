import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import { mockNuxtImport, mountSuspended } from '@nuxt/test-utils/runtime'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { flushPromises } from '@vue/test-utils'
import { Exit } from 'effect'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { applyTaskChange, type TaskChange, type TaskChangeFrom, type TaskChangeOutcome } from '~/utils/task-atoms'
import TaskAcceptanceCriteria from './TaskAcceptanceCriteria.vue'

type ToastAction = { readonly label?: string; readonly onClick?: (event?: MouseEvent) => void }

const { toasts } = vi.hoisted(() => ({
  toasts: new Array<{ readonly title?: string; readonly description?: string; readonly actions?: ToastAction[] }>()
}))

mockNuxtImport('useToast', () => () => ({ add: (toast: (typeof toasts)[number]) => void toasts.push(toast) }))

class ObserverStub {
  constructor(readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    observed.push({ observer: this, target })
  }
  unobserve() {}
  disconnect() {}
}

const observed = new Array<{ readonly observer: ObserverStub; readonly target: Element }>()

let contentHeight = 0

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ObserverStub)
  vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => contentHeight)
})

afterEach(() => {
  toasts.length = 0
  observed.length = 0
  contentHeight = 0
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const resizeTo = (width: number) => {
  for (const { observer, target } of observed)
    observer.callback(
      [
        {
          target,
          contentRect: DOMRectReadOnly.fromRect({ width }),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: []
        }
      ],
      observer
    )
}

const long =
  'A Team member who opens an archived Task from a search result sees its full history, including every Run, Question and Handoff it had before it was archived'

const task: TeamTask = {
  id: 'task-1',
  key: 'KIT-1',
  workspaceId: 'ws-1',
  team: { id: 'team-1', key: 'KIT', name: 'Kitman' },
  number: 1,
  title: 'Export invoices',
  acceptanceCriteria: [long, 'Second'],
  type: { id: 'type-1', name: 'Feature', color: 'green' },
  state: { id: 'state-1', name: 'Todo', category: 'unstarted', position: 1, color: 'gray', agentPickup: false },
  projectedStatus: shownTaskStatus({ name: 'Todo', category: 'unstarted' }),
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  labels: [],
  sortKey: 'a',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  revision: 1
}

/**
 * Mounts the list with a `change` that writes as the Task page does: one at a time, each worked out from the Task as it
 * is then, shown at once and put back if it fails. A held write waits for `land` or `fail`.
 */
const mountList = async (start: TeamTask = task, options: { readonly held?: boolean } = {}) => {
  let current = start
  const sent = new Array<readonly string[] | undefined>()
  const waiting = new Array<(lands: boolean) => void>()
  let queue: Promise<unknown> = Promise.resolve()
  let show: (value: TeamTask) => Promise<void> = () => Promise.resolve()

  const change = (from: TaskChangeFrom) => {
    const outcome = queue.then(async (): Promise<TaskChangeOutcome> => {
      const made = from(current)

      if (made === undefined) return undefined

      sent.push(made.kind === 'edit' ? made.edit.acceptanceCriteria : undefined)

      const changed = applyTaskChange(current, made)

      await show(changed)

      const lands =
        options.held === true
          ? await new Promise<boolean>(resolve => {
              waiting.push(lands => resolve(lands))
            })
          : true

      if (lands) current = changed

      await show(current)

      return lands ? Exit.succeed(current) : undefined
    })

    queue = outcome.catch(() => undefined)

    return outcome
  }

  const wrapper = await mountSuspended(TaskAcceptanceCriteria, { props: { task: start, change } })

  show = value => wrapper.setProps({ task: value })

  const settleNext = async (lands: boolean) => {
    await flushPromises()
    waiting.shift()?.(lands)
    await flushPromises()
  }

  /** Holds every write until the one returned is called, as a write of another field would. */
  const block = () => {
    let release = () => {}

    queue = queue.then(() => new Promise<void>(resolve => (release = resolve)))

    return async () => {
      await flushPromises()
      release()
      await flushPromises()
    }
  }

  /** The Task as changed elsewhere, shown as a live update would show it. */
  const changedElsewhere = async (acceptanceCriteria: readonly string[]) => {
    current = { ...current, acceptanceCriteria }
    await show(current)
  }

  return {
    wrapper,
    sent,
    shown: () => current.acceptanceCriteria,
    land: () => settleNext(true),
    fail: () => settleNext(false),
    block,
    changedElsewhere
  }
}

const mountSaving = (start?: TeamTask) => mountList(start)

const mountHeld = (start: TeamTask) => mountList(start, { held: true })

const criteria = (wrapper: Awaited<ReturnType<typeof mountSaving>>['wrapper']) =>
  wrapper.findAll<HTMLTextAreaElement>('li textarea').map(area => area.element.value)

const undo = () => toasts.flatMap(toast => toast.actions ?? []).find(action => /undo/i.test(action.label ?? ''))

describe("a Task's acceptance criteria", () => {
  test('show a long criterion whole, in a field as tall as its wrapped text', async () => {
    contentHeight = 72
    const { wrapper } = await mountSaving()
    const area = wrapper.findAll<HTMLTextAreaElement>('li textarea')[0]

    expect(wrapper.findAll('li input')).toHaveLength(0)
    expect(area?.element.value).toBe(long)
    expect(area?.element.style.height).toBe('72px')
  })

  test('grow again when the list narrows and the text wraps onto more lines', async () => {
    contentHeight = 48
    const { wrapper } = await mountSaving()

    resizeTo(1000)
    contentHeight = 108
    resizeTo(390)
    await flushPromises()

    expect(wrapper.findAll<HTMLTextAreaElement>('li textarea')[0]?.element.style.height).toBe('108px')
  })

  test('hide their remove button, untappable, until the row is hovered or focused', async () => {
    const { wrapper } = await mountSaving()
    const classes = wrapper.get('[aria-label="Remove criterion 1"]').classes()
    const reveals = classes.filter(name => /(^|:)(opacity-100|pointer-events-auto|visible)$/.test(name))

    expect(classes).toEqual(expect.arrayContaining(['opacity-0', 'pointer-events-none']))
    expect(reveals).toEqual(
      expect.arrayContaining(['group-hover:opacity-100', 'group-focus-within:opacity-100', 'focus-visible:opacity-100'])
    )
    expect(reveals.filter(name => !/^(group-hover|group-focus-within|focus-visible):/.test(name))).toEqual([])
  })

  test('offer undo after a criterion is removed, which puts it back in its place', async () => {
    const { wrapper, sent } = await mountSaving()

    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([['Second']])
    expect(criteria(wrapper)).toEqual(['Second'])

    undo()?.onClick?.()
    await flushPromises()

    expect(criteria(wrapper)).toEqual([long, 'Second'])
  })

  test('undo the removal only, keeping what was changed since', async () => {
    const { wrapper, shown } = await mountSaving()

    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    const remaining = wrapper.get('[aria-label="Criterion 1"]')

    await remaining.setValue('Renamed')
    await remaining.trigger('blur')
    await wrapper.get('[aria-label="New criterion"]').setValue('Added')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(shown()).toEqual(['Renamed', 'Added'])

    undo()?.onClick?.()
    await flushPromises()

    expect(shown()).toEqual([long, 'Renamed', 'Added'])
    expect(criteria(wrapper)).toEqual([long, 'Renamed', 'Added'])
  })

  test.each([
    ['clicking away', 'blur'],
    ['pressing Enter', 'keydown.enter']
  ])('offer undo for a criterion cleared and left by %s', async (_, event) => {
    const { wrapper, shown } = await mountSaving()
    const first = wrapper.get('[aria-label="Criterion 1"]')

    await first.setValue('   ')
    await first.trigger(event)
    await flushPromises()

    expect(shown()).toEqual(['Second'])
    expect(toasts.map(toast => toast.description)).toEqual([long])

    undo()?.onClick?.()
    await flushPromises()

    expect(shown()).toEqual([long, 'Second'])
  })

  test('offer no undo for an edit that removes nothing', async () => {
    const { wrapper } = await mountSaving()
    const first = wrapper.get('[aria-label="Criterion 1"]')

    await first.setValue('Changed')
    await first.trigger('blur')
    await flushPromises()

    expect(toasts).toEqual([])
  })

  test.each(['', '  '])('offer undo after removing a blank criterion the Task holds: %j', async blank => {
    const { wrapper, sent, shown } = await mountSaving({ ...task, acceptanceCriteria: [blank, 'Second'] })

    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([['Second']])
    expect(toasts.map(toast => toast.description)).toEqual(['An empty criterion'])

    undo()?.onClick?.()
    await flushPromises()

    expect(shown()).toEqual([blank, 'Second'])
  })

  test('save over the revision of the Task they were worked out from, so a stale save is refused', async () => {
    const made = new Array<TaskChange | undefined>()

    const change = (from: TaskChangeFrom) => {
      made.push(from({ ...task, revision: 7 }))

      return Promise.resolve<TaskChangeOutcome>(undefined)
    }

    const wrapper = await mountSuspended(TaskAcceptanceCriteria, { props: { task, change } })

    await wrapper.get('[aria-label="Remove criterion 2"]').trigger('click')
    await flushPromises()

    expect(made).toEqual([{ kind: 'edit', edit: { acceptanceCriteria: [long], expectedRevision: 7 } }])
  })

  test('leave a blank criterion the Task holds alone when it is left untouched', async () => {
    const { wrapper, sent } = await mountSaving({ ...task, acceptanceCriteria: ['  ', 'Second'] })

    await wrapper.get('[aria-label="Criterion 1"]').trigger('blur')
    await flushPromises()

    expect(sent).toEqual([])
  })

  test('announce and undo each removal made while an earlier one is still being written', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: [long, 'Second', 'Third'] })

    await api.wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await api.wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await api.land()
    await api.land()

    expect(api.sent).toEqual([['Second', 'Third'], ['Third']])
    expect(toasts.map(toast => toast.description)).toEqual([long, 'Second'])

    toasts[1]?.actions?.[0]?.onClick?.()
    await api.land()

    expect(api.shown()).toEqual(['Second', 'Third'])
  })

  test('keep a criterion whose removal failed when a removal queued behind it is written', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: [long, 'Second', 'Third'] })

    await api.wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await api.wrapper.get('[aria-label="Remove criterion 2"]').trigger('click')

    expect(criteria(api.wrapper)).toEqual(['Second'])

    await api.fail()
    await api.land()

    expect(api.sent).toEqual([
      ['Second', 'Third'],
      [long, 'Second']
    ])
    expect(criteria(api.wrapper)).toEqual([long, 'Second'])
    expect(toasts.map(toast => toast.description)).toEqual(['Third'])
  })

  test('keep a cleared criterion when another one is removed before it is left', async () => {
    const { wrapper, sent } = await mountSaving()

    await wrapper.get('[aria-label="Criterion 1"]').setValue('')
    await wrapper.get('[aria-label="Remove criterion 2"]').trigger('click')
    await flushPromises()

    expect(sent).toEqual([[long]])
    expect(criteria(wrapper)).toEqual([''])
    expect(toasts.map(toast => toast.description)).toEqual(['Second'])
  })

  test('keep a criterion being typed in its own field when one above it is removed, and save it when left', async () => {
    const { wrapper, sent } = await mountSaving({ ...task, acceptanceCriteria: [long, 'Second', 'Third'] })

    const typing = wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 2"]')

    await typing.setValue('Second, edited')
    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[aria-label="Criterion 1"]').element).toBe(typing.element)
    expect(typing.element.value).toBe('Second, edited')
    expect(criteria(wrapper)).toEqual(['Second, edited', 'Third'])

    await typing.trigger('blur')
    await flushPromises()

    expect(sent.at(-1)).toEqual(['Second, edited', 'Third'])
  })

  test('keep what is typed in one of two equal criteria out of the other when the Task updates', async () => {
    const wrapper = await mountSuspended(TaskAcceptanceCriteria, {
      props: { task: { ...task, acceptanceCriteria: ['Same', 'Same'] }, change: () => Promise.resolve(undefined) }
    })

    await wrapper.get('[aria-label="Criterion 1"]').setValue('Typed')
    await wrapper.setProps({ task: { ...task, title: 'Renamed', acceptanceCriteria: ['Same', 'Same'] } })

    expect(criteria(wrapper)).toEqual(['Typed', 'Same'])
  })

  test('keep what is typed in one of two equal criteria when the other is removed', async () => {
    const { wrapper, sent } = await mountSaving({ ...task, acceptanceCriteria: ['Same', 'Same'] })

    const typing = wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 2"]')

    await typing.setValue('Typed')
    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[aria-label="Criterion 1"]').element).toBe(typing.element)
    expect(criteria(wrapper)).toEqual(['Typed'])

    await typing.trigger('blur')
    await flushPromises()

    expect(sent.at(-1)).toEqual(['Typed'])
  })

  test('keep what is typed in one of two equal criteria when the Task drops the other', async () => {
    const wrapper = await mountSuspended(TaskAcceptanceCriteria, {
      props: { task: { ...task, acceptanceCriteria: ['Same', 'Same'] }, change: () => Promise.resolve(undefined) }
    })

    const typing = wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 2"]')

    await typing.setValue('Typed')
    await wrapper.setProps({ task: { ...task, acceptanceCriteria: ['Same'] } })

    expect(wrapper.get('[aria-label="Criterion 1"]').element).toBe(typing.element)
    expect(criteria(wrapper)).toEqual(['Typed'])
  })

  test.each([
    { start: ['Same', 'Same'], row: 2, saved: ['Same', 'Typed'] },
    { start: ['Same', 'X', 'Same'], row: 3, saved: ['Same', 'X', 'Typed'] }
  ])('keep an edit to one of equal criteria in its own row once saved: $start', async ({ start, row, saved }) => {
    const { wrapper, sent } = await mountSaving({ ...task, acceptanceCriteria: start })

    const typing = wrapper.get<HTMLTextAreaElement>(`[aria-label="Criterion ${row}"]`)

    await typing.setValue('Typed')
    await typing.trigger('blur')
    await flushPromises()

    expect(criteria(wrapper)).toEqual(saved)

    await wrapper.get('[aria-label="Criterion 1"]').trigger('blur')
    await flushPromises()

    expect(sent).toEqual([saved])
  })

  test('keep what is typed in one of two equal criteria in its own row when the Task gains another', async () => {
    const wrapper = await mountSuspended(TaskAcceptanceCriteria, {
      props: { task: { ...task, acceptanceCriteria: ['Same', 'Same'] }, change: () => Promise.resolve(undefined) }
    })

    const typing = wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 2"]')

    await typing.setValue('Typed')
    await wrapper.setProps({ task: { ...task, acceptanceCriteria: ['Same', 'Same', 'New'] } })

    expect(wrapper.get('[aria-label="Criterion 2"]').element).toBe(typing.element)
    expect(criteria(wrapper)).toEqual(['Same', 'Typed', 'New'])
  })

  test.each([
    { start: ['Same', 'Same', 'Existing'], row: 2, typed: 'Existing', saved: ['Same', 'Existing', 'Existing'] },
    { start: ['A', 'A', 'B'], row: 2, typed: 'B', saved: ['A', 'B', 'B'] }
  ])('keep an edit to text the list already holds in its own row: $start', async ({ start, row, typed, saved }) => {
    const { wrapper, sent } = await mountSaving({ ...task, acceptanceCriteria: start })

    const typing = wrapper.get<HTMLTextAreaElement>(`[aria-label="Criterion ${row}"]`)

    await typing.setValue(typed)
    await typing.trigger('blur')
    await flushPromises()

    expect(criteria(wrapper)).toEqual(saved)

    await wrapper.get('[aria-label="Criterion 1"]').trigger('blur')
    await flushPromises()

    expect(sent).toEqual([saved])
  })

  test('keep each of two equal criteria in its own field when the Task drops one above them', async () => {
    const api = await mountSaving({ ...task, acceptanceCriteria: ['X', 'Same', 'Same'] })
    const [, second, third] = api.wrapper.findAll<HTMLTextAreaElement>('li textarea')

    await third?.setValue('Typed')
    await api.changedElsewhere(['Same', 'Same'])

    const shown = api.wrapper.findAll<HTMLTextAreaElement>('li textarea')

    expect(shown.map(area => area.element)).toEqual([second?.element, third?.element])
    expect(criteria(api.wrapper)).toEqual(['Same', 'Typed'])
  })

  test('keep a criterion being typed when the Task gains the text typed into it', async () => {
    const api = await mountSaving({ ...task, acceptanceCriteria: ['A'] })
    const typing = api.wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 1"]')

    await typing.setValue('C')
    await api.changedElsewhere(['A', 'C'])

    expect(api.wrapper.get('[aria-label="Criterion 1"]').element).toBe(typing.element)
    expect(criteria(api.wrapper)).toEqual(['C', 'C'])

    await typing.trigger('blur')
    await flushPromises()

    expect(api.sent).toEqual([['C', 'C']])
  })

  test('save a second edit to a criterion when the first edit fails', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: ['Original', 'Second'] })
    const typing = api.wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 1"]')

    await typing.setValue('Draft 1')
    await typing.trigger('keydown.enter')
    await typing.setValue('Draft 2')
    await typing.trigger('blur')
    await api.fail()
    await api.land()

    expect(api.sent).toEqual([
      ['Draft 1', 'Second'],
      ['Draft 2', 'Second']
    ])
    expect(api.shown()).toEqual(['Draft 2', 'Second'])
  })

  test('keep what is typed in a criterion while an earlier edit to it fails', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: ['Original'] })
    const typing = api.wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 1"]')

    await typing.setValue('Draft 1')
    await typing.trigger('keydown.enter')
    await typing.setValue('Draft 2')
    await api.fail()

    expect(typing.element.value).toBe('Draft 2')
  })

  test('say an edit to a new criterion was not saved when adding it fails', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: [] })

    await api.wrapper.get('[aria-label="New criterion"]').setValue('Added')
    await api.wrapper.get('form').trigger('submit')

    const typing = api.wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 1"]')

    await typing.setValue('Added, edited')
    await typing.trigger('blur')
    await api.fail()

    expect(api.sent).toEqual([['Added']])
    expect(toasts.map(toast => toast.title)).toEqual(['Criterion not saved'])
    expect(toasts[0]?.description).toContain('Added, edited')
  })

  test('edit the equal criterion that was chosen when a removal before it fails', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: ['Same', 'X', 'Same'] })

    await api.wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')

    const typing = api.wrapper.get<HTMLTextAreaElement>('[aria-label="Criterion 2"]')

    await typing.setValue('Typed')
    await typing.trigger('blur')
    await api.fail()
    await api.land()

    expect(api.sent.at(-1)).toEqual(['Same', 'X', 'Typed'])
  })

  test('remove the equal criterion that was chosen when a write before it fails', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: ['X', 'A', 'Y', 'A'] })

    await api.wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await api.wrapper.get('[aria-label="Remove criterion 3"]').trigger('click')
    await api.fail()
    await api.land()

    expect(api.sent.at(-1)).toEqual(['X', 'A', 'Y'])
  })

  test('keep the criterion the Task held when a new equal one is removed before adding it fails', async () => {
    const api = await mountHeld({ ...task, acceptanceCriteria: ['Same'] })

    await api.wrapper.get('[aria-label="New criterion"]').setValue('Same')
    await api.wrapper.get('form').trigger('submit')
    await api.wrapper.get('[aria-label="Remove criterion 2"]').trigger('click')
    await api.fail()
    await flushPromises()

    expect(api.sent).toEqual([['Same', 'Same']])
    expect(api.shown()).toEqual(['Same'])
  })

  test('write a removal on the criteria as they are once the writes ahead of it are done', async () => {
    const api = await mountSaving({ ...task, acceptanceCriteria: ['A', 'B'] })
    const release = api.block()

    await api.wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await api.changedElsewhere(['A', 'B', 'C'])

    expect(criteria(api.wrapper)).toEqual(['B', 'C'])

    await release()
    await flushPromises()

    expect(api.sent).toEqual([['B', 'C']])
  })

  test('put two removed criteria back in their places whichever Undo is used first', async () => {
    const api = await mountSaving({ ...task, acceptanceCriteria: ['A', 'B', 'C'] })

    await api.wrapper.get('[aria-label="Remove criterion 2"]').trigger('click')
    await flushPromises()
    await api.wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    toasts[0]?.actions?.[0]?.onClick?.()
    await flushPromises()
    toasts[1]?.actions?.[0]?.onClick?.()
    await flushPromises()

    expect(api.shown()).toEqual(['A', 'B', 'C'])
  })

  test('undo nothing once the list shows another Task', async () => {
    const { wrapper, sent } = await mountSaving()

    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()
    await wrapper.setProps({ task: { ...task, id: 'task-2', key: 'KIT-2', acceptanceCriteria: ['Other'] } })

    undo()?.onClick?.()
    await flushPromises()

    expect(sent).toHaveLength(1)
    expect(criteria(wrapper)).toEqual(['Other'])
  })

  test('put a removed criterion back once however often Undo is clicked', async () => {
    const { wrapper, shown } = await mountSaving()

    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    undo()?.onClick?.()
    undo()?.onClick?.()
    await flushPromises()

    expect(shown()).toEqual([long, 'Second'])
  })

  test.each([
    ['no Task was changed', () => Promise.resolve<TaskChangeOutcome>(undefined)],
    ['the write that landed kept the criterion', () => Promise.resolve<TaskChangeOutcome>(Exit.succeed(task))]
  ])('say nothing was removed when %s', async (_, change) => {
    const wrapper = await mountSuspended(TaskAcceptanceCriteria, { props: { task, change } })

    await wrapper.get('[aria-label="Remove criterion 1"]').trigger('click')
    await flushPromises()

    expect(toasts).toEqual([])
  })
})
