import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import { defineComponent, h } from 'vue'
import {
  CommonMainActionGroup,
  CommonMainActionRank,
  CommonMainActionScope,
  QuestionsQuestionForm,
  RunsRunSteerBox
} from '#components'
import type { QuestionView } from '~/utils/questionnaire'

const view: QuestionView = {
  id: 'question-1',
  runId: 'run-1',
  stepKey: 'plan',
  prompt: 'Which release?',
  options: [],
  freeText: true,
  informationOnly: false
}

const answerButton = async (taken?: boolean) => {
  const form = () => h(QuestionsQuestionForm, { view })

  const wrapper = await mountSuspended(
    taken === undefined ? { render: form } : { render: () => h(CommonMainActionScope, { taken }, form) }
  )

  return wrapper.get('button[type="submit"]').classes()
}

describe('one filled button per screen', () => {
  test('a Question’s Answer is filled on its own', async () => {
    expect(await answerButton()).toContain('bg-primary')
  })

  test('a Question’s Answer turns soft inside a screen that already shows a filled action', async () => {
    const classes = await answerButton(true)

    expect(classes).toContain('bg-primary/10')
    expect(classes).not.toContain('bg-primary')
  })

  test('a scope that shows no filled action leaves the Answer filled', async () => {
    expect(await answerButton(false)).toContain('bg-primary')
  })
})

/** A button that is shown filled only while `shown` holds, as a Retry with no resume action is not. */
const MaybeFilled = defineComponent({
  props: { name: { type: String, required: true }, shown: { type: Boolean, required: true } },
  setup(props) {
    const variant = useMainActionVariant(() => props.shown)

    return () => h('button', { 'data-name': props.name, 'data-variant': variant.value })
  }
})

const variants = async (render: () => ReturnType<typeof h>) => {
  const wrapper = await mountSuspended({ render })

  return Object.fromEntries(
    wrapper
      .findAll('button[data-name]')
      .map(button => [button.attributes('data-name'), button.attributes('data-variant')])
  )
}

describe('one filled button across an Inbox row', () => {
  test('only the first-ranked action shown is filled, whatever order its components mount in', async () => {
    expect(
      await variants(() =>
        h(CommonMainActionGroup, () => [
          h(CommonMainActionRank, { position: 2 }, () => h(MaybeFilled, { name: 'task start', shown: true })),
          h(CommonMainActionRank, { position: 0 }, () => h(MaybeFilled, { name: 'older answer', shown: true })),
          h(CommonMainActionRank, { position: 1 }, () => h(MaybeFilled, { name: 'newer answer', shown: true }))
        ])
      )
    ).toEqual({ 'task start': 'soft', 'older answer': 'solid', 'newer answer': 'soft' })
  })

  test('an action shown without a filled button leaves the next one filled', async () => {
    expect(
      await variants(() =>
        h(CommonMainActionGroup, () => [
          h(CommonMainActionRank, { position: 0 }, () => h(MaybeFilled, { name: 'runner offline', shown: false })),
          h(CommonMainActionRank, { position: 1 }, () => h(MaybeFilled, { name: 'task start', shown: true }))
        ])
      )
    ).toEqual({ 'runner offline': 'soft', 'task start': 'solid' })
  })

  test('an action softened by a filled one around it does not take the row’s filled button', async () => {
    expect(
      await variants(() =>
        h(CommonMainActionGroup, () => [
          h(CommonMainActionRank, { position: 0 }, () =>
            h(CommonMainActionScope, { taken: true }, () => h(MaybeFilled, { name: 'inner', shown: true }))
          ),
          h(CommonMainActionRank, { position: 1 }, () => h(MaybeFilled, { name: 'next', shown: true }))
        ])
      )
    ).toEqual({ inner: 'soft', next: 'solid' })
  })

  test('two Questions in one row show one filled Answer', async () => {
    const wrapper = await mountSuspended({
      render: () =>
        h(CommonMainActionGroup, () => [
          h(CommonMainActionRank, { position: 0 }, () => h(QuestionsQuestionForm, { view })),
          h(CommonMainActionRank, { position: 1 }, () =>
            h(QuestionsQuestionForm, { view: { ...view, id: 'question-2' } })
          )
        ])
    })

    expect(wrapper.findAll('button[type="submit"]').map(button => button.classes().includes('bg-primary'))).toEqual([
      true,
      false
    ])
  })
})

describe('a Run’s steer', () => {
  test('its Send to the agent turns soft beside a filled action', async () => {
    const wrapper = await mountSuspended({
      render: () => h(CommonMainActionScope, { taken: true }, () => h(RunsRunSteerBox, { runId: 'run-1' }))
    })

    const send = wrapper.get('button[type="submit"]')

    expect(send.text()).toBe('Send to the agent')
    expect(send.classes()).not.toContain('bg-primary')
  })
})
