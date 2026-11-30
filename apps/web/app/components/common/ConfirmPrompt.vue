<script setup lang="ts">
import type { ButtonProps } from '@nuxt/ui'

withDefaults(
  defineProps<{
    readonly confirmLabel: string
    readonly warning?: string
    readonly note?: string
    readonly size?: ButtonProps['size']
    readonly loading?: boolean
    readonly disabled?: boolean
    readonly disabledReason?: string
  }>(),
  { warning: undefined, note: undefined, size: 'xs', disabledReason: undefined }
)

defineEmits<{ confirm: []; keep: [] }>()

const group = useTemplateRef<HTMLElement>('group')

onMounted(() => group.value?.querySelector<HTMLElement>('[data-confirm-keep]')?.focus())
</script>

<template>
  <span
    ref="group"
    class="inline-flex flex-wrap items-center gap-2"
    role="group"
    :aria-label="confirmLabel"
    @keydown.esc.stop="$emit('keep')"
  >
    <span v-if="warning" class="text-xs text-warning" role="status">{{ warning }}</span>
    <span v-if="note" class="text-xs text-muted">{{ note }}</span>
    <slot />
    <UButton
      :size="size"
      color="error"
      :label="confirmLabel"
      :loading="loading"
      :disabled="disabled"
      :title="disabled ? disabledReason : undefined"
      @click="$emit('confirm')"
    />
    <UButton :size="size" color="neutral" variant="ghost" label="Keep" data-confirm-keep @click="$emit('keep')" />
  </span>
</template>
