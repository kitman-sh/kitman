<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import TaskMoveModal from '~/components/tasks/TaskMoveModal.vue'
import TaskSearchPicker from '~/components/tasks/TaskSearchPicker.vue'
import { snoozePresets } from '~/utils/inbox-view'
import { readValue, readView } from '~/utils/kitman-atoms'
import { teamAtom } from '~/utils/team-atoms'
import { acceptStates, whyHere, type TriageAction } from '~/utils/triage-view'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

const emit = defineEmits<{ acted: [action: TriageAction] }>()

const acceptOpen = defineModel<boolean>('acceptOpen', { default: false })

const declineOpen = defineModel<boolean>('declineOpen', { default: false })

const duplicateOpen = defineModel<boolean>('duplicateOpen', { default: false })

const snoozeOpen = defineModel<boolean>('snoozeOpen', { default: false })

const moveOpen = defineModel<boolean>('moveOpen', { default: false })

const { act, unsnooze } = useTriage()

const acceptVariant = useMainActionVariant()

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.task.team.id))

const states = computed(() => readValue(readView(team.value))?.states ?? [])

const defaultStateId = computed(() => readValue(readView(team.value))?.defaultStateId)

const canDecline = computed(() => states.value.some(state => state.category === 'canceled'))

const snoozedUntil = computed(() => {
  const until = props.task.snoozedUntil

  return until !== undefined && new Date(until) > new Date() ? until : undefined
})

const pending = ref(false)

const run = async (action: TriageAction) => {
  pending.value = true

  const done = await act(props.task, action)

  pending.value = false

  if (done) emit('acted', action)
}

const acceptItems = computed(() => [
  acceptStates(states.value, defaultStateId.value ?? '').map(state => ({
    label: state.id === defaultStateId.value ? `${state.name} (default)` : state.name,
    onSelect: () => run({ kind: 'accept', stateId: state.id })
  }))
])

const reason = ref('')

const decline = async () => {
  declineOpen.value = false
  await run({ kind: 'decline', ...(reason.value.trim() === '' ? undefined : { reason: reason.value.trim() }) })
  reason.value = ''
}

const snoozeItems = computed(() => [
  snoozePresets(new Date()).map(preset => ({
    label: preset.label,
    onSelect: () => run({ kind: 'snooze', until: preset.until.toISOString() })
  }))
])
</script>

<template>
  <section class="kitman-triage-bar" aria-label="Triage">
    <p class="kitman-triage-why">
      <UIcon name="i-lucide-inbox" class="size-4 shrink-0" aria-hidden="true" />
      <span><strong>Why it’s here:</strong> {{ whyHere(task) }}</span>
      <span v-if="snoozedUntil" class="text-muted">
        · Snoozed until <CommonTimestamp :at="snoozedUntil" />
      </span>
    </p>
    <div class="kitman-triage-actions">
      <UDropdownMenu v-model:open="acceptOpen" :items="acceptItems">
        <CommonShortcutTip text="Accept" :keys="['1']">
          <UButton icon="i-lucide-check" label="Accept" size="sm" :variant="acceptVariant" :loading="pending" />
        </CommonShortcutTip>
      </UDropdownMenu>
      <UPopover v-if="canDecline" v-model:open="declineOpen">
        <CommonShortcutTip text="Decline" :keys="['2']">
          <UButton icon="i-lucide-x" label="Decline" size="sm" color="neutral" variant="outline" />
        </CommonShortcutTip>
        <template #content>
          <form class="w-72 space-y-2 p-3" @submit.prevent="decline">
            <UFormField label="Reason" name="decline-reason" hint="Optional">
              <UTextarea
                v-model="reason"
                autofocus
                :rows="3"
                class="w-full"
                placeholder="The creator reads this"
                @keydown.enter.ctrl.prevent="decline"
                @keydown.enter.meta.prevent="decline"
              />
            </UFormField>
            <UButton type="submit" label="Decline" color="error" block />
          </form>
        </template>
      </UPopover>
      <div class="kitman-triage-duplicate">
        <CommonShortcutTip text="Duplicate of…" :keys="['3']">
          <TaskSearchPicker
            v-model:open="duplicateOpen"
            :workspace-id="workspaceId"
            :exclude="[task.id]"
            label="Duplicate of…"
            icon="i-lucide-copy"
            search-placeholder="Find the Task it duplicates"
            @choose="found => run({ kind: 'duplicate', canonicalTaskId: found.id })"
          />
        </CommonShortcutTip>
      </div>
      <CommonShortcutTip text="Move to Team…" :keys="['m']">
        <UButton
          icon="i-lucide-arrow-right-left"
          label="Move to Team…"
          size="sm"
          color="neutral"
          variant="ghost"
          @click="moveOpen = true"
        />
      </CommonShortcutTip>
      <UButton
        v-if="snoozedUntil"
        icon="i-lucide-alarm-clock-off"
        label="Unsnooze"
        size="sm"
        color="neutral"
        variant="ghost"
        @click="unsnooze(task)"
      />
      <UDropdownMenu v-else v-model:open="snoozeOpen" :items="snoozeItems">
        <CommonShortcutTip text="Snooze" :keys="['h']">
          <UButton icon="i-lucide-alarm-clock" label="Snooze" size="sm" color="neutral" variant="ghost" />
        </CommonShortcutTip>
      </UDropdownMenu>
    </div>
    <TaskMoveModal v-model:open="moveOpen" :workspace-id="workspaceId" :task="task" />
  </section>
</template>
