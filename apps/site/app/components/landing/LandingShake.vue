<script setup lang="ts">
const card = useTemplateRef<HTMLElement>('card')

const merged = ref(false)

useKeptFocus(card, merged)

/** It holds out a paw while the button waits. */
const paw = ref(false)

let back: ReturnType<typeof setTimeout> | undefined

const merge = () => {
  merged.value = true
  clearTimeout(back)
  back = setTimeout(() => {
    merged.value = false
    paw.value = false
  }, 3200)
}

onBeforeUnmount(() => clearTimeout(back))

const checks = [
  { text: 'Checks pass', done: true },
  { text: 'Two reviewers agree', done: true },
  { text: 'Left for later: sign-out on mobile', done: false }
] as const
</script>

<template>
  <section class="shake clip">
    <div class="wrap section halves">
      <div class="stack words">
        <h2 class="display shout">Shake<BallDot color="var(--white)" /></h2>
        <p class="says">You say merge, it merges. Every pull request shows what was checked, and what wasn’t.</p>
      </div>
      <div class="desk">
        <div :class="['partner', { hop: merged, paw: paw || merged }]">
          <KitmanDog class="wag" ground="var(--ball)" />
        </div>
        <div ref="card" class="card" tabindex="-1">
          <p class="kind"><code>#482</code>GitHub or GitLab</p>
          <h3>Add SSO to the admin app</h3>
          <ul class="quiet-list">
            <li v-for="check in checks" :key="check.text" :class="{ later: !check.done }">
              <span><SiteIcon :name="check.done ? 'check' : 'minus'" :size="14" :weight="3.4" /></span>{{ check.text }}
            </li>
          </ul>
          <button
            v-if="!merged"
            type="button"
            class="button"
            @click="merge"
            @pointerenter="paw = true"
            @pointerleave="paw = false"
            @focus="paw = true"
            @blur="paw = false"
          >
            Merge
          </button>
          <p v-else class="landed" role="status"><span class="stamp">Merged</span></p>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.shake {
  background: var(--ball);
}

.words {
  gap: 28px;
}

.desk {
  position: relative;
  padding-top: 92px;
}

.partner {
  position: absolute;
  right: 48px;
  bottom: calc(100% - 96px);
}

.partner .dog {
  width: 150px;
  scale: -1 1;
}

.partner :deep(.dog-leg) {
  transition: transform 0.28s cubic-bezier(0.3, 1.8, 0.5, 1);
}

.paw :deep(.dog-leg) {
  transform: rotate(-38deg);
}

.card {
  position: relative;
  padding: clamp(22px, 2.6vw, 34px);
  border-radius: 28px;
  background: var(--white);
}

.kind {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 16px;
  font-weight: 600;
}

.kind code {
  padding: 3px 10px;
  border-radius: 9px;
  background: var(--mint);
  font: 700 16px/1.6 var(--code);
}

h3 {
  margin-block: 14px 18px;
  font-family: var(--display);
  font-size: clamp(25px, 2.5vw, 33px);
  font-weight: 800;
  line-height: 1.1;
  letter-spacing: -0.02em;
}

ul {
  margin-bottom: 20px;
}

li {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding-block: 13px;
  border-top: 2px solid #e8ecf0;
  font-weight: 600;
  line-height: 1.35;
}

li span {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--mint);
}

.later span {
  background: var(--butter);
}

.button,
.landed {
  width: 100%;
  min-height: 58px;
  font-size: 22px;
}

.landed {
  display: flex;
  align-items: center;
  justify-content: center;
}

.stamp {
  padding: 5px 22px;
  font-size: 30px;
}
</style>
