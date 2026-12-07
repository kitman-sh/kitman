---
name: Kitman Web
description: The human decision layer for inspectable autonomous work.
register: product
---

# Kitman Design System

## Source of truth

This is the production implementation manual. Read it with the
[prototype](../../today-workspace.html), [brand specification](../../brand-spec.md),
and approved [Signal K mark](../../logos/kitman-signal.svg). The prototype establishes
hierarchy, responsive restructuring, and interaction intent; generated product
contracts establish data and authority.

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

The desktop rail order is fixed, and the Inbox item shows the person's unread
count:

1. Inbox
2. Work
3. Agents
4. Decisions
5. Knowledge
6. Marketplace

Work opens on My tasks at `/work/my-tasks` (the Tasks assigned to, created by
or followed by the person, latest change first) and holds the Teams, each Team's
view of its Tasks at `/work/teams/KEY`, and each Task's page at `/work/tasks/KEY`,
where an old key resolves and the URL takes the current one. Settings and the member menu remain at the rail bottom. The root route directs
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
  sits on `canvas` at the shell's width (`.kitman-page`); only detail pages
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
  navigation. Page-level views use `CommonPageTabs`, one `UTabs` link style and
  size, below the page title; a section's tabs (Loops, Agents, Schedules) come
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

Kitman's brand, evolved: cobalt for action, aqua for live agent work and coral
for whatever needs a person. `app/assets/css/main.css` defines every token on
`:root` with a matching `.dark` set, and maps Nuxt UI's semantic aliases onto
them: `primary` is cobalt, `secondary` is live, and `success`, `warning` and
`error` are the done, blocked and failed roles. Product components use those
aliases or the `--kitman-*` tokens, never raw palette utilities, so a token
change restyles every page without touching a component.

| Token (`--kitman-*`) | Light                      | Dark                     | Use                        |
| -------------------- | -------------------------- | ------------------------ | -------------------------- |
| `canvas`             | `oklch(0.982 0.004 255)`   | `oklch(0.17 0.026 265)`  | Page                       |
| `surface`            | `oklch(1 0 0)`             | `oklch(0.205 0.03 263)`  | Cards, panes, rows         |
| `side`               | `oklch(0.966 0.008 258)`   | `oklch(0.185 0.028 264)` | Sidebar                    |
| `elevated`           | `oklch(1 0 0)`             | `oklch(0.245 0.036 262)` | Menus, dialogs             |
| `muted`              | `oklch(0.95 0.011 258)`    | `oklch(0.26 0.036 262)`  | Group headers, wells       |
| `hover`              | `oklch(0.935 0.014 260)`   | `oklch(0.28 0.04 262)`   | Hovered rows and controls  |
| `ink`                | `oklch(0.254 0.057 266.7)` | `oklch(0.965 0.006 255)` | Text                       |
| `ink-muted`          | `oklch(0.47 0.04 262)`     | `oklch(0.77 0.03 260)`   | Secondary text             |
| `ink-faint`          | `oklch(0.54 0.03 260)`     | `oklch(0.63 0.03 260)`   | Timestamps, group labels   |
| `border`             | `oklch(0.905 0.017 258.4)` | `oklch(0.31 0.04 262)`   | Lines                      |
| `border-strong`      | `oklch(0.84 0.025 260)`    | `oklch(0.38 0.045 262)`  | Hovered and dashed lines   |
| `primary`            | `oklch(0.5 0.23 266.2)`    | `oklch(0.72 0.15 266.2)` | Cobalt: action, selection  |
| `on-primary`         | `oklch(1 0 0)`             | `oklch(0.17 0.05 266)`   | Text on cobalt             |
| `focus`              | `oklch(0.64 0.17 266.2)`   | `oklch(0.66 0.17 266.2)` | Focus ring                 |
| `mono-bg`            | `oklch(0.968 0.008 260)`   | `oklch(0.19 0.028 265)`  | Code and Transcript blocks |

`primary`, and each status role below, also has a `-soft` background for pills,
banners and the selected row. `scrim`, `shadow-sm` and `shadow` cover overlays
and the few shadowed surfaces; a bounded surface uses a border **or** a shadow,
never both. The rail keeps its `rail*` tokens until the sidebar replaces it.

Status roles keep their names; every status shows its glyph and its word, so
colour never carries meaning alone.

| Role                       | Token       | Light                   | Dark                   |
| -------------------------- | ----------- | ----------------------- | ---------------------- |
| Live                       | `live`      | `oklch(0.55 0.13 190)`  | `oklch(0.8 0.12 190)`  |
| Needs you                  | `attention` | `oklch(0.58 0.19 32)`   | `oklch(0.79 0.14 32)`  |
| Blocked, partial           | `warning`   | `oklch(0.56 0.13 65)`   | `oklch(0.84 0.12 80)`  |
| Failed                     | `error`     | `oklch(0.55 0.2 20)`    | `oklch(0.75 0.15 20)`  |
| Done                       | `success`   | `oklch(0.53 0.13 155)`  | `oklch(0.78 0.13 155)` |
| Neutral (stopped, offline) | `stopped`   | `oklch(0.52 0.025 260)` | `oklch(0.76 0.02 260)` |

Every ink reaches 4.5:1 on canvas, surface and side, and every status role, the
focus ring and cobalt reach 3:1 on those surfaces and on their own `-soft`
background. `app/assets/css/contrast.test.ts` checks both sets.

### Type

Public Sans for UI and prose, loaded by `@nuxt/fonts` with the system stack as
fallback; system monospace (`--font-mono`) for keys, code and Transcripts.
Tailwind utilities carry the scale (`text-title` and so on):

| Utility        | Size / weight | Use                            |
| -------------- | ------------- | ------------------------------ |
| `text-title`   | 24px / 800    | Page title                     |
| `text-heading` | 19px / 700    | Section and pane title         |
| `text-lead`    | 15px / 600    | Task title in lists            |
| `text-body`    | 14px / 400    | Body and controls              |
| `text-meta`    | 12.5px / 600  | Meta, chips, table heads       |
| `text-label`   | 11px / 700    | Group labels, in sentence case |

### Space, shape and motion

- Spacing steps are 4, 8, 12, 16, 24 and 32px (Tailwind's `1`, `2`, `3`, `4`,
  `6`, `8`), used as gaps rather than margins between siblings.
- Controls use an 8px radius (`--kitman-radius-control`, `rounded-lg`) and
  bounded surfaces 12px (`--kitman-radius-surface`, `rounded-xl`).
- `--kitman-duration-fast` (120ms) times hover, press and toggles;
  `--kitman-duration-pane` (180ms) times panes, dialogs and toasts; both ease
  with `--kitman-ease`.
- Focus is a visible 3px `--kitman-focus` outline on every control in both
  modes.

Use sentence case, concise titles, one useful orienting sentence, and plain
language that explains condition, consequence, and next safe action. Do not use
decorative gradients, glass panels, terminal styling, animated decoration,
page-sized metric grids, or raw diagnostics as primary content.

## Responsive, motion, and accessibility contract

At desktop, retain the labelled 96px rail and use centred modals for forms. At tablet and mobile sizes, preserve the primary work surface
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
UI spinners and skeleton pulses stop while their text keeps updating; animation
never gates content.

Breakpoints are under 600px (phone), 600 to 1023px (tablet) and 1024px and up
(desktop). Controls are at least 32px on desktop, and 44px on touch pointers
and under 600px. Verify layout and interaction at 390, 834 and 1440px in light
and dark mode. A visual graph must have an ordered accessible list equivalent.
