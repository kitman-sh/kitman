<script setup lang="ts">
const main = [
  { name: 'Mint', hex: '#92F1CF', job: 'Working', share: 2.4 },
  { name: 'Ink', hex: '#10182B', job: 'Words, and the dog', share: 1.9, words: 'var(--white)' },
  { name: 'White', hex: '#FFFFFF', job: 'Things you read', share: 1.7 },
  { name: 'Butter', hex: '#FFE27A', job: 'Its pick', share: 1.2 },
  { name: 'Ball', hex: '#FF5A3C', job: 'Needs you', share: 0.8 }
]

const helpers = [
  { name: 'Gold', hex: '#F6A62B', job: 'Its brow and socks' },
  { name: 'Ground', hex: '#5FD9AE', job: 'Under feet' },
  { name: 'Leaf', hex: '#1E8F6B', job: 'Grass, live dots', words: '#000' },
  { name: 'Moss', hex: '#0B6B55', job: 'Links', words: 'var(--white)' },
  { name: 'Mist', hex: '#EAFBF4', job: 'App background' },
  { name: 'Blush', hex: '#FFD9D0', job: 'Asking panel' },
  { name: 'Night', hex: '#1C2740', job: 'Dark surfaces', words: 'var(--white)' },
  { name: 'Slate', hex: '#4A5468', job: 'Quiet words', words: 'var(--white)' }
]

const copied = ref('')

let back: ReturnType<typeof setTimeout> | undefined

const copy = async (hex: string) => {
  try {
    await navigator.clipboard.writeText(hex)
  } catch {
    // The hex stays in view, to copy by hand.
    return
  }

  copied.value = hex
  clearTimeout(back)
  back = setTimeout(() => {
    copied.value = ''
  }, 1600)
}

onBeforeUnmount(() => clearTimeout(back))
</script>

<template>
  <section>
    <div class="wrap section">
      <div class="lead">
        <h2 class="display headline">Five colours, five jobs<BallDot /></h2>
        <p class="says">Press one to copy it.</p>
      </div>
      <ul v-for="(colours, row) in [main, helpers]" :key="row" class="quiet-list" :class="row === 0 ? 'main' : 'helpers'">
        <li v-for="colour in colours" :key="colour.name" :style="'share' in colour ? { flexGrow: colour.share } : {}">
          <button
            type="button"
            :style="{ background: colour.hex, color: colour.words ?? 'var(--ink)' }"
            @click="copy(colour.hex)"
          >
            <b>{{ colour.name }}</b>
            <span>{{ colour.job }}</span>
            <code>{{ copied === colour.hex ? 'Copied' : colour.hex }}</code>
          </button>
        </li>
      </ul>
      <p class="sr-only" aria-live="polite">{{ copied && `Copied ${copied}` }}</p>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--grey);
}

ul {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 12px;
}

.main {
  margin-top: clamp(30px, 4vw, 52px);
}

.main li {
  flex: 1 1 0;
  min-width: 142px;
}

.helpers li {
  flex: 1 1 240px;
}

button {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  min-height: 124px;
  padding: 16px 18px;
  border: 0;
  border-radius: 22px;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
  text-align: left;
  transition: transform 0.25s var(--bounce);
}

.main button {
  height: 330px;
  padding: 20px;
  border-radius: 28px;
}

button:hover {
  transform: translateY(-8px);
}

button:active {
  transform: scale(0.97);
}

b {
  margin-bottom: 4px;
  font: 800 21px/1.1 var(--display);
}

.main b {
  margin-bottom: 9px;
  font-size: 31px;
  font-weight: 900;
  letter-spacing: -0.03em;
}

code {
  margin-top: auto;
  font: 600 15px/1.4 var(--code);
}

@media (max-width: 760px) {
  .main li {
    min-width: 100%;
  }

  .main button {
    height: 128px;
  }

  .helpers li {
    flex-basis: 140px;
  }
}
</style>
