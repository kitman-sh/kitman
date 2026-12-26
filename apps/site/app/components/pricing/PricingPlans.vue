<template>
  <section class="plans clip">
    <div class="wrap">
      <SiteHeader />
      <h1 class="display">Free to a<br />good home<BallDot /></h1>
      <HomeCards class="cards" />
    </div>
  </section>
</template>

<style scoped>
.plans {
  background: var(--mint);
}

h1 {
  margin-top: 26px;
  font-size: clamp(64px, 10vw, 142px);
  line-height: 0.86;
  letter-spacing: -0.048em;
}

.cards {
  padding-block: 44px clamp(52px, 7vw, 92px);
}
</style>
