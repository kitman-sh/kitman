---
name: Kitman Web
description: The human decision layer for inspectable autonomous work.
register: product
---

# Kitman Design System

## Source of truth

This is how the app is built and why it looks as it does. The colours, the type,
the logo and Kitman itself belong to the whole brand: read the
[brand specification](../../brand-spec.md) first, and take them from
[`packages/brand`](../../packages/brand). The app is the landing page's working
sister: fun at the edges, quick and clear in the middle. A screen with real work
on it is calm, and never louder for being on brand.

| By day                                       | By night                                                         |
| -------------------------------------------- | ---------------------------------------------------------------- |
| ![The Inbox, on white](design/inbox-day.png) | ![A Run with a Question, and Kitman on it](design/run-night.png) |

`app/app.config.ts` supplies Nuxt UI semantic aliases and component defaults.
`app/assets/css/main.css` contains only foundation tokens and shell primitives.
Do not create a second component library or use raw palette utilities in product
components.

New task management and Inbox screens read and write server state through Effect
atoms (`@effect/atom-vue`): a read is an atom tagged with reactivity keys such
as `teams:<workspace>`, `task:<id>` or `team:<id>:tasks`, and a write is an atom
function that invalidates the keys it changes. An edit people expect to see at
once is optimistic (`Atom.optimistic` and `Atom.optimisticFn`): it shows
immediately, and if the server refuses it the pending value is dropped and a toast
names the error. See `app/utils/team-atoms.ts` and `app/utils/task-atoms.ts`.

## Product model and information architecture

The Inbox is the default route, at `/inbox` (ADR-0055). It holds one row per
Task, Run or Proposal the person is told about, newest first: the Task's key or
the subject's title, what happened, who did it, when, and an unread mark. A row
that asks for something carries its action as a button: _Answer_, _Review_,
_Decide_, _Retry_ or _Runner offline_; the row leaves the Inbox once the action
is taken anywhere. Filters show Unread, Snoozed and Done items, and a _For me_ /
_My Teams_ switch shows instead the Runs on Tasks of the person's Teams and Runs
with no Task, in Needs you, Waiting on you, Working and Finished. With nothing
left it says "You're all caught up." A new Notification arrives live and brings
a done or snoozed item back.

The sidebar's order is fixed: Inbox, Review queue, My work and Runs; the Teams;
the Workspace's Visions, Missions, Releases, Views, Loops, Knowledge and
Marketplace; Favourites; and at its foot the Runners, Settings and the member
menu. The Inbox item shows the person's unread count.

My work opens at `/work/my-tasks` (the Tasks assigned to, created by
or followed by the person, latest change first). Each Team's view of its Tasks is at
`/work/teams/KEY`, and each Task's page at `/work/tasks/KEY`,
where an old key resolves and the URL takes the current one. The root route directs
to `/inbox`; no former product route, redirect, alias, or parallel shell is
retained.

A Task has human Members and may select a reusable Loop. Members are people;
Loops are execution configuration. Agents are reusable Loop-step personas and
Kits compose reusable capability and knowledge. A Run is the task execution
root. Task detail keeps members, loop selection, questions, activity, sessions,
artefacts, immutable knowledge manifests, and profile-aware topology distinct.

Knowledge presents provenance, scope, freshness, approval, redaction, and task
application evidence. Marketplace is a governed, versioned discovery and
adoption surface for Kits, Agents, and Loop bundles; adoption must be previewed,
audited, reversible, and backed by real server state.

## Keep it light

Kitman should feel like a fast tool, not a compliance form. Before adding UI,
check it against these rules:

- **Page headings are a title and actions.** No eyebrow kicker, no paragraph
  explaining the page; the rail and tabs already say where you are. Every page
  lies on one sheet of paper (`.kitman-paper`) at the shell's width (`.kitman-page`); only detail pages
  (Task, Mission, Settings) narrow their own column. The title is `text-title`
  in `.kitman-page-heading`. Breadcrumbs, where a page has them, are
  `CommonBreadcrumbs` inside the page's header, its crumbs split by a chevron.
- **Empty and error states are one line.** A title, one sentence, and at most
  one action. Never print request URLs or operation codes.
- **Act directly when the change is reversible.** Archive, attach, approve,
  reject, and restore act on click, offering undo or a restore path where one
  exists. Confirm only what cannot be taken back or that changes every Team
  at once.
- **Confirm inline, naming the consequence.** A destructive control turns into
  a red button that says what happens, such as _Remove Research, with its 14
  Loops_, beside a ghost _Keep_; focus moves to _Keep_ and returns to the
  control. Use `CommonConfirmAction` for a button, or `CommonConfirmPrompt`
  where a menu item or primary action asks; a move target or reason goes in
  its slot. Never confirm in a modal. Where the server refuses the action,
  such as the last member leaving a private Team, disable it and say why.
