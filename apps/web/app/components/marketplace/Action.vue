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
  readonly workspaceId?: string
  /** The installed npm Kit, whose Loops its Remove names. */
  readonly kit?: { readonly name: string; readonly version: string }
}>()

defineEmits<{ add: []; control: [KitControl] }>()

const removing = ref(false)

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
  <div class="kitman-marketplace-action">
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
        <template v-for="control in action.controls" :key="control.action">
          <CommonConfirmAction
            v-if="control.action === 'remove'"
            :label="control.label"
            :aria-label="control.name"
            :confirm-label="kitRemovalConsequence(control.name, loops)"
            color="neutral"
            :loading="adding"
            @open="removing = true"
            @confirm="$emit('control', control)"
          />
          <UButton
            v-else
            :label="control.label"
            :aria-label="control.name"
            size="xs"
            color="neutral"
            variant="ghost"
            :loading="adding"
            @click="$emit('control', control)"
          />
        </template>
      </div>
    </template>
    <UBadge v-else :label="action.label" icon="i-lucide-check" color="success" variant="soft" />
  </div>
</template>
