<script setup lang="ts">
import { legal, versionsOf } from '#shared/legal'

usePage({
  title: 'Privacy',
  description: 'What Kitman knows about you, why, who else sees it, how long it stays, and how to have it removed.'
})

const keeps = {
  title: 'What it keeps',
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
  title: 'What it doesn’t',
  items: [
    { what: 'Tracking', says: 'No analytics. No ads. No tracking cookies.' },
    { what: 'Your whole repository', says: 'Checkouts stay on your machines.' },
    { what: 'Your agent’s login', says: 'Your Claude subscription login stays where it is.' },
    { what: 'Secrets we can show', says: 'You can replace a Secret. Nobody can read it back.' }
  ]
} as const
</script>

<template>
  <div>
    <LegalTop
      title="It doesn’t follow you"
      says="What we know about you, why, who else sees it, and how to get rid of it."
      :status="`In force since ${legal.since}.`"
    >
      <KitmanDog class="dog wag-slow" asleep />
    </LegalTop>
    <LegalBody class="first">
      <section>
        <h2>Who we are</h2>
        <div>
          <p>
            Kitman is run by {{ legal.name }}, a sole proprietor in Denmark, company number (CVR)
            {{ legal.cvr }}. That’s “we” on this page, and the controller of the data on it.
          </p>
          <p>Write to <a :href="`mailto:${legal.email}`">{{ legal.email }}</a>. A person reads it.</p>
        </div>
      </section>
      <section>
        <h2>On this site</h2>
        <div>
          <p>
            Reading it takes no account. It sets no cookies and counts nobody. It remembers in your browser whether you
            like the web, the terminal or an agent.
          </p>
          <p>
            Cloudflare delivers it and keeps attackers out. For that it sees your IP address and your browser. A site has
            to work and stay up, and that is a legitimate interest: GDPR Article 6(1)(f).
          </p>
          <p>Write to us, and we keep your message for as long as we need it to help you.</p>
        </div>
      </section>
      <section>
        <h2>In the Kitman we host</h2>
        <div>
          <p>It opens soon. The rest of this page is about that one.</p>
        </div>
      </section>
    </LegalBody>
    <LegalSplit :left="keeps" :right="leaves" />
    <LegalBody>
      <section>
        <h2>Why we may</h2>
        <div>
          <ul>
            <li>To run Kitman for you. That’s our agreement with you: Article 6(1)(b).</li>
            <li>To keep it safe, find faults and see who did what. A legitimate interest: Article 6(1)(f).</li>
            <li>To notify your browser. Only if you said yes, and you can say no again: Article 6(1)(a).</li>
            <li>To follow the law, such as the rules on bookkeeping if you ever pay us: Article 6(1)(c).</li>
          </ul>
          <p>
            Your name, email and picture come from GitHub or GitLab when you sign in with them. Without a name, an email
            and a sign-in there’s no account.
          </p>
          <p>We don’t train models on any of it.</p>
        </div>
      </section>
      <section>
        <h2>Data about others</h2>
        <div>
          <p>
            What you write about other people is yours to answer for. We only handle it for you, and
            <NuxtLink to="/terms#data">the terms</NuxtLink> say how.
          </p>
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
          <p>Others work for us, and may only do what we ask:</p>
          <ul>
            <li>Cloudflare carries the traffic and stops attacks.</li>
            <li>A hosting company has the servers.</li>
            <li>A storage company has our backups. They’re encrypted, and it doesn’t have the key.</li>
          </ul>
          <p>We sell nothing. The authorities get something only when the law makes us.</p>
        </div>
      </section>
      <section>
        <h2>Where it is</h2>
        <div>
          <p>
            On servers in Germany. Some of the companies above are American, and may handle data in the US. The EU–US Data
            Privacy Framework or the EU’s standard contractual clauses cover that. Ask, and
            you get a copy.
          </p>
        </div>
      </section>
      <section>
        <h2>How long</h2>
        <div>
          <p>Your account stays until you ask us to remove it.</p>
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
          <p>Backups are gone after 30 days.</p>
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
        <h2>Cookies</h2>
        <div>
          <p>
            The app sets a few it can’t do without: your sign-in, how you signed in, and which Workspace you were in.
          </p>
        </div>
      </section>
      <section>
        <h2>Keeping it safe</h2>
        <div>
          <p>
            Everything travels encrypted. Secrets and tokens are encrypted where they lie, too. Only the people who run
            Kitman can reach the servers.
          </p>
          <p>
            If your data leaks anyway, we tell the data protection agency within 72 hours, and you when it puts you at
            risk.
          </p>
        </div>
      </section>
      <section>
        <h2>Your rights</h2>
        <div>
          <ul>
            <li>See what we have about you, and get a copy.</li>
            <li>Have it corrected, or deleted.</li>
            <li>Have us stop using it for a while, or say no to what we call a legitimate interest.</li>
            <li>Take it with you.</li>
            <li>Change your mind about what you said yes to.</li>
          </ul>
          <p>
            Write to <a :href="`mailto:${legal.email}`">{{ legal.email }}</a>. We answer within a month, and it costs
            nothing.
          </p>
          <p>We don’t profile you, and no machine decides anything about you.</p>
          <p>
            Not happy with us? Complain to <a href="https://www.datatilsynet.dk/english">Datatilsynet</a>, the Danish
            data protection agency, Carl Jacobsens Vej 35, 2500 Valby. Or to the one where you live.
          </p>
        </div>
      </section>
      <section>
        <h2>Or keep it all</h2>
        <div>
          <p>Host Kitman yourself, and all of this stays with you. Feedback still comes to us, until you turn that off.</p>
          <NuxtLink to="/docs/run/self-hosting" class="more">Host it yourself<SiteIcon name="arrow" /></NuxtLink>
        </div>
      </section>
      <section>
        <h2>If this changes</h2>
        <div>
          <p>
            Then so does the date at the top. If it matters to you, we tell you first.
            <a :href="versionsOf('privacy')">Every version</a> is on GitHub.
          </p>
        </div>
      </section>
    </LegalBody>
  </div>
</template>

<style scoped>
.first {
  padding-bottom: 0;
}

.dog {
  width: clamp(200px, 27vw, 350px);
  margin-bottom: -5px;
}
</style>
