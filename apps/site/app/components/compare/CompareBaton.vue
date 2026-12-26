<!-- A conductor's baton. The dog thinks it is a stick. -->
<template>
  <div class="scene">
    <KitmanDog class="wag blink" />
    <svg viewBox="0 0 220 200">
      <g class="baton">
        <path d="M60 168 192 24" stroke="var(--white)" stroke-width="11" stroke-linecap="round" />
        <path d="M34 196 66 161" stroke="var(--ink)" stroke-width="26" stroke-linecap="round" />
      </g>
    </svg>
  </div>
</template>

<style scoped>
.scene {
  display: flex;
  align-items: flex-end;
  gap: clamp(12px, 4vw, 60px);
}

.dog {
  width: clamp(170px, 25vw, 330px);
}

svg:not(.dog) {
  width: clamp(110px, 16vw, 210px);
  margin-bottom: clamp(20px, 5vw, 70px);
  overflow: visible;
}

.baton {
  transform-origin: 40px 190px;
  animation: beat 1.6s cubic-bezier(0.45, 0, 0.55, 1) infinite alternate;
}

@keyframes beat {
  0% {
    transform: rotate(-16deg);
  }

  50% {
    transform: rotate(20deg) translateY(10px);
  }

  100% {
    transform: rotate(4deg) translateY(-16px);
  }
}
</style>
