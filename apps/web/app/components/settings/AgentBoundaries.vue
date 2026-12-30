<script setup lang="ts">
defineProps<{
  readonly workspaceId: string
  readonly teamId?: string
  readonly workspaceAdmin: boolean
}>()
</script>

<template>
  <p class="text-sm text-muted">
    A repository's checks, commands, standing constraints and network hosts come from its
    <code>kitman.config.ts</code> and conventional tasks, reviewed and merged with its code.
  </p>
  <SettingsPolicies :workspace-id="workspaceId" :team-id="teamId" :workspace-admin="workspaceAdmin" />
  <SettingsNetworkHosts :workspace-id="workspaceId" :team-id="teamId" :workspace-admin="workspaceAdmin" />
</template>
