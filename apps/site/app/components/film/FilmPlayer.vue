<script setup lang="ts">
/** Nothing of the film loads before someone asks for it. */
const video = useTemplateRef<HTMLVideoElement>('video')

const started = ref(false)

const playFrom = async (seconds: number) => {
  started.value = true
  await nextTick()
  const film = video.value

  if (film === null) return
  film.scrollIntoView({ block: 'center' })
  film.focus({ preventScroll: true })
  film.currentTime = seconds

  try {
    await film.play()
  } catch {
    // A browser that won't start it shows its own controls, with a play button.
  }
}

defineExpose({ playFrom })
</script>

<template>
  <div class="screen">
    <video
      v-if="started"
      ref="video"
      src="/film/kitman.mp4"
      poster="/film/poster.avif"
      preload="auto"
      width="1280"
      height="720"
      controls
      playsinline
      tabindex="0"
      aria-label="The Kitman film"
    >
      <track kind="captions" src="/film/captions.en.vtt" srclang="en" label="English" />
    </video>
    <button v-else type="button" @click="playFrom(0)">
      <img src="/film/poster.avif" width="1280" height="720" alt="" fetchpriority="high" />
      <span class="ball"><SiteIcon name="play" :size="24" /></span>
      <span class="sr-only">Play the film, 41 seconds, with sound</span>
    </button>
  </div>
</template>

<style scoped>
.screen {
  overflow: hidden;
  aspect-ratio: 16 / 9;
  border-radius: clamp(18px, 2.6vw, 36px);
  background: var(--butter);
}

video,
img {
  width: 100%;
  height: 100%;
}

button {
  position: relative;
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 0;
  background: none;
}

:focus-visible {
  outline-offset: -8px;
  border-radius: clamp(18px, 2.6vw, 36px);
}

/* Right in front of its nose. */
.ball {
  position: absolute;
  top: 56%;
  left: 40.5%;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 15.5%;
  aspect-ratio: 1;
  padding-left: 1%;
  border-radius: 50%;
  background: var(--ball);
  transition: transform 0.35s var(--bounce);
  animation: drop 0.9s;
}

.ball .icon {
  width: 42%;
  height: auto;
}

button:hover .ball {
  transform: scale(1.08);
}

button:active .ball {
  transform: scale(0.94);
}

@keyframes drop {
  0% {
    transform: translateY(-420%);
  }

  40%,
  76% {
    transform: scale(1.1, 0.88);
  }

  58% {
    transform: translateY(-46%);
  }

  88% {
    transform: translateY(-10%);
  }
}
</style>
