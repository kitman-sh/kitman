<script setup lang="ts">
defineEmits<{ readonly pick: [seconds: number] }>()

const scenes = [
  { at: 0, image: 'backlog', title: 'You have a backlog', says: 'It grows by itself.' },
  { at: 7, image: 'throw', title: 'Throw it a task', says: 'Kitman catches it.' },
  { at: 12, image: 'machine', title: 'It works on your machine', says: 'Build, test, review. All night.' },
  { at: 17, image: 'asks', title: 'It asks when the call is yours', says: 'Postgres or Redis? One click.' },
  { at: 22, image: 'merge', title: 'It fetches a pull request', says: 'You read it. You merge it.' },
  { at: 28, image: 'tricks', title: 'It knows more tricks', says: 'Eight of them, one a beat.' }
] as const

const clock = (seconds: number) => `0:${String(seconds).padStart(2, '0')}`
</script>

<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">What happens<BallDot /></h2>
      <ol class="quiet-list">
        <li v-for="scene in scenes" :key="scene.at">
          <button type="button" @click="$emit('pick', scene.at)">
            <span class="still">
              <img :src="`/film/${scene.image}.avif`" width="640" height="360" alt="" loading="lazy" />
            </span>
            <b>{{ scene.title }}</b>
            <span class="line"
              >{{ scene.says }} <code>{{ clock(scene.at) }}</code></span
            >
            <span class="sr-only">Play from here</span>
          </button>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
ol {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr));
  gap: 34px 20px;
  margin-top: clamp(30px, 4vw, 52px);
}

button {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  padding: 0;
  border: 0;
  border-radius: 26px;
  background: none;
  font-weight: 500;
  text-align: left;
}

.still {
  width: 100%;
  margin-bottom: 16px;
  overflow: hidden;
  border-radius: 26px;
}

img {
  width: 100%;
  height: auto;
  transition: transform 0.4s var(--bounce);
}

button:hover img {
  transform: scale(1.04);
}

.line {
  display: flex;
  gap: 12px;
  justify-content: space-between;
  width: 100%;
}

code {
  color: var(--slate);
  font: 600 15px/1.7 var(--code);
}

b {
  font-family: var(--display);
  font-size: 25px;
  font-weight: 800;
  letter-spacing: -0.02em;
  line-height: 1.2;
}

@media (max-width: 760px) {
  ol {
    gap: 28px;
  }
}
</style>
