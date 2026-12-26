<script setup lang="ts">
/** `> [!TIP]` and its siblings. `as` is what the parser calls the kind. */
const { as = 'note' } = defineProps<{ readonly as?: string }>()

const warns = computed(() => as === 'warning' || as === 'caution')
</script>

<template>
  <aside :class="{ warns }">
    <KitmanDog class="wag-slow blink" :ground="warns ? 'var(--blush)' : 'var(--mint)'" />
    <div><slot /></div>
  </aside>
</template>

<style scoped>
aside {
  display: flex;
  align-items: center;
  gap: 18px;
  padding: 18px 24px;
  border-radius: 20px;
  background: var(--mint);
}

.warns {
  background: var(--blush);
}

.dog {
  width: 88px;
}

div {
  display: grid;
  gap: 8px;
}

@media (max-width: 560px) {
  .dog {
    display: none;
  }
}
</style>
