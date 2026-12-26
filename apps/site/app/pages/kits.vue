<script setup lang="ts">
import type { LoopGroup } from '#shared/loops'

usePage({
  title: 'Kits: a box of tricks',
  description:
    'A Kit packs Loops, agents and skills for Kitman. See what comes with it, add another, or publish your own on npm.'
})

const { data: groups } = await useAsyncData('loops', () => $fetch<readonly LoopGroup[]>('/_loops'))
</script>

<template>
  <div>
    <KitsBox />
    <KitsShelf />
    <KitsPicker v-if="groups" :groups="groups" />
    <KitsMake />
  </div>
</template>
