<template>
  <section class="clip">
    <div class="wrap">
      <div>
        <h2 class="display headline">Give it one task<BallDot /></h2>
        <p class="says">A small one. See what comes back.</p>
        <div class="actions">
          <NuxtLink to="/docs/start/first-fetch" class="button">Your first fetch</NuxtLink>
          <NuxtLink to="/pricing" class="button button-white">Pick a home</NuxtLink>
        </div>
      </div>
      <KitmanDog class="wag blink" ground="var(--butter)" />
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--butter);
}

.wrap {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 40px;
  padding-top: clamp(52px, 8vw, 104px);
}

.wrap > div {
  display: grid;
  gap: 22px;
  padding-bottom: clamp(10px, 6vw, 80px);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.dog {
  width: clamp(190px, 24vw, 310px);
  margin-bottom: -5px;
  margin-left: auto;
}
</style>
