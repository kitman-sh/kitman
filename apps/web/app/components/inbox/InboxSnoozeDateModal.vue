<script setup lang="ts">
import { pickedSnooze, snoozePickDefault } from '~/utils/inbox-view'

const emit = defineEmits<{ snooze: [until: string] }>()

const open = defineModel<boolean>('open', { default: false })

const picked = ref(snoozePickDefault(new Date()))

const problems = { missing: 'Pick a date and time.', gone: 'Pick a time that is still to come.' } as const

const problem = ref<keyof typeof problems>()

watch(open, opened => {
  if (!opened) return

  picked.value = snoozePickDefault(new Date())
  problem.value = undefined
})

const confirm = () => {
  const until = pickedSnooze(picked.value, new Date())

  if (until === 'missing' || until === 'gone') {
    problem.value = until

    return
  }

  emit('snooze', until.toISOString())
  open.value = false
}
</script>

<template>
  <UModal v-model:open="open" title="Snooze until">
    <template #body>
      <form id="snooze-date-form" @submit.prevent="confirm">
        <UFormField
          label="Date and time"
          name="snooze-until"
          :error="problem === undefined ? undefined : problems[problem]"
          required
        >
          <UInput
            v-model="picked"
            name="snooze-until"
            type="datetime-local"
            class="w-full"
            @update:model-value="problem = undefined"
          />
        </UFormField>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton label="Cancel" color="neutral" variant="ghost" @click="open = false" />
        <UButton type="submit" form="snooze-date-form" label="Snooze" icon="i-lucide-alarm-clock" />
      </div>
    </template>
  </UModal>
</template>
