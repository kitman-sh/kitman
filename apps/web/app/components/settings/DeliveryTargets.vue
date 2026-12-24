<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'

/** Where delivery lands: the Workspace's default and the selected Team's own; a Project sets its own on its page. */
defineProps<{ workspaceId: string; teamId?: string; workspaceAdmin: boolean }>()
</script>

<template>
  <section class="kitman-settings-section" aria-labelledby="delivery-target-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="delivery-target-heading">Where delivery lands</h2>
        <p>
          On the Task's, Milestone's or {{ missionCopy.noun }}'s target branch, else the default branch, or on an epic branch: each sub-task's ChangeRequest targets its epic's branch, and the
          epic's ChangeRequest goes to the default branch, and on to Release, once every sub-task is done. A {{ missionCopy.noun }}
          inherits its Team's choice, and a Team the Workspace's; a Build, Review, Conductor or Release Run can still
          override it for itself: its own default branch target ships a hotfix to the default branch.
        </p>
      </div>
    </div>
    <div class="space-y-4">
      <SettingsDeliveryTargetSelect
        layer="workspace"
        :workspace-id="workspaceId"
        label="Workspace default"
        :can-change="workspaceAdmin"
      />
      <SettingsDeliveryTargetSelect
        v-if="teamId"
        :key="teamId"
        layer="team"
        :workspace-id="workspaceId"
        :team-id="teamId"
        label="This Team"
        :can-change="true"
      />
      <p v-if="!workspaceAdmin" class="kitman-settings-note">Only admins can change the Workspace default.</p>
    </div>
  </section>
</template>
