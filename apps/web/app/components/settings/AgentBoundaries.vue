<script setup lang="ts">
import type { RepoBinding } from '@kitman/core'

const props = defineProps<{
  readonly workspaceId: string
  readonly teamId?: string
  readonly repoBindings: readonly RepoBinding[]
  readonly workspaceAdmin: boolean
}>()

const repoBindingId = ref('')

watch(
  () => props.repoBindings,
  bindings => {
    if (!bindings.some(binding => binding.id === repoBindingId.value)) repoBindingId.value = bindings[0]?.id ?? ''
  },
  { immediate: true }
)

const repoBinding = computed(() => props.repoBindings.find(binding => binding.id === repoBindingId.value))
</script>

<template>
  <UFormField v-if="repoBindings.length > 1" label="Repository" help="Every section below edits this repository.">
    <USelect
      v-model="repoBindingId"
      :items="repoBindings.map(binding => ({ label: `${binding.owner}/${binding.name}`, value: binding.id }))"
      class="w-full sm:w-80"
    />
  </UFormField>
  <SettingsApprovedVerifications :workspace-id="workspaceId" :repo-binding="repoBinding" />
  <SettingsStandingConstraints :workspace-id="workspaceId" :repo-binding="repoBinding" />
  <SettingsNetworkHosts
    :workspace-id="workspaceId"
    :team-id="teamId"
    :repo-binding="repoBinding"
    :workspace-admin="workspaceAdmin"
  />
</template>
