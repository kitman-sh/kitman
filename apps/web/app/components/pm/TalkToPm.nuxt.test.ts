import { mountSuspended } from '@nuxt/test-utils/runtime'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, test, vi } from 'vitest'
import TalkToPm from './TalkToPm.vue'

const openDialog = async (props: { readonly kind: 'vision' | 'mission'; readonly id: string }) => {
  const wrapper = await mountSuspended(TalkToPm, { props: { workspaceId: 'ws-1', ...props }, attachTo: document.body })

  await wrapper.get('button').trigger('click')
  await flushPromises()

  const dialog = document.body.querySelector('[role="dialog"]')
  const command = dialog?.querySelector<HTMLInputElement>('input[aria-label="kitman pm command"]')

  return { wrapper, dialog, command }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('TalkToPm', () => {
  test('opens a dialog with the exact kitman pm command for the Vision, and copies it', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve())

    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const { wrapper, dialog, command } = await openDialog({ kind: 'vision', id: 'vision-1' })

    expect(dialog?.textContent).toContain('Talk to PM')
    expect(command?.value).toBe('kitman pm vision-1 --workspace ws-1')
    expect(dialog?.textContent).toContain('mission Proposals and shaping')

    const copy = [...(dialog?.querySelectorAll('button') ?? [])].find(button => button.textContent?.includes('Copy'))

    copy?.click()
    await flushPromises()

    expect(writeText).toHaveBeenCalledWith('kitman pm vision-1 --workspace ws-1')
    expect(document.body.textContent).toContain('Command copied.')

    wrapper.unmount()
  })

  test('names the Mission in its command, and no Proposals', async () => {
    const { wrapper, dialog, command } = await openDialog({ kind: 'mission', id: 'mission-1' })

    expect(command?.value).toBe('kitman pm mission-1 --workspace ws-1')
    expect(dialog?.textContent).not.toContain('Proposals')

    wrapper.unmount()
  })
})
