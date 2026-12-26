<template>
  <section class="clip">
    <div class="wrap">
      <div class="words">
        <h2 class="display">Now you throw<BallDot /></h2>
        <p class="says">Six steps to a merged pull request. Bring a repository.</p>
        <div class="actions">
          <NuxtLink to="/docs/start/first-fetch" class="button">Your first fetch</NuxtLink>
          <NuxtLink to="/docs/loops" class="button button-white">All its tricks</NuxtLink>
        </div>
      </div>
      <KitmanDog class="wag blink" ground="var(--butter)" ball="var(--ball)" />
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
  padding-top: clamp(56px, 8vw, 104px);
}

.words {
  display: grid;
  gap: 24px;
  justify-items: start;
  padding-bottom: clamp(20px, 7vw, 92px);
}

h2 {
  font-size: clamp(50px, 8.4vw, 116px);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.dog {
  width: clamp(210px, 26vw, 340px);
  margin-bottom: -5px;
  margin-left: auto;
}
</style>
