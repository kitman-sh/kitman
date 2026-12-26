import { mountSuspended } from '@nuxt/test-utils/runtime'
import { describe, expect, test } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { useMarkdownRendered } from '~/composables/use-markdown-rendered'
import MarkdownText from './MarkdownText.vue'

describe('MarkdownText', () => {
  test('shows an image as its alt text instead of loading it', async () => {
    const wrapper = await mountSuspended(MarkdownText, {
      props: { text: 'See ![the pixel](https://evil.example/pixel.png?leak=secret) here.' }
    })

    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.html()).not.toContain('evil.example')
    expect(wrapper.text()).toContain('See the pixel here.')
  })

  test('links a page of the app at the path the app is served at, and other sites as written', async () => {
    const app = useRuntimeConfig().app
    const { baseURL } = app
    app.baseURL = '/app/'

    try {
      const wrapper = await mountSuspended(MarkdownText, {
        props: { text: 'See [the Task](/work/tasks/PLA-1) and [the forge](https://forge.example/1).' }
      })

      expect(wrapper.findAll('a').map(link => link.attributes('href'))).toEqual([
        '/app/work/tasks/PLA-1',
        'https://forge.example/1'
      ])
    } finally {
      app.baseURL = baseURL
    }
  })

  test('lets a parent wait until markdown added after mount has rendered', async () => {
    const texts = ref(['## First'])
    let rendered = async () => {}

    const Log = defineComponent({
      setup() {
        rendered = useMarkdownRendered()

        return () =>
          h(
            'div',
            texts.value.map(text => h(MarkdownText, { key: text, text }))
          )
      }
    })

    const wrapper = await mountSuspended(Log)
    await rendered()
    texts.value = [...texts.value, '## Second']
    await rendered()

    expect(wrapper.findAll('h2').map(heading => heading.text())).toEqual(['First', 'Second'])
  })
})
