<script setup lang="ts">
import type { TrickLoop } from '@kitman/brand/components/TrickScene.vue'
import type { LoopGroup } from '#shared/loops'

const { groups } = defineProps<{ readonly groups: readonly LoopGroup[] }>()

/** The Loops whose trick Kitman shows, and the colour of the ground it does it on. */
const scenes = new Map<string, { readonly loop: TrickLoop; readonly field: 'blush' | 'butter' | 'ink' }>([
  ['research', { loop: 'Research', field: 'butter' }],
  ['firewatch', { loop: 'Firewatch', field: 'blush' }],
  ['tidy', { loop: 'Tidy', field: 'butter' }],
  ['hillclimb', { loop: 'Hillclimb', field: 'ink' }],
  ['sweep', { loop: 'Sweep', field: 'ink' }],
  ['revert', { loop: 'Revert', field: 'butter' }],
  ['review', { loop: 'Review', field: 'blush' }],
  ['hindsight', { loop: 'Hindsight', field: 'ink' }]
])

const loops = computed(() => groups.flatMap(group => group.loops))

const card = useTemplateRef<HTMLElement>('card')

const at = ref(0)

const loop = computed(() => loops.value[at.value])

const scene = computed(() => scenes.get(loop.value?.id ?? ''))

/** For the others it trots to another spot. */
const spot = computed(() => `${6 + ((at.value * 13) % 46)}%`)

const pick = async (id: string) => {
  at.value = loops.value.findIndex(other => other.id === id)
  await nextTick()
  // On a phone the card is below the list.
  card.value?.scrollIntoView({ block: 'nearest' })
}
</script>

<template>
  <section class="picker clip">
    <div class="wrap section">
      <h2 class="display headline">Pick a trick<BallDot /></h2>
      <div class="two">
        <div class="groups">
          <div v-for="group in groups" :key="group.title" role="group" :aria-label="group.title">
            <h3>{{ group.title }}</h3>
            <div class="loops">
              <button
                v-for="other in group.loops"
                :key="other.id"
                type="button"
                :aria-pressed="other.id === loop?.id"
                @click="pick(other.id)"
              >
                {{ other.title }}
              </button>
            </div>
          </div>
        </div>
        <div v-if="loop" ref="card" :class="['card', scene?.field, { 'on-ink': scene?.field === 'ink' }]">
          <div class="words" role="status">
            <p class="trick">{{ loop.trick ? `The trick: ${loop.trick}` : 'A Loop' }}</p>
            <h3 class="display">{{ loop.title }}<BallDot /></h3>
            <p class="says">{{ loop.says }}</p>
          </div>
          <NuxtLink :to="`/docs/loops/${loop.id}`" class="more">How it works<SiteIcon name="arrow" /></NuxtLink>
          <TrickScene v-if="scene" :key="loop.id" :loop="scene.loop" :field="scene.field" />
          <div v-else class="lawn" aria-hidden="true">
            <div class="spot" :style="{ left: spot }">
              <KitmanDog
                :key="loop.id"
                class="wag blink hop"
                ground="var(--white)"
                tip="var(--butter)"
                :ball="loop.trick === 'Fetch' ? 'var(--ball)' : ''"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.picker {
  background: var(--mint);
}

.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(440px, 100%), 1fr));
  gap: 26px clamp(24px, 4vw, 56px);
  margin-top: clamp(30px, 4vw, 48px);
}

.groups {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.groups h3 {
  margin-bottom: 8px;
  font-family: var(--display);
  font-size: 20px;
  font-weight: 800;
  line-height: 1.2;
}

.loops {
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.loops button {
  min-height: 45px;
  padding-inline: 16px;
  border: 0;
  border-radius: 14px;
  background: rgb(255 255 255 / 62%);
  font-size: 17px;
  font-weight: 600;
  transition: transform 0.18s var(--bounce);
}

.loops button:hover {
  transform: translateY(-2px);
}

.loops button[aria-pressed='true'] {
  background: var(--ink);
  color: var(--white);
}

.card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  min-height: 480px;
  scroll-margin-block: 16px;
  padding: 32px clamp(22px, 2.6vw, 34px) 0;
  overflow: hidden;
  border-radius: 30px;
  background: var(--white);
}

.blush {
  background: var(--blush);
}

.butter {
  background: var(--butter);
}

.ink {
  background: var(--ink);
  color: var(--white);
}

.trick {
  font-size: 17px;
  font-weight: 600;
}

.card h3 {
  margin-top: 6px;
  font-size: clamp(46px, 5.6vw, 78px);
  letter-spacing: -0.045em;
}

.says {
  max-width: 24em;
  margin-top: 18px;
  font-size: clamp(19px, 1.7vw, 22px);
  line-height: 1.35;
}

.more {
  margin-top: 8px;
}

.scene,
.lawn {
  align-self: stretch;
  margin: auto calc(-1 * clamp(22px, 2.6vw, 34px)) 0;
}

.scene {
  height: 186px;
}

.lawn {
  position: relative;
  height: 176px;
}

.lawn::before {
  position: absolute;
  inset: auto 0 0;
  height: 36px;
  background: var(--butter);
  content: '';
}

.spot {
  position: absolute;
  bottom: 18px;
  width: 168px;
  transition: left 0.6s cubic-bezier(0.45, 0, 0.55, 1);
}

/* With a wide card, Kitman is bigger. */
@media (min-width: 1100px) {
  .scene {
    zoom: 1.45;
    margin-inline: calc(-1 * clamp(22px, 2.6vw, 34px) / 1.45);
  }

  .lawn {
    height: 220px;
  }

  .spot {
    width: 230px;
  }
}

@media (max-width: 560px) {
  .card {
    min-height: 460px;
  }

  .spot {
    width: 140px;
  }
}
</style>
