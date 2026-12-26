<script setup lang="ts">
/** The tricks that fly out, and where each hangs over the box, in % of the scene. */
const tricks = [
  { text: 'Fetch', left: 9, top: 25 },
  { text: 'Dig', left: 24, top: 11 },
  { text: 'Groom', left: 50, top: 4 },
  { text: 'Sniff', left: 76, top: 11 },
  { text: 'Guard', left: 91, top: 25 }
] as const

const open = ref(true)
</script>

<template>
  <section class="hero">
    <div class="wrap">
      <SiteHeader />
      <div class="two">
        <div class="words">
          <h1 class="display">A box of tricks<BallDot /></h1>
          <p>A Kit packs Loops, agents and skills. Add one, and the whole team knows them.</p>
        </div>
        <button
          type="button"
          :class="['box', { open }]"
          :aria-expanded="open"
          :aria-label="open ? 'Close the box' : 'Open the box'"
          @click="open = !open"
        >
          <span class="jack"><KitmanDog :class="{ 'wag blink': open }" ground="var(--butter)" ball="var(--ball)" /></span>
          <span
            v-for="(trick, index) in tricks"
            :key="trick.text"
            class="trick"
            :style="{ left: `${trick.left}%`, top: `${trick.top}%`, '--late': `${60 + index * 50}ms` }"
          >
            <span>{{ trick.text }}</span>
          </span>
          <svg viewBox="0 0 500 260" aria-hidden="true">
            <path class="flap left" d="M96 34h152v30H96z" fill="var(--ground)" />
            <path class="flap right" d="M252 34h152v30H252z" fill="#4cc79b" />
            <path d="M88 56h324v190a12 12 0 0 1-12 12H100a12 12 0 0 1-12-12z" fill="var(--mint)" />
            <path d="M226 56h48v86l-12-10-12 10-12-10-12 10z" fill="var(--butter)" />
            <rect x="112" y="176" width="122" height="56" rx="10" fill="var(--white)" />
            <text x="173" y="213" text-anchor="middle">Kit</text>
            <path class="up" d="M336 226v-34m-13 13l13-13 13 13M376 226v-34m-13 13l13-13 13 13" />
          </svg>
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hero {
  position: relative;
  overflow: hidden;
  background: var(--butter);
}

.hero::after {
  position: absolute;
  inset: auto 0 0;
  height: 64px;
  background: var(--butter-ground);
  content: '';
}

.wrap {
  position: relative;
  z-index: 1;
}

.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(440px, 100%), 1fr));
  gap: 20px clamp(24px, 4vw, 60px);
  align-items: end;
  padding-top: 26px;
}

.words {
  padding-bottom: clamp(0px, 8vw, 116px);
}

h1 {
  font-size: clamp(64px, 9vw, 128px);
  line-height: 0.88;
  letter-spacing: -0.048em;
}

.words p {
  max-width: 22em;
  margin-top: 28px;
  font-size: clamp(19px, 1.7vw, 22px);
  font-weight: 500;
  line-height: 1.4;
  text-wrap: pretty;
}

.box {
  position: relative;
  display: block;
  container-type: inline-size;
  width: min(500px, 100%);
  aspect-ratio: 1;
  margin: 0 auto;
  padding: 0;
  border: 0;
  background: none;
}

.jack {
  position: absolute;
  top: 21%;
  left: 23%;
  width: 53%;
  transform: translateY(102%);
  transition: transform 0.62s cubic-bezier(0.3, 1.5, 0.45, 1);
}

/* It can't resist a peek. */
.box:hover .jack {
  transform: translateY(74%);
}

.open .jack,
.open:hover .jack {
  transform: none;
  animation: up 0.8s cubic-bezier(0.3, 1.5, 0.45, 1) 0.15s backwards;
}

@keyframes up {
  from {
    transform: translateY(102%);
  }
}

.trick {
  position: absolute;
  transform: translateX(-50%);
}

.trick span {
  display: block;
  padding: clamp(6px, 2.1cqw, 11px) clamp(10px, 3.6cqw, 19px);
  border-radius: 16px;
  background: var(--white);
  font-family: var(--display);
  font-size: clamp(16px, 4.4cqw, 22px);
  font-weight: 800;
  letter-spacing: -0.015em;
  transform: scale(0);
  transition: transform 0.3s cubic-bezier(0.4, 0, 0.8, 0.4);
}

.open .trick span {
  transform: none;
  transition: transform 0.42s cubic-bezier(0.3, 1.8, 0.5, 1) var(--late);
  animation: out 0.5s cubic-bezier(0.3, 1.8, 0.5, 1) calc(var(--late) + 0.35s) backwards;
}

@keyframes out {
  from {
    transform: translateY(160px) scale(0);
  }
}

svg:not(.dog) {
  position: absolute;
  bottom: 4%;
  left: 0;
  width: 100%;
  overflow: visible;
}

.flap {
  transition: transform 0.45s cubic-bezier(0.3, 1.5, 0.5, 1);
}

.left {
  transform-origin: 96px 62px;
}

.right {
  transform-origin: 404px 62px;
}

.box:hover .left {
  transform: rotate(-16deg);
}

.box:hover .right {
  transform: rotate(16deg);
}

.open .left,
.open:hover .left {
  transform: rotate(-132deg);
}

.open .right,
.open:hover .right {
  transform: rotate(132deg);
}

text {
  fill: var(--ink);
  font: 700 25px var(--code);
}

.up {
  fill: none;
  stroke: var(--ink);
  stroke-width: 5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
