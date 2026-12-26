<script setup lang="ts">
import NavCount from '~/components/shell/NavCount.vue'

const props = defineProps<{ workspaceId: string; userId: string }>()

const unread = useUnreadCount(
  () => props.workspaceId,
  () => props.userId
)
</script>

<template>
  <NavCount :count="unread" noun="unread" ball />
</template>
