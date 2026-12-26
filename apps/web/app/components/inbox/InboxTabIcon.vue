<script setup lang="ts">
/** The browser tab's Kitman: the ball is in its mouth while the Inbox has something unread. */
const props = defineProps<{ workspaceId: string; userId: string }>()

const unread = useUnreadCount(
  () => props.workspaceId,
  () => props.userId
)

useHead({
  link: [
    {
      key: 'icon',
      rel: 'icon',
      type: 'image/svg+xml',
      href: () => (unread.value > 0 ? '/favicon-needs-you.svg' : '/favicon.svg')
    }
  ]
})
</script>

<template><!-- Only the tab changes. --></template>
