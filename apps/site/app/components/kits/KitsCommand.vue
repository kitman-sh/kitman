<script setup lang="ts">
const { text } = defineProps<{ readonly text: string }>()
</script>

<template>
  <div class="command on-ink">
    <!-- It wraps between words, never at the hyphens of a name that fits. -->
    <code><template v-for="word in text.split(' ')" :key="word"><span>{{ word }}</span>{{ ' ' }}</template></code>
    <CopyButton :text="text" />
  </div>
</template>

<style scoped>
.command {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: auto;
  padding: 16px 10px 10px 18px;
  border-radius: 18px;
  background: var(--ink);
  color: var(--white);
}

code {
  font: 500 14px/1.5 var(--code);
}

span {
  display: inline-block;
  max-width: 100%;
  overflow-wrap: anywhere;
}

.copy {
  align-self: flex-end;
}
</style>
