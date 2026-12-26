<script setup lang="ts">
const logos = [
  {
    name: 'The logo',
    says: 'Ear down, nose up, ready.',
    field: 'butter',
    files: [
      { file: 'kitman-logo.svg', text: 'Ink' },
      { file: 'kitman-logo-white.svg', text: 'White' },
      { file: 'kitman-logo-on-coral.svg', text: 'On coral' },
      { file: 'kitman-logo-black.svg', text: 'Black' }
    ]
  },
  {
    name: 'The mark',
    says: 'The K alone, where it’s tight.',
    field: 'ink',
    files: [
      { file: 'kitman-mark.svg', text: 'Ink' },
      { file: 'kitman-mark-white.svg', text: 'White' }
    ]
  },
  {
    name: 'The dog',
    says: 'Golden mountain dog, coat and all.',
    field: 'mint',
    files: [
      { file: 'kitman-dog.svg', text: 'Day' },
      { file: 'kitman-dog-night.svg', text: 'Night' }
    ]
  },
  {
    name: 'The icon',
    says: 'For app lists and avatars.',
    field: 'grey',
    files: [
      { file: 'kitman-icon.svg', text: 'SVG' },
      { file: 'kitman-icon.png', text: 'PNG' }
    ]
  }
] as const
</script>

<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">A K that is a dog<BallDot /></h2>
      <ul class="quiet-list">
        <li v-for="logo in logos" :key="logo.name">
          <div class="tile" :class="logo.field">
            <KitmanWordmark v-if="logo.field === 'butter'" :height="72" />
            <img v-else-if="logo.field === 'ink'" src="/brand/kitman-mark-white.svg" width="156" height="156" alt="" />
            <KitmanDog v-else-if="logo.field === 'mint'" class="wag blink" ball="var(--ball)" />
            <img v-else src="/brand/kitman-icon.svg" width="156" height="156" alt="" />
          </div>
          <h3>{{ logo.name }}</h3>
          <p>{{ logo.says }}</p>
          <div class="files">
            <a v-for="{ file, text } in logo.files" :key="file" :href="`/brand/${file}`" download>
              <span class="sr-only">Download {{ logo.name.toLowerCase() }}, </span>{{ text }}
            </a>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
  gap: 40px 20px;
  margin-top: clamp(30px, 4vw, 52px);
}

.tile {
  display: flex;
  align-items: center;
  justify-content: center;
  height: clamp(210px, 23vw, 290px);
  margin-bottom: 18px;
  padding-inline: 24px;
  border-radius: 30px;
}

.tile > * {
  transition: transform 0.3s var(--bounce);
}

.tile:hover > * {
  transform: scale(1.05) rotate(-3deg);
}

.wordmark {
  width: min(100%, 330px);
  height: auto;
}

.dog {
  width: 250px;
}

.butter {
  background: var(--butter);
}

.ink {
  background: var(--ink);
}

.mint {
  background: var(--mint);
}

.grey {
  background: var(--grey);
}

h3 {
  font: 800 26px/1.2 var(--display);
  letter-spacing: -0.02em;
}

.files {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

.files a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  padding-inline: 18px;
  border-radius: 13px;
  background: var(--grey);
  color: var(--ink);
  font-weight: 600;
  text-decoration: none;
}

.files a:hover {
  background: var(--butter);
}
</style>
