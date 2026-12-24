<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'

/** When Release runs: the Workspace's default and the selected Team's own; a Project sets its own on its page. */
defineProps<{ workspaceId: string; teamId?: string; workspaceAdmin: boolean }>()
</script>

<template>
  <section class="kitman-settings-section" aria-labelledby="release-trigger-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="release-trigger-heading">When Release runs</h2>
        <p>
          On each merge, once a Milestone's Tasks are all done, once a {{ missionCopy.noun }}'s are, once for all the
          merges that wait when no Run is landing work on the default branch any more, or only when a person, a Schedule
          or a Loop starts it. A {{ missionCopy.noun }} inherits its Team's choice, and a Team the Workspace's; a Conductor or Release Run can still override it for itself, as for a
          hotfix. Canceled and duplicate Tasks do not hold a Milestone or {{ missionCopy.noun }} open.
        </p>
      </div>
    </div>
    <div class="space-y-4">
      <SettingsReleaseTriggerSelect
        layer="workspace"
        :workspace-id="workspaceId"
        label="Workspace default"
        :can-change="workspaceAdmin"
      />
      <SettingsReleaseTriggerSelect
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
