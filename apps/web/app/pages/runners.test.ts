import { readFileSync } from 'node:fs'
import type { RunnerActivity } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { runnerLoad } from '../utils/runners'

const page = readFileSync(new URL('./runners.vue', import.meta.url), 'utf8')

const tableStyles = readFileSync(new URL('../assets/css/routes/plan.css', import.meta.url), 'utf8')

const runnerStyles = readFileSync(new URL('../assets/css/routes/resources.css', import.meta.url), 'utf8')

type Specificity = readonly [ids: number, classes: number, elements: number]

function specificity(selector: string): Specificity {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0
  const classes = selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g)?.length ?? 0
  const elements = selector.replace(/[#.:][\w-]+|\[[^\]]+\]/g, ' ').match(/[a-z][\w-]*/gi)?.length ?? 0

  return [ids, classes, elements]
}

const outranks = (left: Specificity, right: Specificity) =>
  left[0] !== right[0] ? left[0] > right[0] : left[1] !== right[1] ? left[1] > right[1] : left[2] > right[2]

function rules(stylesheet: string) {
  return [...stylesheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, prelude = '', body = '']) => ({
    selectors: prelude.split(',').map(selector => selector.trim()),
    body
  }))
}

function workingOnCellClasses() {
  const cell = page.match(/<td class="([^"]+)">\s*<span v-for="line in work"/)

  return cell?.[1]?.split(/\s+/) ?? []
}

const selectsWorkingOnCell = (selector: string, classes: readonly string[]) => {
  const subject = selector.split(/\s+/).at(-1) ?? ''
  const subjectClasses = subject.match(/\.[\w-]+/g)?.map(name => name.slice(1)) ?? []

  return subjectClasses.length > 0 && subjectClasses.every(name => classes.includes(name))
}

const activity = (working: number, capacitySlots: number): RunnerActivity => ({
  runnerId: 'runner-1',
  capacitySlots,
  working: Array.from({ length: working }, (_, index) => ({ runId: `run-${index}` }))
})

describe('Runners table "Working on" column', () => {
  test('long lines wrap, or truncate with an ellipsis and a tooltip, instead of running past the card', () => {
    const classes = workingOnCellClasses()

    expect(classes.length).toBeGreaterThan(0)

    const tableNoWrap = rules(tableStyles).flatMap(rule =>
      /white-space:\s*nowrap/.test(rule.body) ? rule.selectors.filter(selector => /\btd$/.test(selector)) : []
    )

    expect(tableNoWrap.length).toBeGreaterThan(0)

    const cellRules = rules(runnerStyles).flatMap(rule =>
      rule.selectors
        .filter(selector => selectsWorkingOnCell(selector, classes))
        .map(selector => ({ selector, body: rule.body }))
    )

    const wraps = cellRules.some(
      ({ selector, body }) =>
        /white-space:\s*normal/.test(body) &&
        tableNoWrap.every(noWrap => outranks(specificity(selector), specificity(noWrap)))
    )

    const truncatesWithTooltip =
      cellRules.some(({ body }) => /text-overflow:\s*ellipsis/.test(body) && /overflow:\s*hidden/.test(body)) &&
      /<span v-for="line in work"[^>]*:title="line"/.test(page)

    expect(wraps || truncatesWithTooltip).toBe(true)
  })
})

describe('Runners table Load bar', () => {
  test('warns when the Runner is at full capacity', () => {
    expect(runnerLoad(activity(2, 2))).toMatchObject({ tone: 'warning' })
    expect(runnerLoad(activity(3, 2))).toMatchObject({ tone: 'warning' })
  })

  test('does not warn while the Runner has free slots', () => {
    expect(runnerLoad(activity(1, 2))).not.toMatchObject({ tone: 'warning' })
    expect(runnerLoad(activity(0, 2))).not.toMatchObject({ tone: 'warning' })
  })

  test('never fills the bar past capacity but labels the true count', () => {
    expect(runnerLoad(activity(3, 2))).toMatchObject({ filled: 2, label: '3 of 2 slots' })
  })

  test('names the bar for its Runner', () => {
    expect(page).toMatch(/<UProgress\b[^>]*:get-value-label="\(\) => `\$\{runner\.name\} load`"/)
  })

  test('colours the bar by that tone', () => {
    expect(page).toMatch(/<(?:meter|UProgress)\b[^>]*load\.tone/)
  })
})
