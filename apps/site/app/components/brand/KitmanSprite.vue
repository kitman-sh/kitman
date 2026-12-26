<script setup lang="ts">
import { dogParts, mark, markSmall, word } from '~/brand/dog'
</script>

<template>
  <!-- Every Kitman on the page draws these, so its outlines are in the page once. -->
  <svg width="0" height="0" class="sprite" aria-hidden="true">
    <defs>
      <path v-for="(outline, part) in dogParts" :id="`k-${part}`" :key="part" :d="outline" />
      <path id="k-mark" :d="mark" fill-rule="evenodd" />
      <path id="k-mark-small" :d="markSmall" fill-rule="evenodd" />
      <path id="k-word" :d="word" />
    </defs>
  </svg>
</template>

<style scoped>
.sprite {
  position: absolute;
}
</style>
