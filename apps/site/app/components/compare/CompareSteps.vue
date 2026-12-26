<script setup lang="ts">
import { vibeSources } from '#shared/compare'

const config = `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: 'npm install' },
  surfaces: {
    web: {
      up: { command: 'npm run dev -- --port $PORT' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      paths: ['src/**']
    }
  }
})`
</script>

<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">Six steps over<BallDot /></h2>
      <ol class="quiet-list">
        <li>
          <h3>Finish what’s open</h3>
          <p>
            <a :href="vibeSources.git">Open a pull request</a> for each workspace you want to keep. Kitman can’t see
            branches that never left your machine.
          </p>
        </li>
        <li>
          <h3>Find your issues</h3>
          <p>
            Exported before the cloud closed? Your zip has an <a :href="vibeSources.export"><code>issues.csv</code></a
            >. <a :href="vibeSources.selfHost">Host the cloud yourself</a>? Your agent can read the board
            <a :href="vibeSources.mcp">over MCP</a>. Neither? Then there’s no board to move. Skip to step 5.
          </p>
        </li>
        <li>
          <h3>Set up Kitman</h3>
          <p>
            Start it on your own server, sign in, connect your code, and paste the command it shows you.
            <NuxtLink to="/docs/start/first-fetch">Your first fetch</NuxtLink> has it all.
          </p>
        </li>
        <li>
          <h3>Ask your agent to move them</h3>
          <p>Kitman is in your coding agent now. Say this:</p>
          <blockquote>
            File every open issue in issues.csv as a Kitman Task. Keep the title, the description and the priority.
          </blockquote>
          <p>No file, but your own cloud? Say “on my Vibe Kanban board” instead.</p>
        </li>
        <li>
          <h3>Bring your scripts</h3>
          <p>
            Your setup and dev server scripts go in <NuxtLink to="/docs/reference/config">kitman.config.ts</NuxtLink>.
            Kitman finds your tests by itself.
          </p>
          <DocsCode language="ts" filename="kitman.config.ts"
            ><code>{{ config }}</code></DocsCode
          >
        </li>
        <li>
          <h3>Throw one</h3>
          <p>Pick a small Task. Move it to <b>Ready for agents</b>. That’s the throw.</p>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
ol {
  display: grid;
  gap: clamp(34px, 4vw, 52px);
  max-width: 820px;
  margin-top: clamp(34px, 5vw, 60px);
  counter-reset: step;
}

li {
  display: grid;
  gap: 12px;
  position: relative;
  padding-left: clamp(66px, 9vw, 110px);
  counter-increment: step;
}

li::before {
  position: absolute;
  top: -8px;
  left: 0;
  display: grid;
  place-items: center;
  width: clamp(48px, 6vw, 68px);
  aspect-ratio: 1;
  border-radius: 50%;
  background: var(--butter);
  font: 900 clamp(25px, 3vw, 34px) / 1 var(--display);
  content: counter(step);
}

/* The last one is the throw. */
li:last-child::before {
  background: var(--ball);
}

li > * {
  min-width: 0;
}

h3 {
  font: 800 clamp(26px, 3vw, 34px) / 1.15 var(--display);
  letter-spacing: -0.03em;
}

p {
  font-size: 20px;
}

code {
  font-family: var(--code);
}

blockquote {
  margin: 0;
  padding: 18px 24px;
  border-radius: 24px 24px 24px 8px;
  background: var(--mint);
  font-size: 20px;
  font-weight: 600;
}
</style>
