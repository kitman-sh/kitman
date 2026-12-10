<script setup lang="ts">
import type { MissionProposalDiff } from '@kitman-sh/sdk/effect'

defineProps<{ mission: MissionProposalDiff; teamName?: string }>()
</script>

<template>
  <dl class="grid gap-2 text-sm" data-testid="mission-proposal-scope">
    <div>
      <dt class="font-medium">In scope</dt>
      <dd>
        <ul class="list-disc ps-5">
          <li v-for="item in mission.scope.in" :key="item">{{ item }}</li>
        </ul>
      </dd>
    </div>
    <div v-if="mission.scope.out.length > 0">
      <dt class="font-medium">Out of scope</dt>
      <dd>
        <ul class="list-disc ps-5">
          <li v-for="item in mission.scope.out" :key="item">{{ item }}</li>
        </ul>
      </dd>
    </div>
    <div>
      <dt class="font-medium">Why</dt>
      <dd class="text-muted">{{ mission.rationale }}</dd>
    </div>
    <div>
      <dt class="font-medium">Team</dt>
      <dd class="text-muted">{{ teamName ?? mission.teamId }}</dd>
    </div>
  </dl>
</template>
