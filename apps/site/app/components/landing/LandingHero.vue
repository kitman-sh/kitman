<script setup lang="ts">
import { site } from '#shared/site'
import { ideas, trailHeight, useThrow } from '~/composables/useThrow'

const stage = useTemplateRef<HTMLElement>('stage')

const home = useTemplateRef<HTMLElement>('home')

const kennel = useTemplateRef<HTMLElement>('kennel')

const card = useTemplateRef<HTMLElement>('card')

const dot = useTemplateRef<HTMLElement>('dot')

const ball = useTemplateRef<HTMLElement>('ball')

const trail = useTemplateRef<SVGPathElement>('trail')

const game = useThrow({ stage, home, kennel, card, dot, ball, trail })

const { phase, task, thrown, pullRequest, merged, working, puffs } = game

useKeptFocus(card, () => `${phase.value} ${merged.value}`)

const pick = (idea: string) => {
  game.touch()
  task.value = idea
}
</script>

<template>
  <section class="hero">
    <div class="wrap">
      <SiteHeader />
      <h1 class="display">
        Throw it a task.<br />It fetches a pull request<span ref="dot" class="stop" aria-hidden="true" />
      </h1>
      <div class="intro">
        <p>One backlog for people and coding agents. The work runs on your own machine. You decide what ships.</p>
        <div class="actions">
          <a :href="site.app" class="button">Get started</a>
          <NuxtLink to="/film" class="button button-white"><SiteIcon name="play" :size="16" />Watch the film</NuxtLink>
        </div>
      </div>
    </div>

    <div ref="stage" class="stage" @pointermove="game.watchPointer" @focusin="game.touch">
      <div class="grass" />
      <div class="horizon">
        <svg v-for="(tuft, index) in 4" :key="tuft" class="tuft" :data-at="index" viewBox="0 0 30 18" aria-hidden="true">
          <path d="M4 17C5 11 4 7 1 3M14 17c0-7 0-11 1-16M24 17c-1-6 0-9 4-12" />
        </svg>
        <svg class="trail" :style="{ height: `${trailHeight}px` }" aria-hidden="true">
          <path ref="trail" d="" />
        </svg>
        <div ref="kennel" class="house">
          <KitmanKennel :class="{ rock: working }" />
          <span v-for="puff in puffs" :key="puff.text" class="puff pop" :style="{ left: puff.left, top: puff.top }">
            <SiteIcon name="check" :size="16" />{{ puff.text }}
          </span>
        </div>
        <button ref="home" type="button" class="home" aria-label="Pet Kitman" @click="game.pet">
          <KitmanDog ball="var(--ball)">
            <g class="slip">
              <rect x="40" y="18" width="36" height="27" rx="4" />
              <path d="M46 27h18M46 34h24" />
            </g>
          </KitmanDog>
        </button>
        <div ref="ball" class="ball" aria-hidden="true" hidden />
      </div>

      <form v-if="phase === 'idle'" ref="card" class="card" tabindex="-1" @submit.prevent="game.throwIt">
        <label for="task">What should it fetch?</label>
        <input id="task" v-model="task" type="text" maxlength="46" autocomplete="off" @input="game.touch" />
        <div class="ideas">
          <button v-for="idea in ideas" :key="idea.text" type="button" @click="pick(idea.task)">{{ idea.text }}</button>
        </div>
        <button type="submit" class="button button-ball throw">Throw it</button>
      </form>
      <div v-else-if="phase === 'out'" ref="card" class="card card-out" tabindex="-1" role="status">
        <b>Fetching</b>
        <span>{{ thrown }}</span>
      </div>
      <div v-else ref="card" class="card card-back pop" tabindex="-1" role="status">
        <p class="kind"><code>#{{ pullRequest }}</code>Pull request</p>
        <b class="title">{{ thrown }}</b>
        <ul class="quiet-list checks">
          <li v-for="check in ['Built', 'Tested', 'Reviewed']" :key="check"><SiteIcon name="check" :size="17" />{{ check }}</li>
        </ul>
        <button v-if="!merged" type="button" class="button merge" @click="game.merge">Merge</button>
        <div v-else class="landed">
          <span class="stamp">Merged</span>
          <button type="button" class="button button-grey" @click="game.again">Again</button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hero {
  background: var(--mint);
}

h1 {
  margin-top: clamp(26px, 4vw, 48px);
  font-size: clamp(46px, 8.1vw, 107px);
  line-height: 0.93;
}

.stop {
  display: inline-block;
  width: 0.2em;
  height: 0.2em;
  margin-left: 0.045em;
  border-radius: 50%;
  background: var(--ball);
}

.intro {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 24px 48px;
  margin-top: 30px;
}

