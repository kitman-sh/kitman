<script setup lang="ts">
const {
  title,
  says,
  status = ''
} = defineProps<{ readonly title: string; readonly says: string; readonly status?: string }>()
</script>

<template>
  <section class="clip">
    <div class="wrap">
      <SiteHeader />
      <div class="row">
        <div class="words">
          <h1 class="display">{{ title }}<BallDot /></h1>
          <p class="says">{{ says }}</p>
          <p v-if="status" class="status">{{ status }}</p>
        </div>
        <div class="art" aria-hidden="true"><slot /></div>
      </div>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--mint);
}

.row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 20px 40px;
}

.words {
  display: grid;
  flex: 1 1 480px;
  gap: clamp(18px, 2.4vw, 26px);
  justify-items: start;
  padding-block: clamp(30px, 5vw, 68px) clamp(24px, 5vw, 72px);
}

h1 {
  font-size: clamp(50px, 8vw, 110px);
}

.says {
  max-width: 22em;
}

.status {
  padding: 8px 16px;
  border-radius: 12px;
  background: var(--butter);
  font-weight: 600;
}

.art {
  margin-left: auto;
}
</style>
