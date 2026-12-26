<template>
  <section class="clip">
    <div class="wrap section">
      <h2 class="display headline">Every dot is the ball<BallDot /></h2>
      <ul class="quiet-list">
        <li>
          <div aria-hidden="true"><KitmanWordmark :height="34" /></div>
          In the name
        </li>
        <li>
          <div aria-hidden="true" class="display done">Done<BallDot /></div>
          Ends a headline
        </li>
        <li>
          <div aria-hidden="true" class="list"><i /><i /><i /></div>
          Marks a list
        </li>
        <li>
          <div aria-hidden="true"><span class="count">2</span></div>
          Counts what needs you
        </li>
        <li>
          <div aria-hidden="true"><span class="bounce" /></div>
          Loads
        </li>
        <li>
          <div aria-hidden="true"><span class="slide" /></div>
          Slides
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--ink);
  color: var(--white);
}

ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(178px, 46%), 1fr));
  gap: 24px 14px;
  margin-top: clamp(30px, 4vw, 52px);
}

li {
  font-weight: 600;
}

li > div {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 178px;
  margin-bottom: 14px;
  overflow: hidden;
  border-radius: 26px;
  background: var(--night);
}

.wordmark {
  height: auto;
  width: 80%;
  max-width: 148px;
}

.done {
  align-items: baseline;
  padding-top: 60px;
  font-size: 54px;
}

.list {
  flex-direction: column;
  gap: 14px;
}

.list i {
  position: relative;
  width: 104px;
  height: 8px;
  border-left: 24px solid var(--night);
  background: var(--slate);
}

.list i::before {
  position: absolute;
  top: -2px;
  left: -24px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--ball);
  content: '';
}

.list i:nth-child(2) {
  width: 82px;
  margin-right: 22px;
}

.count {
  display: grid;
  place-items: center;
  width: 64px;
  height: 64px;
  border-radius: 50%;
  background: var(--ball);
  color: var(--ink);
  font: 900 36px/1 var(--display);
}

.bounce {
  width: 26px;
  height: 26px;
  margin-top: 60px;
  border-radius: 50%;
  background: var(--ball);
  transform-origin: 50% 100%;
  animation: bounce 0.62s cubic-bezier(0.2, 0.6, 0.4, 1) infinite alternate;
}

@keyframes bounce {
  0% {
    transform: scale(1.25, 0.75);
  }

  18% {
    transform: scale(0.94, 1.08);
  }

  100% {
    transform: translateY(-56px);
  }
}

.slide {
  position: relative;
  width: 128px;
  height: 14px;
  border-radius: 7px;
  background: linear-gradient(90deg, var(--mint) 64%, var(--slate) 64%);
}

.slide::after {
  position: absolute;
  top: -10px;
  left: calc(64% - 17px);
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: var(--ball);
  content: '';
}
</style>
