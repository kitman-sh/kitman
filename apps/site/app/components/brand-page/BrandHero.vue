<script setup lang="ts">
const chapters = [
  { to: '#logo', text: 'Logo' },
  { to: '#colour', text: 'Colour' },
  { to: '#type', text: 'Type' },
  { to: '#dog', text: 'Dog' },
  { to: '#motion', text: 'Motion' },
  { to: '#voice', text: 'Voice' }
] as const

const throws = ref(0)
</script>

<template>
  <section class="clip">
    <div class="wrap">
      <SiteHeader />
      <h1 class="sr-only">The Kitman brand</h1>
      <div class="logo" :class="throws === 0 ? 'build' : 'toss'">
        <KitmanWordmark :key="throws" :height="240" />
        <button type="button" @click="throws += 1"><span class="sr-only">Throw the ball</span></button>
      </div>
      <div class="lead">
        <p class="says">Press the ball.</p>
        <a href="/brand/kitman-brand.zip" download class="button">Download it all</a>
      </div>
      <nav aria-label="On this page">
        <a v-for="chapter in chapters" :key="chapter.to" :href="chapter.to">{{ chapter.text }}</a>
      </nav>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--mint);
}

.wrap {
  padding-bottom: clamp(28px, 4vw, 48px);
}

.logo {
  position: relative;
  max-width: 1060px;
  margin: clamp(84px, 11vw, 150px) auto clamp(48px, 7vw, 92px);
}

.wordmark {
  width: 100%;
  height: auto;
}

/* Over the dot of the i. */
button {
  position: absolute;
  top: 13.6%;
  left: 26.46%;
  width: max(44px, 7%);
  aspect-ratio: 1;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: none;
  transform: translate(-50%, -50%);
}

.lead {
  align-items: center;
}

nav {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: clamp(30px, 4vw, 48px);
}

nav a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding-inline: 20px;
  border-radius: 14px;
  background: var(--white);
  color: var(--ink);
  font-weight: 600;
  text-decoration: none;
}

nav a:hover {
  background: var(--butter);
}

.logo :deep(use:first-child) {
  transform-origin: 32px 58px;
}

.logo :deep(.wordmark-ball) {
  transform-origin: 70.6px 18px;
}

.build :deep(use:first-child) {
  animation: arrive 0.95s cubic-bezier(0.4, 0, 0.6, 1);
}

.build :deep(use:nth-child(2)) {
  transform-origin: 150px 58px;
  animation: rise 0.55s cubic-bezier(0.3, 1.7, 0.5, 1) 0.6s backwards;
}

.build :deep(.wordmark-ball) {
  animation: drop 1.1s 1s backwards;
}

.toss :deep(use:first-child) {
  transform-origin: 14px 58px;
  animation: nudge 1.1s;
}

.toss :deep(.wordmark-ball) {
  animation: toss 1.1s;
}

@keyframes arrive {
  0% {
    transform: translateX(-330px);
  }

  18% {
    transform: translate(-220px, -22px) rotate(-7deg);
  }

  34% {
    transform: translateX(-120px) scale(1.12, 0.86);
  }

  58% {
    transform: translate(-50px, -24px) rotate(-7deg);
  }

  80% {
    transform: scale(1.14, 0.84);
  }

  90% {
    transform: scale(0.97, 1.04);
  }
}

@keyframes rise {
  from {
    opacity: 0;
    transform: translateY(40px) scaleY(0.2);
  }
}

@keyframes drop {
  0% {
    transform: translateY(-120px);
  }

  36% {
    transform: scale(1.2, 0.8);
  }

  58% {
    transform: translateY(-24px);
  }

  74% {
    transform: scale(1.12, 0.88);
  }

  87% {
    transform: translateY(-7px);
  }
}

@keyframes toss {
  12% {
    transform: translateY(-3px);
  }

  46% {
    transform: translateY(-34px);
  }

  78% {
    transform: scale(1.2, 0.8);
  }

  88% {
    transform: translateY(-8px);
  }
}

@keyframes nudge {
  10% {
    transform: rotate(4deg) scale(1.04, 0.94);
  }

  24% {
    transform: rotate(-9deg) translateY(-3px);
  }

  52% {
    transform: rotate(-6deg);
  }

  78% {
    transform: rotate(3deg);
  }
}
</style>
