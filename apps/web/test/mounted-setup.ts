import { config } from '@vue/test-utils'
import { vi } from 'vitest'
import { defineComponent } from 'vue'

// Mounted components have no UApp around them, so a tooltip has no TooltipProvider.
const TooltipTrigger = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      slots.default?.()
})

config.global.stubs = { ...config.global.stubs, Tooltip: TooltipTrigger, UTooltip: TooltipTrigger }

const { waitFor } = vi

// A loaded Runner can hold a test still for longer than the second Vitest waits by default.
vi.waitFor = (callback, options = { timeout: 10_000 }) => waitFor(callback, options)
