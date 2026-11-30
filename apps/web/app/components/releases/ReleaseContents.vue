<script setup lang="ts">
import type { ReleaseChangeRequest } from '@kitman/core'
import { changeRequestReference, releaseTasks, revertedWords } from '~/utils/releases'

const props = defineProps<{ changeRequests: readonly ReleaseChangeRequest[]; label: string }>()

const tasks = computed(() => releaseTasks(props.changeRequests))
</script>

<template>
  <div class="grid gap-3 text-sm">
    <section v-if="changeRequests.length > 0" :aria-label="`${label}: ChangeRequests`">
      <h4 class="text-label text-(--kitman-ink-faint)">ChangeRequests</h4>
      <ul class="mt-1 grid gap-1">
        <li v-for="changeRequest in changeRequests" :key="changeRequest.id" class="flex flex-wrap items-baseline gap-x-2 min-w-0">
          <ULink :to="changeRequest.url" target="_blank" class="font-mono text-meta">{{ changeRequestReference(changeRequest) }}</ULink>
          <span class="min-w-0 break-words">{{ changeRequest.title }}</span>
          <span class="text-meta text-(--kitman-ink-muted)">into {{ changeRequest.targetBranch }}</span>
          <span v-if="revertedWords(changeRequest)" class="text-meta text-warning" data-reverted>
            {{ revertedWords(changeRequest) }}
          </span>
        </li>
      </ul>
    </section>
    <section v-if="tasks.length > 0" :aria-label="`${label}: Tasks`">
      <h4 class="text-label text-(--kitman-ink-faint)">Tasks</h4>
      <ul class="mt-1 grid gap-1">
        <li v-for="task in tasks" :key="task.id" class="flex flex-wrap items-baseline gap-x-2 min-w-0">
          <NuxtLink :to="`/work/tasks/${encodeURIComponent(task.key)}`" class="font-mono text-meta">{{ task.key }}</NuxtLink>
          <span class="min-w-0 break-words">{{ task.title }}</span>
        </li>
      </ul>
    </section>
  </div>
</template>
