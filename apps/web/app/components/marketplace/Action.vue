<script setup lang="ts">
import { AsyncResult, Atom, useAtomValue } from '@effect/atom-vue'
import type { KitPreview } from '@kitman/core'
import type { KitmanClientError } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  kitPreviewAtom,
  kitRemovalConsequence,
  type KitControl,
  type MarketplaceAction
} from '~/utils/marketplace'

const props = defineProps<{
  readonly action: MarketplaceAction
  readonly adding?: boolean
  readonly detail?: boolean
  readonly disabled?: boolean
  readonly disabledReason?: string
  readonly workspaceId?: string
  readonly itemName: string
  /** The installed npm Kit, whose Loops its Remove names. */
  readonly kit?: { readonly name: string; readonly version: string }
}>()

const emit = defineEmits<{ add: []; control: [KitControl] }>()

const removing = ref(false)

const root = useTemplateRef<HTMLElement>('root')

const inlineControls = computed(() =>
  props.action.state === 'installed' ? props.action.controls.filter(control => control.action !== 'remove') : []
)

const removal = computed(() =>
  props.action.state === 'installed' ? props.action.controls.find(control => control.action === 'remove') : undefined
)

const overflow = computed(() =>
  removal.value === undefined
    ? []
    : [[{ label: removal.value.label, icon: 'i-lucide-trash-2', color: 'error' as const, onSelect: () => (removing.value = true) }]]
)

/** Set until focus is back on the overflow trigger, which stays disabled while the removal is sent. */
const returningFocus = ref(false)

const focusTrigger = () =>
  nextTick(() => {
    const trigger = root.value?.querySelector<HTMLButtonElement>('[data-kit-more]')

    if (trigger === null || trigger === undefined || trigger.disabled) return

    trigger.focus()
    returningFocus.value = false
  })

const closeRemoval = () => {
  removing.value = false
  returningFocus.value = true

  return focusTrigger()
}

watch(
  () => props.adding,
  busy => {
    if (busy || !returningFocus.value) return

    // Focus moved on while it waited, so leave it there.
    if (document.activeElement !== null && document.activeElement !== document.body) {
      returningFocus.value = false

      return
    }

    void focusTrigger()
  }
)

// A prompt opened for one item, or one install scope, never carries over to another.
watch(
  () => [props.itemName, props.action.state, removal.value?.name],
  () => {
    removing.value = false
    returningFocus.value = false
  }
)

const confirmRemoval = (control: KitControl) => {
  emit('control', control)

  return closeRemoval()
}

const unread = Atom.make(AsyncResult.initial<KitPreview, KitmanClientError>(true))

/** Read only once Remove is pressed: every installed Kit has this control. */
const preview = useAtomValue(() =>
  removing.value && props.workspaceId !== undefined && props.kit !== undefined
    ? kitPreviewAtom(props.workspaceId)(props.kit.name)(props.kit.version)
    : unread
)

const loops = computed(() => readValue(readView(preview.value))?.loops.length)
</script>

<template>
  <div ref="root" class="kitman-marketplace-action">
    <template v-if="action.state === 'add'">
      <UButton
        :label="action.label"
        :aria-label="action.name"
        icon="i-lucide-plus"
        size="sm"
        :color="detail ? 'primary' : 'neutral'"
        :variant="detail ? 'solid' : 'outline'"
        :loading="adding"
        :disabled="disabled"
        :title="disabled ? disabledReason : undefined"
        @click="$emit('add')"
      />
      <p v-if="detail" class="text-xs text-muted">{{ action.note }}</p>
    </template>
    <template v-else-if="action.state === 'merge_request_open'">
      <UBadge :label="action.label" icon="i-lucide-git-pull-request" color="warning" variant="soft" />
      <ULink
        v-if="action.link"
        :to="action.link.href"
        target="_blank"
        rel="noopener"
        external
        :aria-label="action.link.name"
        class="kitman-marketplace-link"
      >
        {{ action.link.label }}<UIcon name="i-lucide-external-link" aria-hidden="true" />
      </ULink>
    </template>
    <template v-else-if="action.state === 'installed'">
      <UBadge :label="action.label" icon="i-lucide-package-check" color="success" variant="soft" />
      <p v-if="action.problem" class="text-xs text-error" role="status">{{ action.problem }}</p>
      <p v-if="action.note" class="text-xs text-muted">{{ action.note }}</p>
      <div class="flex flex-wrap gap-1">
        <CommonConfirmPrompt
          v-if="removing && removal"
          :confirm-label="kitRemovalConsequence(removal.name, loops)"
          :loading="adding"
          @confirm="confirmRemoval(removal)"
          @keep="closeRemoval"
        />
        <template v-else>
          <UButton
            v-for="control in inlineControls"
            :key="control.action"
            :label="control.label"
            :aria-label="control.name"
            size="xs"
            color="neutral"
            variant="outline"
            :loading="adding"
            @click="$emit('control', control)"
          />
          <UDropdownMenu v-if="overflow.length > 0" :items="overflow">
            <UButton
              icon="i-lucide-ellipsis"
              size="xs"
              color="neutral"
              variant="outline"
              :loading="adding"
              :aria-label="`Actions for ${itemName}`"
              data-kit-more
            />
          </UDropdownMenu>
        </template>
      </div>
    </template>
    <UBadge v-else :label="action.label" icon="i-lucide-check" color="success" variant="soft" />
  </div>
</template>
