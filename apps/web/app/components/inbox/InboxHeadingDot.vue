<script setup lang="ts">
/** The full stop after "Inbox" is the ball while something in it is unread. */
const props = defineProps<{ workspaceId: string; userId: string }>()

const unread = useUnreadCount(
  () => props.workspaceId,
  () => props.userId
)
</script>

<template>
  <BallDot v-if="unread > 0" />
</template>
