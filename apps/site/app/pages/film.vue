<script setup lang="ts">
usePage({
  title: 'The Kitman film',
  description: 'Forty-one seconds: a backlog, a ball, and a dog that brings back a pull request.'
})

const film = useTemplateRef('film')
</script>

<template>
  <div>
    <section class="top">
      <div class="wrap">
        <SiteHeader />
        <h1 class="display">Forty-one seconds of fetch<BallDot /></h1>
        <FilmPlayer ref="film" />
      </div>
      <div class="grass" aria-hidden="true" />
    </section>
    <FilmStory @pick="at => film?.playFrom(at)" />
    <FilmClose />
  </div>
</template>

<style scoped>
.top {
  position: relative;
  background: var(--mint);
}

h1 {
  margin-block: clamp(20px, 3vw, 36px) clamp(26px, 3.4vw, 44px);
  font-size: clamp(44px, 6.9vw, 92px);
}

/* The screen stands on the grass. */
.grass {
  position: absolute;
  inset: auto 0 0;
  height: clamp(90px, 14vw, 200px);
  background: var(--ground);
}

.wrap {
  position: relative;
  z-index: 1;
  padding-bottom: clamp(36px, 5vw, 72px);
}
</style>
