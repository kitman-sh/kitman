<script setup lang="ts">
import type { LaunchFormField } from '~/utils/run-launch-form'

defineProps<{ outcome?: string | undefined }>()

const fields = defineModel<LaunchFormField[]>('fields', { required: true })
</script>

<template>
  <fieldset v-if="fields.length" class="space-y-3">
    <legend class="text-sm font-semibold text-highlighted">Loop Input</legend>
    <p v-if="outcome" class="text-sm text-muted">Outcome: {{ outcome }}</p>
    <UFormField v-for="field in fields" :key="field.name" :label="field.name" :description="field.description" :required="field.required">
      <USelect
        v-if="field.type === 'boolean'"
        v-model="field.value"
        :items="[{ label: 'Not set', value: '' }, { label: 'true', value: 'true' }, { label: 'false', value: 'false' }]"
        class="w-full"
      />
      <UTextarea v-else-if="field.type === 'json'" v-model="field.value" class="w-full" :rows="2" placeholder="JSON" />
      <UInput v-else v-model="field.value" class="w-full" :type="field.type === 'number' ? 'number' : 'text'" />
    </UFormField>
  </fieldset>
</template>
