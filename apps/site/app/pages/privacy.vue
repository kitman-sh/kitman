<script setup lang="ts">
import { legal, runBy, status } from '#shared/legal'

usePage({
  title: 'Privacy',
  description: 'What Kitman keeps about you, who else sees it, how long it stays, and how to have it removed.'
})

const keeps = {
  title: 'What we keep',
  items: [
    { what: 'Who you are', says: 'Your name, email, picture and time zone, and your GitHub or GitLab account.' },
    { what: 'Your sign-ins', says: 'The IP address and browser of each. And your GitHub or GitLab token, encrypted.' },
    { what: 'What you write', says: 'Tasks, comments, answers, reviews, and what you teach Kitman.' },
    {
      what: 'What your agents do',
      says: 'What they said, the files they read or changed, and the logs and screenshots they saved. That can hold source code.'
    },
    { what: 'Your devices', says: 'The machines you pair, and the browsers you want notifications in.' },
    { what: 'Who did what', says: 'An audit trail of what happened in a Workspace.' }
  ]
} as const

const leaves = {
  title: 'What we don’t',
  items: [
    { what: 'Tracking', says: 'No analytics. No ads. No tracking cookies.' },
    { what: 'Your whole repository', says: 'Checkouts stay on your machines.' },
    { what: 'Your agent’s login', says: 'Your Claude subscription login stays where it is.' },
    { what: 'Secrets we can show', says: 'You can replace a Secret. Nobody can read it back.' }
  ]
} as const

const { email, processors } = legal

const who = runBy(legal)
</script>

<template>
  <div>
    <LegalTop
      title="It doesn’t follow you"
      says="What the hosted Kitman keeps, who else sees it, and how to get rid of it."
      :status="status(legal)"
    >
      <KitmanDog class="dog wag-slow" asleep />
    </LegalTop>
    <LegalSplit :left="keeps" :right="leaves" />
    <LegalBody>
      <section>
        <h2>Cookies</h2>
        <div>
          <p>This site sets none. It remembers in your browser whether you like the web, the terminal or an agent.</p>
          <p>The app sets a few it needs: your sign-in, how you signed in, and which Workspace you were in.</p>
        </div>
      </section>
      <section>
        <h2>Who sees it</h2>
        <div>
          <p>People in your Workspace. What an agent said and did, only those who may read its repository.</p>
          <p>
            Your git host and your model provider get what you send them through Kitman. You have your own deal with
            them.
          </p>
          <p>Turn on notifications, and your browser’s maker delivers them.</p>
          <template v-if="processors">
            <p>These handle data for us:</p>
            <ul>
              <li v-for="{ name, does } in processors" :key="name">
                <b>{{ name }}</b
                >. {{ does }}
              </li>
            </ul>
          </template>
        </div>
      </section>
      <section>
        <h2>What you tell us</h2>
        <div>
          <p>
            Feedback reaches us as you wrote it, with who sent it. We keep it, also when the Workspace is deleted.
          </p>
          <p>
            Your agents can tell us about a bug in Kitman: its version, the kind of error and which Run it was. No code,
            no prompts, no Secrets. You can turn that off in Settings.
          </p>
        </div>
      </section>
      <section>
        <h2>How long</h2>
        <div>
          <p>
            What an agent said and did stays as long as its Run. An admin can set fewer days, for that and for the files
            it saved.
          </p>
          <p>
            To resume a Run, we also keep a copy of the whole session: until the Run is done, or for 14 days after it
            failed. The setting doesn’t shorten that.
          </p>
          <p>
            An owner can delete a Workspace in Settings. Its data goes, and its files follow. It can’t be undone. The
            audit trail stays, with a note that the Workspace was deleted.
          </p>
          <p v-if="email">
            To have your account removed, or to get a copy of your data, write to <a :href="`mailto:${email}`">{{
              email
            }}</a
            >.
          </p>
          <p v-else>There’s no button for deleting your account yet.</p>
        </div>
      </section>
      <section>
        <h2>Or keep it all</h2>
        <div>
          <p>Host Kitman yourself, and all of this stays with you. Feedback still comes to us, until you turn that off.</p>
          <NuxtLink to="/docs/run/self-hosting" class="more">Host it yourself<SiteIcon name="arrow" /></NuxtLink>
        </div>
      </section>
      <section v-if="who">
        <h2>Who we are</h2>
        <div>
          <p>{{ who }}</p>
        </div>
      </section>
    </LegalBody>
  </div>
</template>

<style scoped>
.dog {
  width: clamp(200px, 27vw, 350px);
  margin-bottom: -5px;
}
</style>
