<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">Bad dog<BallDot /></h2>
      <ul class="quiet-list">
        <li>
          <div aria-hidden="true">
            <svg class="mark stretched" viewBox="0 0 64 64"><use href="#k-mark" /></svg>
          </div>
          Don’t stretch it
        </li>
        <li>
          <div aria-hidden="true">
            <svg class="mark dyed" viewBox="0 0 64 64"><use href="#k-mark" /></svg>
          </div>
          Don’t dye its coat
        </li>
        <li>
          <div aria-hidden="true" class="no-ball"><KitmanWordmark :height="36" /></div>
          Don’t take its ball
        </li>
        <li>
          <div aria-hidden="true"><KitmanWordmark :height="38" class="tilted" /></div>
          Don’t tilt it
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(230px, 100%), 1fr));
  gap: 24px 18px;
  margin-top: clamp(30px, 4vw, 48px);
}

li {
  font-weight: 600;
}

li div {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 172px;
  margin-bottom: 12px;
  overflow: hidden;
  border-radius: 26px;
  background: var(--grey);
}

.mark {
  width: 96px;
  fill: var(--ink);
}

.stretched {
  transform: scaleX(1.6);
}

.dyed {
  fill: var(--gold);
}

.no-ball {
  --ball: var(--ink);
}

.tilted {
  transform: rotate(-16deg);
}
@media (max-width: 760px) {
  ul {
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  li div {
    height: 132px;
  }

  .wordmark {
    width: 76%;
    height: auto;
  }
}
</style>
