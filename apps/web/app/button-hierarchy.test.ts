import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const appDirectory = new URL('./', import.meta.url)

const vueFiles = readdirSync(appDirectory, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.vue'))

const read = (path: string) => readFileSync(new URL(path, appDirectory), 'utf8')

/** The `<UButton … />` tag, or the rest of the line of the action object, that carries the label. */
const controlsLabelled = (source: string, label: string) =>
  [...source.matchAll(new RegExp(`label="${label}"|label: '${label}'`, 'g'))].map(({ index, 0: found }) =>
    found.startsWith('label=')
      ? source.slice(source.lastIndexOf('<', index), source.indexOf('/>', index))
      : source.slice(index, source.indexOf('\n', index))
  )

const tags = (source: string, names: readonly string[]) =>
  [...source.matchAll(new RegExp(`<(?:${names.join('|')})\\b(?:"[^"]*"|'[^']*'|[^>"'])*>`, 'g'))].map(
    ({ index, 0: tag }) => ({
      tag,
      line: source.slice(0, index).split('\n').length
    })
  )

const buttonTags = (source: string) => tags(source, ['UButton'])

const attribute = (tag: string, name: string) => tag.match(new RegExp(`\\s:?${name}="([^"]*)"`))?.[1]

/** A button disabled only while its own spinner shows needs no other reason. */
const spinsWhileDisabled = (tag: string) => attribute(tag, 'loading') === attribute(tag, 'disabled')

describe('a disabled button says why', () => {
  test('every button and confirmation that can be disabled carries a reason, unless it spins for its own request', () => {
    const silent = vueFiles.flatMap(path =>
      tags(read(path), ['UButton', 'CommonConfirmAction', 'CommonConfirmPrompt', 'MarketplaceAction'])
        .filter(
          ({ tag }) =>
            tag.includes(':disabled=') && !/\s:?(title|disabled-reason)=/.test(tag) && !spinsWhileDisabled(tag)
        )
        .map(({ line }) => `${path}:${line}`)
    )

    expect(silent).toEqual([])
  })
})

/** Whether the tag renders a filled button: Nuxt UI's default variant is solid. */
const filled = (tag: string) => ['solid', "'solid'", undefined].includes(attribute(tag, 'variant'))

describe('one filled button per screen', () => {
  test.each([
    ['components/tasks/SavedViewTasks.vue', 'Update view'],
    ['components/tasks/TeamTaskView.vue', 'Update view'],
    ['components/runs/PlanReview.vue', 'Comment'],
    ['components/runs/RunIntentPanel.vue', 'Add'],
    ['components/runs/RunIntentPanel.vue', 'Save'],
    ['components/runs/RunReviewView.vue', 'Send to the agent'],
    ['components/runs/ChangeRequestApproval.vue', 'Request changes'],
    ['components/runs/ChangeRequestDiffFile.vue', 'Add to review'],
    ['components/projects/ProjectPage.vue', 'Save'],
    ['components/settings/ApprovedVerifications.vue', 'Approve'],
    ['components/settings/StandingConstraints.vue', 'Add'],
    ['components/settings/NetworkHosts.vue', 'Allow']
  ])('%s has no filled %s beside the screen’s main action', (path, label) => {
    const controls = buttonTags(read(path)).filter(
      ({ tag }) => attribute(tag, 'label') === label || attribute(tag, 'aria-label') === label
    )

    expect(controls.length).toBeGreaterThan(0)
    expect(controls.filter(({ tag }) => filled(tag))).toEqual([])
  })

  test('Runners has one Pair a machine control', () => {
    expect(
      buttonTags(read('pages/runners.vue')).filter(({ tag }) => attribute(tag, 'label') === 'Pair a machine')
    ).toHaveLength(1)
  })

  test.each([
    ['components/triage/TriageActions.vue', 'Accept', 'acceptVariant'],
    ['components/runs/RunStepView.vue', 'Retry', 'retryVariant']
  ])('%s softens its %s inside a screen that already shows a filled action', (path, label, variant) => {
    const source = read(path)

    expect(source).toContain(`const ${variant} = useMainActionVariant(`)
    expect(
      buttonTags(source)
        .filter(({ tag }) => attribute(tag, 'label') === label)
        .map(({ tag }) => attribute(tag, 'variant'))
    ).toEqual([variant])
  })

  test('Start run’s alternate Loop menu is not filled beside it', () => {
    expect(
      buttonTags(read('components/tasks/TaskStartRun.vue')).find(({ tag }) => tag.includes('i-lucide-chevron-down'))
        ?.tag
    ).toContain('variant="soft"')
  })

  test('the Task composer’s Comment is soft beside the Task’s Start run', () => {
    expect(
      buttonTags(read('components/tasks/TaskComposer.vue')).find(({ tag }) => tag.includes('type="submit"'))?.tag
    ).toContain('variant="soft"')
  })
})

describe('one action, one label and icon', () => {
  test('every New run control uses the play icon', () => {
    const controls = vueFiles.flatMap(path => controlsLabelled(read(path), 'New run'))

    expect(controls.length).toBeGreaterThan(1)

    for (const control of controls) expect(control).toContain('i-lucide-play')
  })

  test('every New task control uses the plus icon', () => {
    const controls = vueFiles.flatMap(path => controlsLabelled(read(path), 'New task'))

    expect(controls.length).toBeGreaterThan(1)

    for (const control of controls) expect(control).toContain('i-lucide-plus')
  })

  test('every Start run control says Start run with the play icon', () => {
    const sources = vueFiles.map(read)

    expect(sources.filter(source => /Start Run\b/.test(source))).toEqual([])

    const controls = sources.flatMap(source => controlsLabelled(source, 'Start run'))

    expect(controls.length).toBeGreaterThan(1)

    for (const control of controls) expect(control).toContain('i-lucide-play')
  })

  test('the header’s New work, which offers New task and New run, is a secondary button beside each page’s own primary action', () => {
    const header = read('layouts/dashboard.vue')

    expect(controlsLabelled(header, 'New work')).toEqual([
      expect.stringMatching(/color="neutral"[\s\S]*variant="outline"/)
    ])
    expect(controlsLabelled(header, 'New task')).toHaveLength(1)
    expect(controlsLabelled(header, 'New run')).toHaveLength(1)
  })

  test('the Triage bar names Move to Team… as the Task header does, and the header leaves it to the Triage bar', () => {
    const move = (path: string) =>
      buttonTags(read(path))
        .map(({ tag }) => tag)
        .filter(tag => tag.includes('i-lucide-arrow-right-left'))

    expect(move('components/triage/TriageActions.vue')).toEqual([expect.stringContaining('label="Move to Team…"')])
    expect(move('components/tasks/TaskPage.vue')).toEqual([
      expect.stringMatching(/v-if="view\.value\.state\.category !== 'triage'"[\s\S]*label="Move to Team…"/)
    ])
  })

  test('every Reject of a proposed Memory uses the x icon', () => {
    const rejects = [
      'components/knowledge/KnowledgeMemory.vue',
      'components/inbox/InboxMemory.vue',
      'components/review/ReviewQueuePane.vue'
    ].flatMap(path => buttonTags(read(path)).filter(({ tag }) => attribute(tag, 'label') === 'Reject'))

    expect(rejects).toHaveLength(3)

    for (const { tag } of rejects) expect(tag).toContain('icon="i-lucide-x"')
  })

  test('the Inbox shows its own New run, filled unless it shows another filled action, in place of the header’s', () => {
    expect(controlsLabelled(read('components/inbox/InboxNewRun.vue'), 'New run')).toEqual([
      expect.stringContaining(':variant="variant"')
    ])
    expect(read('layouts/dashboard.vue')).toMatch(
      /route\.path\.startsWith\('\/inbox'\) \? \[newTaskItem\] : \[newTaskItem, newRunItem\]/
    )
    expect(read('layouts/dashboard.vue')).toMatch(/<UDropdownMenu\s+:items="newWorkItems"/)
  })
})

describe('Marketplace card actions look like actions', () => {
  const action = read('components/marketplace/Action.vue')

  test('its control buttons are outlined, not plain text', () => {
    expect(buttonTags(action).filter(({ tag }) => attribute(tag, 'variant') === 'ghost')).toEqual([])
  })

  test('Remove is a destructive menu item', () => {
    expect(action).toMatch(/label: removal\.value\.label, icon: 'i-lucide-trash-2', color: 'error'/)
  })
})
