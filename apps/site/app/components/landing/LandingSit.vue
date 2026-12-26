<script setup lang="ts">
const choices = [
  { name: 'Postgres', why: 'You already run it.', recommended: true },
  { name: 'Redis', why: 'Faster, one more thing to run.', recommended: false }
] as const

const question = useTemplateRef<HTMLElement>('question')

const answer = ref('')

useKeptFocus(question, answer)

let back: ReturnType<typeof setTimeout> | undefined

const choose = (name: string) => {
  answer.value = name
  clearTimeout(back)
  back = setTimeout(() => {
    answer.value = ''
  }, 2600)
}

onBeforeUnmount(() => clearTimeout(back))
</script>

<template>
  <section class="clip">
    <div class="wrap section halves">
      <div class="stack words">
        <h2 class="display shout">Sit<BallDot /></h2>
        <p class="says">When a choice is yours, it stops and asks. Everything else, it just does.</p>
      </div>
      <div class="seat">
        <KitmanDog :class="['wag-slow blink sitter', answer && 'hop']" ground="var(--white)" tip="var(--butter)" />
        <div ref="question" class="question" tabindex="-1">
          <template v-if="answer === ''">
            <h3>Where should sessions live?</h3>
            <button
              v-for="choice in choices"
              :key="choice.name"
              type="button"
              :class="{ recommended: choice.recommended }"
              @click="choose(choice.name)"
            >
              <span><b>{{ choice.name }}</b>{{ choice.why }}</span>
              <em v-if="choice.recommended">Its pick</em>
            </button>
          </template>
          <div v-else class="answer pop" role="status">
            <p class="display">{{ answer }} it is<BallDot /></p>
            <p>Back to work.</p>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.words {
  gap: 28px;
}

.seat {
  position: relative;
  padding-top: 96px;
}

.sitter {
  position: absolute;
  bottom: calc(100% - 100px);
  left: 34px;
  width: 150px;
}

.question {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 304px;
  padding: clamp(22px, 2.6vw, 34px);
  border-radius: 28px;
  background: var(--mint);
}

h3 {
  font-family: var(--display);
  font-size: clamp(25px, 2.5vw, 33px);
  font-weight: 800;
  line-height: 1.1;
  letter-spacing: -0.02em;
}

.question button {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  width: 100%;
  padding: 18px 20px;
  border: 0;
  border-radius: 18px;
  background: var(--white);
  text-align: left;
  transition:
    transform 0.18s var(--bounce),
    box-shadow 0.18s;
}

.question button:hover,
.recommended {
  box-shadow: inset 0 0 0 3px var(--ink);
}

.question button:hover {
  transform: translateX(6px);
}

.question span {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 16px;
  line-height: 1.3;
}

.question b {
  font-family: var(--display);
  font-size: 23px;
  font-weight: 800;
}

em {
  flex: none;
  padding: 4px 12px;
  border-radius: 99px;
  background: var(--butter);
  font-size: 14px;
  font-style: normal;
  font-weight: 700;
}

.answer {
  display: flex;
  flex-direction: column;
  gap: 14px;
  margin-block: auto;
  font-size: 20px;
  font-weight: 500;
  transform-origin: 0 50%;
}

.answer .display {
  font-size: clamp(38px, 4.4vw, 58px);
}
</style>
