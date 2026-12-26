<template>
  <section class="clip">
    <div class="wrap section">
      <h2 class="display headline">Loud, plain, <span>typed<BallDot /></span></h2>
      <dl>
        <div>
          <dd class="display loud">Throw<BallDot /></dd>
          <dt><b>Gabarito</b>Headlines and buttons</dt>
        </div>
        <div>
          <dd class="plain">One idea a sentence. Then stop.</dd>
          <dt><b>Public Sans</b>Everything you read</dt>
        </div>
        <div>
          <dd class="typed">kitman run start build</dd>
          <dt><b>JetBrains Mono</b>Commands, keys, numbers</dt>
        </div>
      </dl>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--butter);
}

h2 span {
  white-space: nowrap;
}

dl {
  display: grid;
  gap: clamp(36px, 5vw, 60px);
  margin: clamp(34px, 5vw, 64px) 0 0;
}

dl div {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 14px 40px;
}

dt {
  flex: 0 0 230px;
  font-size: 17px;
  font-weight: 500;
}

dt b {
  display: block;
  font: 800 23px/1.3 var(--display);
}

dd {
  flex: 1 1 420px;
  margin: 0;
}

.loud {
  font-size: clamp(90px, 14.5vw, 208px);
  letter-spacing: -0.05em;
  line-height: 0.8;
}

.plain {
  font-size: clamp(30px, 3.9vw, 56px);
  font-weight: 500;
  letter-spacing: -0.02em;
  line-height: 1.08;
}

.typed {
  font: 600 clamp(22px, 3vw, 42px) / 1.1 var(--code);
  letter-spacing: -0.02em;
}

@media (max-width: 760px) {
  dd {
    flex-basis: 100%;
  }
}
</style>
