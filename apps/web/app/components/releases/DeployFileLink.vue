<script setup lang="ts">
import type { DeployFileVersion } from '@kitman/core'

/** A deploy file as it is at a tag, linked to the forge where Kitman knows its page. */
const props = defineProps<{ readonly path: string; readonly version: DeployFileVersion; readonly prefix: string }>()

const words = computed(() => `${props.prefix}, at ${props.version.tag}`)
</script>

<template>
  <ULink
    v-if="version.status === 'read' && version.url"
    :to="version.url"
    target="_blank"
    class="text-primary underline underline-offset-2 [overflow-wrap:anywhere]"
    :aria-label="`${path}: ${words}, on the forge`"
  >
    {{ words }}
  </ULink>
  <span v-else class="text-muted [overflow-wrap:anywhere]">
    {{ words }}:
    <span v-if="version.status === 'read'" class="font-mono">{{ version.hash.slice(0, 12) }}</span>
    <template v-else>{{ version.status === 'absent' ? 'no such file' : `could not be read, ${version.reason}` }}</template>
  </span>
</template>
