<!-- A board moves house: its cards hop over to the dog. -->
<template>
  <div class="scene">
    <div class="board">
      <span class="column"><i /><i /><i /></span>
      <span class="column"><i /><i /></span>
      <span class="column"><i class="moving" /></span>
    </div>
    <KitmanDog class="wag blink" ball="var(--ball)" />
  </div>
</template>

<style scoped>
.scene {
  display: flex;
  align-items: flex-end;
  gap: clamp(16px, 6vw, 90px);
}

.board {
  display: flex;
  gap: clamp(6px, 1vw, 14px);
  height: clamp(130px, 19vw, 250px);
  padding: clamp(8px, 1.2vw, 16px);
  border-radius: clamp(16px, 2.2vw, 30px);
  background: var(--ink);
}

.column {
  display: grid;
  gap: clamp(5px, 0.8vw, 10px);
  align-content: start;
  width: clamp(44px, 9vw, 124px);
  padding: clamp(5px, 0.8vw, 10px);
  border-radius: clamp(9px, 1.3vw, 18px);
  background: var(--night);
}

i {
  height: clamp(20px, 3.4vw, 46px);
  border-radius: clamp(6px, 0.8vw, 11px);
  background: var(--white);
}

.column:nth-child(2) i {
  background: var(--butter);
}

.moving {
  animation: hop-over 2.8s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

.dog {
  width: clamp(140px, 22vw, 290px);
  transform: scaleX(-1);
}

@keyframes hop-over {
  0%,
  20% {
    transform: none;
  }

  50% {
    transform: translate(90%, -220%) rotate(14deg);
  }

  74%,
  88% {
    transform: translate(190%, 40%) rotate(30deg) scale(0.2);
  }

  89% {
    transform: scale(0);
  }
}
</style>
