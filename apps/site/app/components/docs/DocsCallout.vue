<script setup lang="ts">
/** `> [!TIP]` and its siblings, by the kind the parser gives as `as`. A plain quote is what you say to your agent. */
const { as = '' } = defineProps<{ readonly as?: string }>()

const warns = computed(() => as === 'warning' || as === 'caution')
</script>

<template>
  <blockquote v-if="as === ''"><slot /></blockquote>
  <aside v-else :class="{ warns }">
    <KitmanDog class="wag-slow blink" :ground="warns ? 'var(--blush)' : 'var(--mint)'" />
    <div><slot /></div>
  </aside>
</template>

<style scoped>
/* A speech bubble. */
blockquote {
  position: relative;
  width: fit-content;
  max-width: 100%;
  margin: 0 0 14px;
  padding: 14px 22px;
  border-radius: 22px 22px 22px 6px;
  background: var(--mint);
  font-family: var(--display);
  font-size: 20px;
  font-weight: 700;
  line-height: 1.3;
}

blockquote::after {
  position: absolute;
  top: calc(100% - 14px);
  left: 0;
  width: 24px;
  height: 28px;
  background: inherit;
  clip-path: path('M0 0h24c0 8-6 18-22 27a1.4 1.4 0 0 1-2-1.6z');
  content: '';
}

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

div > :deep(* + p) {
  margin-top: 8px;
}

@media (max-width: 560px) {
  .dog {
    display: none;
  }
}
</style>
