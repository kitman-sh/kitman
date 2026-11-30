<script setup lang="ts">
import type { ButtonProps } from '@nuxt/ui'

const props = withDefaults(
  defineProps<{
    readonly label: string
    readonly confirmLabel: string
    readonly ariaLabel?: string
    readonly warning?: string
    readonly note?: string
    readonly icon?: string
    readonly size?: ButtonProps['size']
    readonly color?: ButtonProps['color']
    readonly variant?: ButtonProps['variant']
    readonly loading?: boolean
    readonly disabled?: boolean
    readonly disabledReason?: string
  }>(),
  {
    ariaLabel: undefined,
    warning: undefined,
    note: undefined,
    icon: undefined,
    size: 'xs',
    color: 'error',
    variant: 'ghost',
    disabledReason: undefined
  }
)

const emit = defineEmits<{ open: []; confirm: [] }>()

const confirming = ref(false)

const root = useTemplateRef<HTMLElement>('root')

/** Set until focus is back on the trigger, which stays disabled while the confirmed request is loading. */
const returningFocus = ref(false)

const focusTrigger = () =>
  nextTick(() => {
    const trigger = root.value?.querySelector<HTMLButtonElement>('[data-confirm-trigger]')

    if (trigger === null || trigger === undefined || trigger.disabled) return

    trigger.focus()
    returningFocus.value = false
  })

const close = () => {
  confirming.value = false
  returningFocus.value = true

  return focusTrigger()
}

watch(
  () => props.loading || props.disabled,
  blocked => {
    if (blocked || !returningFocus.value) return

    // Focus moved on while it waited, so leave it there.
    if (document.activeElement !== null && document.activeElement !== document.body) {
      returningFocus.value = false

      return
    }

    void focusTrigger()
  }
)

const open = () => {
  confirming.value = true
  returningFocus.value = false
  emit('open')
}

const confirm = () => {
  emit('confirm')

  return close()
}
</script>

<template>
  <span ref="root" class="inline-flex">
    <CommonConfirmPrompt
      v-if="confirming"
      :confirm-label="confirmLabel"
      :warning="warning"
      :note="note"
      :size="size"
      :loading="loading"
      :disabled="disabled"
      :disabled-reason="disabledReason"
      @confirm="confirm"
      @keep="close"
    >
      <slot />
    </CommonConfirmPrompt>
    <UButton
      v-else
      :size="size"
      :color="color"
      :variant="variant"
      :icon="icon"
      :label="label"
      :aria-label="ariaLabel"
      :loading="loading"
      :disabled="disabled"
      :title="disabled ? disabledReason : undefined"
      data-confirm-trigger
      @click="open"
    />
  </span>
</template>