- **One filled button per screen.** A screen's main action is the only solid
  `primary` button; the header's _New work_ menu (_New task_, _New run_) is outline, and actions repeated on
  rows are `soft` or `ghost`; a form inside a section submits `soft`. A view
  that embeds another (a Run's banner, an Inbox detail, a Task beside its list)
  softens the inner one's main action with `provideMainAction` or
  `CommonMainActionScope`, and that action reads `useMainActionVariant`. A
  view whose parts each bring a main action (a Run's approval card and its
  diff, a tab and the Step beside it) is a `provideMainActionGroup`, so only
  the first-ranked one is filled. An
  action has one label and icon everywhere, such as _New run_ with the play
  icon.
- **A disabled button says why.** Disabled solid and soft buttons turn
  neutral, and ghost and link ones dimmed grey, never a faded colour; each carries
  the reason as its `title`, such as _Name the Secret first_. Only the button
  whose request is running spins; one waiting on it says so, such as _Wait for
  your approval to be recorded_.
- **Destructive actions are red ghost and out of the way.** A row's destructive
  action sits in its overflow menu (…) and a page's in a _Danger zone_ at its
  end; both confirm inline.
- **Ask for the minimum up front.** Forms lead with what is required and put
  the rest behind _More options_.
- **Don't explain governance in the UI.** No banners restating policy
  ("consequence before confirmation", "immutable", "governed"). Show the fact
  that matters, e.g. "3 tasks use this type".
- **One control per job.** Don't duplicate a tab with a button, a select with
  a list, or a title with a second title.

## Component posture

Use Nuxt UI primitives rather than recreating controls:

- `UApp` supplies overlay, toast, tooltip, and color-mode context.
- `UDashboardGroup`, `UDashboardSidebar`, `UDashboardPanel`,
  `UDashboardNavbar`, and `UDashboardToolbar` compose the app frame.
- `UNavigationMenu` or labelled `NuxtLink` rail items provide primary
  navigation. Page-level views use `CommonPageTabs`, one round track with the open view lifted out of it, below the page title; a section's tabs (Loops, Agents, Schedules) come
  from `ShellSectionTabs`, which draws them as links in the same look.
  Filters and option toggles (layout, display, attempt) use
  `CommonFilterChips`; label the groups when a page shows more than one.
- Task detail is a page, not a modal: `/work/tasks/KEY`, which from 1024px also
  opens as a pane beside the list it came from (`?task=KEY`), with _Open full
  page_ and a close button. List and pane scroll on their own; closing the pane
  returns focus to the Task's row. Below 1024px a row opens the page. Use `UModal` for forms, quick create
  included, at every breakpoint. Do not use drawers
  or slideovers.
- Every keyboard shortcut has a visible control that does the same thing and
  shows the key with `UKbd`, such as _New task_ <kbd>C</kbd>. Shortcuts do not fire
  while someone is typing or a dialog is open. Task lists take J/K to move
  between rows, Enter to open, S/P/A/L/T for the row's state, Priority, assignee,
  Labels and Type menus, C to create and ? for the cheat sheet, which the _Keyboard shortcuts_
  button also opens. On an open Task, T opens the sidebar's Type picker. The Inbox takes J/K and Enter the same way, E for _Done_,
  U to toggle _Read_ and H for the _Snooze_ menu (later today, tomorrow, next
  week), each also a button on the row. Enter opens the item beside the list on
  wide screens and in its place on narrow ones, Esc closes it, and the item acts
  in place: S/P/A on a Task, C to reply, R to start a run, and the item's own
  _Answer_, _Retry_ or _Decide_. After _Done_ or _Snooze_ focus moves to the next
  row and Z undoes.
- A Task's Type shows as a coloured chip on its row and in its sidebar. _Start
  run_ starts the Type's default Loop; with none, or one no longer deployed, it
  opens the Loop menu instead. _Settings → Task Types_ edits Types inline:
  colour, name, Outcome, default Loop from the searchable Loop catalog, the
  default, and removal, which names a replacement and how many Tasks move.
- Description and comment editors complete `@` with the Workspace's members; a
  mention tells that person in their Inbox.
- Lists change in place: a row's change shows at once and rolls back with an
  error toast when refused. Live events keep every open view current without a
  reload.
- Prefer grouped rows, list-detail layouts, timelines, steppers, collapsibles,
  and compact status labels over nested cards and dashboard grids.
- `USkeleton`, `UEmpty`, and `UAlert` make loading, empty, stale, unavailable,
  denied, and recovery states explicit. Toasts only confirm an already visible
  outcome.

Every visible action navigates, changes real server state with pending/success/
failure feedback, opens a contextual flow, or explains why it is unavailable.

## Visual tokens

`app/assets/css/main.css` defines every token on `:root` with a matching `.dark`
set, and maps Nuxt UI's semantic aliases onto them: `primary` is ink,
`secondary` is live, and `success`, `warning` and `error` are the done, blocked
and failed roles. Product components use those aliases or the `--kitman-*`
tokens, never raw palette utilities, so a token change restyles every page
without touching a component. The brand's own `--mint`, `--butter`, `--ball` and
so on are for what is the same by day and by night, always with `--ink` on top.

By day the app is a white sheet on mist. By night it is `night` on `ink`, and
Kitman wears its golden coat.

| Token (`--kitman-*`) | Light                      | Dark                       | Use                                           |
| -------------------- | -------------------------- | -------------------------- | --------------------------------------------- |
| `side`               | `oklch(0.974 0.02 169.4)`  | `oklch(0.212 0.04 265.8)`  | Behind everything: sidebar, top bar           |
| `canvas`             | `oklch(1 0 0)`             | `oklch(0.276 0.049 265.3)` | The sheet of paper every page lies on         |
| `card`               | `oklch(0.974 0.003 219.5)` | `oklch(0.31 0.053 265.5)`  | A bounded group on the paper                  |
| `surface`            | `oklch(1 0 0)`             | `oklch(0.252 0.046 265.5)` | A pane or a sticky header on the paper        |
| `elevated`           | `oklch(1 0 0)`             | `oklch(0.31 0.053 265.5)`  | Menus, dialogs, an answer on the asking panel |
| `muted`              | `oklch(0.957 0.005 247.9)` | `oklch(0.33 0.054 265.4)`  | Tab tracks, wells                             |
| `hover`              | `oklch(0.962 0.004 240)`   | `oklch(0.345 0.056 265.3)` | Hovered rows and controls                     |
| `ink`                | `oklch(0.212 0.04 265.8)`  | `oklch(0.974 0.006 220)`   | Text                                          |
| `ink-muted`          | `oklch(0.445 0.035 264.1)` | `oklch(0.8 0.028 262)`     | Secondary text                                |
| `ink-faint`          | `oklch(0.519 0.032 263.3)` | `oklch(0.725 0.034 262.5)` | Timestamps, group labels                      |
| `border`             | `oklch(0.925 0.008 236)`   | `oklch(0.36 0.055 265)`    | Hairlines between rows                        |
| `border-strong`      | `oklch(0.8 0.016 240)`     | `oklch(0.48 0.06 264)`     | Fields, outline buttons                       |
| `primary`            | `oklch(0.212 0.04 265.8)`  | `oklch(0.974 0.006 220)`   | Solid buttons, the chosen filter              |
| `on-primary`         | `oklch(1 0 0)`             | `oklch(0.212 0.04 265.8)`  | Text on them                                  |
| `primary-soft`       | `oklch(0.951 0.039 170.4)` | `oklch(0.37 0.05 200)`     | The selected row                              |
| `link`               | `oklch(0.472 0.089 171.6)` | `oklch(0.89 0.103 169)`    | Links (`text-link`)                           |
| `focus`              | `oklch(0.212 0.04 265.8)`  | `oklch(0.916 0.128 94.1)`  | Focus ring                                    |
| `mono-bg`            | `oklch(0.957 0.005 247.9)` | `oklch(0.235 0.043 265.7)` | Code and Transcript blocks                    |

`primary`, and each status role below, also has a `-soft` background for pills,
banners and the selected row. `scrim`, `shadow-sm` and `shadow` cover overlays
and the few lifted surfaces. A group on the paper is a `card` fill with no
outline; rows in a list have only a hairline between them.

Three of the brand's colours say something:

- **Mint** is where you are (the open sidebar item), what is running, and what is
  done in setup. Sign-in and a lost page stand on it.
- **Butter** is Kitman's pick: _Recommended_ (`.kitman-pick`), and the next step in
  setup. A Team's badge wears it too.
- **Coral** is what waits for you, and only that: a Question's panel and _Needs
  you_, and, while the Inbox has something unread, its count, the dot after its
  title and the ball in Kitman's mouth. A failure is raspberry, and a warning
  honey.

Status roles keep their names; every status shows its glyph and its word, so
colour never carries meaning alone.

| Role                       | Token       | Light                      | Dark                    |
| -------------------------- | ----------- | -------------------------- | ----------------------- |
| Live                       | `live`      | `oklch(0.517 0.1 166.2)`   | `oklch(0.89 0.103 169)` |
| Needs you                  | `attention` | `oklch(0.515 0.171 32.9)`  | `oklch(0.8 0.115 31.7)` |
| Blocked, partial           | `warning`   | `oklch(0.508 0.108 73.3)`  | `oklch(0.87 0.125 88)`  |
| Failed                     | `error`     | `oklch(0.473 0.178 14)`    | `oklch(0.78 0.12 5)`    |
| Done                       | `success`   | `oklch(0.472 0.089 171.6)` | `oklch(0.86 0.09 169)`  |
| Neutral (stopped, offline) | `stopped`   | `oklch(0.445 0.035 264.1)` | `oklch(0.8 0.028 262)`  |

Every ink, status role and link reaches 4.5:1 on side, canvas, card and surface, and
every status role on its own `-soft` background; the focus ring reaches 3:1. On a
Question's panel (`attention-soft`) `ink`, `ink-muted`, links and errors do too;
`ink-faint` does not, so nothing there uses it.
`app/assets/css/contrast.test.ts` checks both sets.

### Kitman

`CommonKitman` is the dog, in the coat for the light it is in; its pose is a class
of the brand's `dog.css`. It shows where it helps, at most once on a screen:

- on sign-in, setup, a lost page, and an empty list: asleep where nothing needs
  you, waiting where there is nothing yet;
- beside a Run (`RunsRunKitman`): doing its Loop's trick while it works, and
  sitting on the Question with the ball in its mouth while it asks;
- on the review page, a hop when the ChangeRequest has merged;
- in the browser tab (`InboxTabIcon`): the ball is in its mouth while the Inbox
  has something unread.

It is decoration to a screen reader (`aria-hidden`), it never stands between a
person and their work, it leaves a phone's Run page to the Run, and it is never
beside a failed Run. Under `prefers-reduced-motion` it stands still.

### Type

Public Sans for UI and prose, Gabarito (`font-display`) for titles, buttons and a
row's title in the Inbox, and JetBrains Mono (`font-mono`) for keys, code and
Transcripts; `@nuxt/fonts` serves all three from our own address.
Tailwind utilities carry the scale (`text-title` and so on):

| Utility        | Size / weight | Use                            |
| -------------- | ------------- | ------------------------------ |
| `text-title`   | 32px / 800    | Page title                     |
| `text-heading` | 21px / 700    | Section, dialog and pane title |
| `text-lead`    | 16px / 600    | Task title in lists            |
| `text-body`    | 14px / 400    | Body and controls              |
| `text-meta`    | 12.5px / 600  | Meta, chips, table heads       |
| `text-label`   | 11px / 700    | Group labels, in sentence case |

### Space, shape and motion

- Spacing steps are 4, 8, 12, 16, 24 and 32px (Tailwind's `1`, `2`, `3`, `4`,
  `6`, `8`), used as gaps rather than margins between siblings.
- Controls use a 12px radius (`--kitman-radius-control`), groups 18px
  (`--kitman-radius-surface`), the paper and the sign-in card 28px
  (`--kitman-radius-paper`), and chips, badges and tabs are round.
- A button lifts 1px under the pointer and gives when pressed
  (`.kitman-button`), with the brand's `--bounce`.
- `--kitman-duration-fast` (120ms) times hover, press and toggles;
  `--kitman-duration-pane` (180ms) times panes, dialogs and toasts; both ease
  with `--kitman-ease`.
- Focus is a visible 3px `--kitman-focus` outline on every control: ink by day,
  butter by night.

Use sentence case, concise titles, one useful orienting sentence, and plain
language that explains condition, consequence, and next safe action. Do not use
decorative gradients, glass panels, terminal styling, animation that is not
Kitman or a live state,
page-sized metric grids, or raw diagnostics as primary content.

## Responsive, motion, and accessibility contract

At desktop, the labelled sidebar is 236px wide, and 56px of icons on a tablet; forms use centred modals. A tall window has room for the Runner's kennel. At tablet and mobile sizes, preserve the primary work surface
behind the same modal interaction, and stack a page's sidebar under its content; at 390px, primary navigation becomes
a bottom bar with an accessible More flow. Boards scroll inside their lanes,
never by widening the app shell. Tables remove low-priority columns before
horizontal scrolling.

Target WCAG 2.2 AA. Every route implements loading, empty, filtered empty,
denied, redacted, stale/reconnecting, pending, validation, conflict, terminal
failure, and success states. Keyboard operation, visible focus, semantic
headings and landmarks, accessible names, status announcements, overlay focus
restoration, touch targets, and drag alternatives are mandatory. Under
`prefers-reduced-motion` both durations drop to 0ms, and the live pulse
(`.kitman-live-pulse`), the streaming cursor (`.kitman-streaming-cursor`), Nuxt
UI spinners, skeleton pulses, the button's bounce and Kitman stop while their text keeps updating; animation
never gates content.

Breakpoints are under 600px (phone), 600 to 1023px (tablet) and 1024px and up
(desktop). Controls are at least 32px on desktop, and 44px on touch pointers
and under 600px. Verify layout and interaction at 390, 834 and 1440px in light
and dark mode. A visual graph must have an ordered accessible list equivalent.
