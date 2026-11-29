import { config } from '@vue/test-utils'
import { defineComponent } from 'vue'

// Mounted components have no UApp around them, so a tooltip has no TooltipProvider.
const TooltipTrigger = defineComponent({
  setup:
    (_, { slots }) =>
    () =>
      slots.default?.()
})

config.global.stubs = { ...config.global.stubs, Tooltip: TooltipTrigger, UTooltip: TooltipTrigger }
