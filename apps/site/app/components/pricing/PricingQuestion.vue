<script setup lang="ts">
const { question, open = false } = defineProps<{ readonly question: string; readonly open?: boolean }>()
</script>

<template>
  <!-- They share a name, so opening one closes the last. -->
  <details name="pricing" :open="open">
    <summary>{{ question }}<i aria-hidden="true" /></summary>
    <p><slot /></p>
  </details>
</template>

<style scoped>
details {
  border-top: 3px solid var(--ink);
}

summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
  min-height: 76px;
  padding-block: 10px;
  font-family: var(--display);
  font-size: 25px;
  font-weight: 800;
  line-height: 1.12;
  letter-spacing: -0.022em;
  cursor: pointer;
  list-style: none;
}

summary::-webkit-details-marker {
  display: none;
}

i {
  flex: none;
  width: 24px;
  height: 24px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--ball);
  transform: scale(0.7);
  transition: transform 0.32s cubic-bezier(0.3, 1.9, 0.5, 1);
}

summary:hover i {
  transform: scale(1);
}

[open] i {
  transform: scale(1.35);
}

p {
  padding: 0 50px 26px 0;
  font-size: 20px;
  font-weight: 500;
  line-height: 1.42;
  text-wrap: pretty;
}
</style>
