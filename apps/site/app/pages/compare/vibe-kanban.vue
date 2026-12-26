<script setup lang="ts">
import { leaveVibe, stayWithVibe } from '#shared/compare'

usePage({
  title: 'Moving from Vibe Kanban',
  description: 'The hosted boards are gone. The app lives on. When to stay, when to move to Kitman, and how, in six steps.'
})
</script>

<template>
  <div>
    <CompareTop
      title="Moving from Vibe Kanban"
      says="Its hosted boards are gone. The app lives on. Here’s when to stay, and how to move if you’d like."
    >
      <CompareBoard />
    </CompareTop>
    <CompareStory />
    <ComparePicks their-title="Stay if" :theirs="stayWithVibe" our-title="Come over if" :ours="leaveVibe" />
    <CompareWords />
    <CompareSteps />
    <CompareClose />
  </div>
</template>