.intro p {
  flex: 1 1 320px;
  max-width: 26em;
  font-size: clamp(19px, 1.7vw, 23px);
  font-weight: 500;
  line-height: 1.42;
  text-wrap: pretty;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.stage {
  --grass: 104px;

  position: relative;
  height: 452px;
  margin-top: 6px;
  overflow: hidden;
}

.grass {
  position: absolute;
  inset: auto 0 0;
  height: var(--grass);
  background: var(--ground);
}

.horizon {
  position: absolute;
  inset: auto 0 var(--grass);
  height: 0;
}

.tuft {
  position: absolute;
  bottom: -2px;
  left: 3%;
  width: 30px;
  fill: none;
  stroke: var(--leaf);
  stroke-width: 3;
  stroke-linecap: round;
}

.tuft[data-at='1'] {
  left: 31%;
  width: 24px;
}

.tuft[data-at='2'] {
  left: 57%;
  width: 27px;
}

.tuft[data-at='3'] {
  left: 96%;
}

.trail {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 100%;
  overflow: visible;
}

.trail path {
  fill: none;
  stroke: var(--ink);
  stroke-width: 5;
  stroke-linecap: round;
  stroke-dasharray: 0.1 17;
}

.house {
  position: absolute;
  bottom: -14px;
  left: max(36px, calc(50% - 590px));
  width: 236px;
}

.rock {
  transform-origin: 50% 100%;
  animation: rock 0.34s ease-in-out infinite alternate;
}

@keyframes rock {
  from {
    transform: scale(1.02, 0.965) rotate(-0.8deg);
  }

  to {
    transform: scale(0.982, 1.028) rotate(0.8deg);
  }
}

.puff {
  position: absolute;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 13px 5px 10px;
  border-radius: 99px;
  background: var(--white);
  font-size: 16px;
  font-weight: 700;
  white-space: nowrap;
}

.puff .icon,
.checks .icon {
  color: var(--moss);
}

.home {
  position: absolute;
  bottom: -24px;
  /* Left of the card, however narrow the page. */
  left: min(45%, 100% - 620px);
  width: 178px;
  padding: 0;
  border: 0;
  background: none;
  transform-origin: 50% 100%;
}

.home:not([data-mouth='ball']) :deep(.dog-ball),
.home:not([data-mouth='slip']) .slip {
  display: none;
}

.slip rect {
  fill: var(--white);
}

.slip path {
  stroke: var(--ink);
  stroke-width: 3;
  stroke-linecap: round;
}

.ball {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 28px;
  height: 28px;
  margin: 0 0 -14px -14px;
  border-radius: 50%;
  background: var(--ball);
}

.card {
  position: absolute;
  right: max(40px, calc(50% - 580px));
  bottom: 46px;
  z-index: 4;
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 392px;
  padding: 20px;
  border-radius: 24px;
  background: var(--white);
  transform-origin: 20% 0;
}

/* The ball takes it along. */
.taken {
  transform: scale(0.04);
  transition: transform 0.22s cubic-bezier(0.5, 0, 0.9, 0.4);
}

.card label,
.card-out b {
  font-family: var(--display);
  font-size: 22px;
  font-weight: 800;
  letter-spacing: -0.01em;
}

.card input {
  width: 100%;
  min-height: 52px;
  padding-inline: 16px;
  border: 0;
  border-radius: 14px;
  background: var(--mist);
  font-weight: 600;
}

.ideas {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ideas button {
  min-height: 44px;
  padding-inline: 14px;
  border: 0;
  border-radius: 12px;
  background: var(--grey);
  font-size: 15px;
  font-weight: 600;
  transition:
    background 0.15s,
    transform 0.18s var(--bounce);
}

.ideas button:hover {
  background: var(--butter);
  transform: rotate(-1.5deg);
}

.throw,
.merge {
  width: 100%;
  font-size: 21px;
  font-weight: 800;
}

.card-out {
  gap: 2px;
  background: rgb(255 255 255 / 42%);
  box-shadow: inset 0 0 0 3px var(--white);
}

.card-out span {
  font-weight: 600;
  overflow-wrap: anywhere;
}

.card-back {
  transform-origin: 0 60%;
}

.kind {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 16px;
  font-weight: 600;
}

.kind code {
  padding: 3px 10px;
  border-radius: 9px;
  background: var(--mint);
  font: 700 16px/1.6 var(--code);
}

.title {
  font-family: var(--display);
  font-size: 25px;
  font-weight: 800;
  line-height: 1.12;
  letter-spacing: -0.015em;
  overflow-wrap: anywhere;
}

.checks {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
}

.checks li {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 15px;
  font-weight: 600;
}

.landed {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 52px;
}

/* The same width as `narrow` in useThrow.ts. */
@media (max-width: 900px) {
  .actions .button {
    padding-inline: 19px;
  }

  .stage {
    --grass: 356px;

    height: 600px;
  }

  .house {
    bottom: -9px;
    left: 14px;
    width: 146px;
  }

  .puff {
    gap: 4px;
    padding: 3px 9px 3px 7px;
    font-size: 13px;
  }

  .home {
    left: 58%;
    width: 128px;
  }

  .card {
    right: 20px;
    bottom: 28px;
    left: 20px;
    width: auto;
    max-width: 560px;
    margin-inline: auto;
  }
}
</style>
