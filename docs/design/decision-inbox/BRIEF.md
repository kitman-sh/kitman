# Decision Inbox and Kitman speaks plainly: planning brief

- Date: 2026-12-19
- Agreed by: the Workspace owner, in a design session with Claude (and agy sparring on Look)
- For: two Plan Runs, Mission A first, then Mission B
- Design: [`index.html`](index.html), an interactive Decision Inbox whose decisions are this design's choices, with after mock-ups at desktop, tablet and phone width
- Evidence: [`audit/REPORT.md`](audit/REPORT.md) (UX audit of kitman.sh, 2026-12-19). The report, the mock-up and some Tasks name files under `audit/crops/` and `audit/screenshots/`: they show a private Workspace and are not in this repository, so read what the caption or the finding says about them
- Rulebook change: [`DESIGN.md.patch`](DESIGN.md.patch), applied by Mission A's first Task
- Updated: 2026-12-26, for [Kitman's new look](#kitmans-new-look)

Every decision in this brief is settled. Where `index.html` offers options, use the option the review chose (see "Review choices" at the end); where none is recorded, use the one marked Recommended.

## Why

The audit found about 80 problems in six themes: internals in primary content, truncation of the wrong things, contradicting statuses, pages explaining themselves, inconsistent page anatomy, and broken responsive layouts. An earlier Mission, _Web app UX/UI polish_, closed 56 Tasks and the debt came back. DESIGN.md already held most of the broken rules.

The findings are not 80 bugs. They are symptoms of five missing pieces:

1. **Narrator**: no single place turns domain data into words, so every component prints raw events, ids, ISO times and step paths.
2. **Status projection**: each surface computes its own status, so the Inbox, the Runners page and the sidebar disagree.
3. **Entity row and page frame**: each page builds its own rows and header, so truncation, key styles and title positions differ.
4. **Guards**: the rules are prose; few fail a build.
5. **The factory**: Build never looks at what it rendered, so agent-written explanations and apologies ship.

The Inbox also fails its job: 508 notifications, 347 of them one Runner. The Decision Inbox replaces it: a ranked queue of only the decisions that need a person, each composed by the agent that asks, with PMs answering everything they can.

## Kitman's new look

Kitman got its own look on 2026-12-26, after this design was agreed. What the design decides about layout, words and behaviour did not change; what it looks like did. `index.html` and `DESIGN.md.patch` show the new look, and where a Task, the audit or a mock-up says otherwise, this is right:

- **Where the look comes from**: [`brand-spec.md`](../../../brand-spec.md), `packages/brand` (colours, the dog, the wordmark) and [`apps/web/DESIGN.md`](../../../apps/web/DESIGN.md). Build with the app's tokens and components, never with colours read from the mock-up.
- **Colours have jobs**: coral is what waits for you, and only that; butter is what Kitman would pick (_Recommended_) and a Team's badge; mint is where you are and what is running; ink is words and the one solid button. Nothing is told apart by hue alone.
- **Missions** have four colours that say nothing else (`--kitman-mission-1` to `-4`), for the meter, the bar before a decision and the caught-up chart. A fifth Mission, and a decision without one, are grey with the name beside it.
- **Kitman, the dog**, is on the screen at most once: on the asker's question with the ball in its mouth while the decision waits for you, and asleep when you are caught up. It leaves a phone's screen to the decision.
- **The count, the dot after _Inbox_ and the ball in the browser tab** follow the decisions that need you, not unread notifications.
- **Addresses**: the app is served at `/` in development and below `/app` in production (`NUXT_APP_BASE_URL`). Links go through the router or `useAppAddress`, never through a path written from the root.

## Vision and Missions

- **Vision**: _People decide, agents do the rest_.
- **Mission A, _Kitman speaks plainly_**: the five primitives, every audit finding, and the factory. Lands on `master` Task by Task. The factory slice comes first, so the UI Tasks land through Look.
- **Mission B, _Decision Inbox_**: depends on Mission A's Narrator, status projection and entity row. Builds on `integration/decision-inbox` and lands in one go, because a half-replaced Inbox is worse than either. The planned Mission _Agent chat in Kitman_ folds into it.
- **Plan Runs**: A first. B starts once A has Tasks, with A's Mission id in its context, so B's Tasks depend on A's instead of re-planning them.

## Mission A: Kitman speaks plainly

### A0. The factory (first)

Kitman never decides which tools people use. It owns three contracts and our Kit makes its own choices on top of them.

1. **Surfaces in `defineRepository`** (a new ADR amending ADR-0112). `surfaces` replaces `commands.start` in a clean cutover; nothing reads `start` yet. A surface is something a person sees and how to bring it up:

   ```ts
   surfaces: {
     web: {
       up: { command: 'bun run --cwd apps/web dev --port $PORT' },
       ports: ['PORT'],                       // Kitman allocates a free port per named variable: none, one or several
       ready: { module: './tools/surfaces/ready.ts' },
       address: 'http://localhost:$PORT',     // opaque to Kitman: a URL, a simulator id, a window title
       prepare: { module: './tools/surfaces/qa-sign-in.ts', secrets: ['QA_PASSWORD'] }, // writes into $KITMAN_SURFACE_STATE
       capture: { module: '@kitman-sh/capture-agent-browser' },
       paths: ['apps/web/**', 'packages/ui/**'],  // required
       guide: 'apps/web/DESIGN.md',
       variants: { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 }, dark: { colorScheme: 'dark' } },
       skills: ['agent-browser'],             // optional hint for agents exploring by hand
     },
   }
   ```

   - Every hook (`up`, `ready`, `prepare`, `capture`) is `{ module } | { command }`, stated explicitly, never inferred from the string. A module exports a typed `defineCapture` / `defineReady` / `definePrepare` function that the `kitman` binary runs after `setup` with the repository's dependencies. A command speaks the same contract as JSON over stdin and stdout, for any language. The config stays a plain value (ADR-0112 §2, §4).
   - Capture contract: in `{ address, stateDir, outDir, targets: [{ id, locator }], variant }`; out `{ captures: [{ target, variant, status: 'captured', file, mediaType } | { target, variant, status: 'missing' }], problems: [{ target?, message }] }`. `locator` and `variant` are opaque to Kitman; `defineCapture<Variant, Locator>` types them.
   - `paths` is required: no surface or no matching path means no Look and no cost.
   - `surfaces` accepts `false` in `extends` to remove an inherited one, and `sandbox.services` may name surfaces as well as checks.
   - Without surfaces there is no visual review; onboarding offers to add one when the model sees a frontend.

2. **SDK primitives** (`@kitman-sh/sdk/loop`), composable by any Loop: `changedSurfaces()`, `surface(name)` (scoped: ports, services, up, ready, prepare, teardown), `capture(surface, { targets, variants })`, `captureBaseline(shots, { at: 'base' })` (settled head only, isolated worktree and services, cached by commit and config digest; new pages come back `missing`), and `agent(name, { surfaces })`, which hands an agent the address, state and skills. Mind the existing `compare` export.
3. **Look in Build**: runs inside the review rally (`rallied.ts`), after verify and alongside review, only when the diff touches a surface's `paths`; skipped on fix rounds that did not touch them. Its findings use the existing Finding and Rebuttal types and review's severities. P1 is only an objective defect (console or page error, overflow, clipping, overlap, contrast, leaked internals) or an explicit breach of the guide, never taste. Before/after pairs go on the ChangeRequest and into the merge decision's before/after block.
4. **Our choices as packages**: capture packages for agent-browser and agent-desktop, published like any other, extended or imported by repositories.
5. **Kitman's own repository is the first user**: its `kitman.config.ts` declares the `web` surface with a QA seed and a test sign-in.
6. **Weekly UX patrol**: a Loop on a Schedule that composes `surface` (or a deployed address), `agent` and `capture` over every page and files Tasks for what it finds. The planned Mission _Patrol sites in a real browser_ folds in here.
7. **Guards in the web suite** (DOM tests over mounted pages at 390, 834 and 1440px):

   | Guard                    | Fails when                                                                                                             |
   | ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
   | `no-raw-identifiers`     | Visible text holds a UUID, an ISO timestamp, a dotted or snake_case event name, a source location, or a scheduler line |
   | `keys-never-truncate`    | An element marked as an entity key overflows at any width                                                              |
   | `titles-render`          | An entity row's title box is narrower than 40% of the row at 390px                                                     |
   | `one-page-frame`         | A page renders its title outside `CommonPageFrame`, or has no `h1` or two                                              |
   | `no-heading-paragraph`   | A paragraph sits between the page title and the first content block                                                    |
   | `no-drawers`             | A page uses a slideover or drawer                                                                                      |
   | `no-sideways-scroll`     | The page or a table scrolls horizontally at 834 or 390px                                                               |
   | `status-from-projection` | A component derives an entity status instead of reading the projection                                                 |

### A1. Narrator

`useNarrator` (and its server counterpart where text is composed there) turns events, ids, times and step paths into words: "PM released 6 Tasks from Backlog to Ready: nothing blocks them · 5h ago". Runs of the same event group into one line. Times render relative with the exact time in a tooltip. Browser tab titles use names. Raw values live behind _Details_ or _Show Loop outline_.

### A2. Status projection

One projection per entity, computed on the server and read everywhere: `{ state, word, reason?, since, action? }`, `state` one of the status roles. Covers Runner, Run, Task, Mission and Release. A slowed Runner is its own state, _Slowed_, with its reason and _See load_, in the sidebar ("1 Runner slowed"), the Runners page and any decision. A Running Run never shows a queue position; a queued one says "Queued · 3rd, behind 2 Builds"; _Succeeded_ with a retried Step says "1 retry".

### A3. Entity row, page frame, tables

- `CommonEntityRow`: glyph, key (mono, muted, never shrinks), title (ink, shrinks first, two lines on a phone), chips and assignee drop under 520px; no empty avatars, no lone priority dot.
- `CommonPageFrame`: a crumb row that is always there, the title as `h1`, actions with one filled button, tabs. No paragraph under the title. One create entry: the header's _New work_ menu with _New task_ and _New run_; pages drop their own copies.
- Tables declare a priority per column and drop the lowest first as their container narrows (Runs: Started, then Steps, then Time; Run and Status never).

### A4. Surfaces and pages

Apply the primitives to every page, starting with the eight worst: Mission (Activity narrated and collapsed at the end), Run Steps (Steps that ran, outline behind a toggle), Task sidebar (Target branch like every other field), Runs list, Releases (latest version, date, what is waiting, _Release now_), Runners, Team Tasks rows on a phone, and the Inbox's shared bugs. Pages with no clear job: Schedules become a column on Loops, Views suggests the most active Team, the Review queue folds into the Inbox in Mission B.

### A5. Apply DESIGN.md.patch

Apply [`DESIGN.md.patch`](DESIGN.md.patch) in Mission A's first UI Task, so later Builds and Look judge against the new rules.

## Mission B: Decision Inbox

1. **The decision schema** (the ADR that replaces ADR-0055): a question; options, each with a consequence and an optional preview block; the asker's recommendation and why; a body of typed blocks the asker composes (`options`, `image`, `table`, `chart`, `before-after`, `diff`, and `artifact`, a sandboxed escape hatch); what happens if nobody answers (`{ waits: true }`, or for a reversible choice `{ applies: optionId, on: date }`, never for anything irreversible or `humanOnly`); the work it blocks; the Run it waits on; the named main action. Loops never branch on words: answers are validated options or schemas.
2. **Clean cutover**: every Loop that asks a person something (Build Questions, Shepherd review, Release, PM, Plan) emits the schema in one Kit release; the Inbox renders only the schema.
3. **PMs answer first.** A decision goes to its Mission's PM, then its Vision's PM, then a person. `PmAnswer` / `PmHandOn` in `pm-mission.ts` become the attention filter. `PmQuestionKind` gains `taste` (what people see or read, with no guide section or Decision covering it) and `direction` (a Vision's end goal, a Mission's Promise or scope, the long-term plan). Every PM answer cites its precedent: a Decision, a guide section or the Mission's text. Taste without precedent and every direction question go to a person. PMs read the Workspace's taste memories and may answer taste from clear precedent; never direction.
4. **The decision log**: every settled decision, by a person or a PM, is a Decision record on its Mission or Vision (question, choice, who, why, kind, what it replaces, write-backs), shown as the Mission page's _Decisions_ section and built on the existing `decisions` namespace. PMs answer from it.
5. **Write-back**: after a person decides, the PM owning the subject updates the Mission's Problem, scope or Promise and the Vision's description, re-plans affected Tasks, and proposes a taste memory or a guide or ADR change when the decision generalises. The Vision PM handles decisions across Missions. The closed decision lists what changed.
6. **The Inbox UI** (as `index.html` shows): tabs _Needs you_, _In progress_, _Closed_; no event notifications.
   - **Held work leads.** The queue opens with the number of Tasks waiting on the person's decisions and a meter with one segment per decision, sized by the Tasks it holds and coloured by Mission. Deciding turns the segment into released work. A line under it says how many decisions the PMs answered without the person and links to them.
   - **Rows** show the Mission, title, one-line ask, Tasks held, age and kind (_Taste_, _Direction_, _Scope_).
   - **A decision is a conversation with the agent that asked.** Its first message is the question and the recommendation, with the blocks it composed: _Today_ evidence (opens full size) and the options compared side by side, previews switched together between desktop, tablet and phone width. The decision says why the PM handed it on ("taste: no guide section says where activity goes").
   - **Replies change the decision.** The composer steers the Run that asked (the PM reads along); suggested replies ("Why not B?", "Show them on a phone", "Draft a mix of A and B"). Asking for a change returns a new option card, marked _From your reply_, selected for comparison.
   - **One named action**: _Use A_ follows the selected option; Enter uses it, 1–9 select, J/K move, R replies, Z undoes. After acting the next decision opens and a toast says how many Tasks can move.
   - **Caught up** shows merged Tasks per day by Mission, with the days the person decided marked, instead of an empty page.
   - _Closed_ shows PM answers with their precedent and _Overturn_; an overturn becomes precedent and a taste memory proposal.
7. **Ranking**: by the Tasks a decision holds, then age; the count shows on the row. Learned ranking is a later Mission.
8. **Decisions close themselves** as _No longer needed_ when the Run they wait on ends, is replaced, or the question stops applying.
9. **Phone**: a primary target, one decision per screen, options swipe side to side, the composer and named action fixed above the bottom bar.
10. **Rail**: the Review queue and the _Decisions_ item go; Questions and Proposals fold in.

Out of scope, noted so the schema allows them later: push-to-talk voice replies, outside sources (GitLab comments, email, Slack), learned ranking.

## Audit findings by primitive

Every finding maps to a primitive or is a one-off. Numbers are the audit's P1 rows.

| Finding                                                                                                                           | Primitive                                                | Mission |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------- |
| P1 #1 titles vanish at 390px                                                                                                      | Entity row                                               | A       |
| P1 #2 keys truncate before titles                                                                                                 | Entity row, guard                                        | A       |
| P1 #3 review chips truncate, title repeated                                                                                       | Entity row; Review queue goes                            | A, B    |
| P1 #4 Mission opens with raw event log                                                                                            | Narrator                                                 | A       |
| P1 #5 Run Steps show Loop source                                                                                                  | Narrator                                                 | A       |
| P1 #6 Target branch field broken                                                                                                  | Page frame (sidebar field)                               | A       |
| P1 #7 Inbox pane overflows                                                                                                        | Decision Inbox                                           | B       |
| P1 #8 Runner health contradicts                                                                                                   | Status projection                                        | A       |
| P1 #9 Run status and subtitle disagree                                                                                            | Status projection, Narrator                              | A       |
| P1 #10 Schedules empty state contradicts list                                                                                     | One-off (Schedules join Loops)                           | A       |
| P1 #11 Releases lists no releases                                                                                                 | One-off (Releases page)                                  | A       |
| P1 #12 Mission overflows at 390px                                                                                                 | Page frame, guard                                        | A       |
| P1 #13 Runs table scrolls at 834px                                                                                                | Table column priority                                    | A       |
| P1 #14 Loop Recent Runs skeleton for 7s                                                                                           | One-off (query)                                          | A       |
| P1 #15 Runner drawer                                                                                                              | Page frame, guard                                        | A       |
| P1 #16 hydration mismatches                                                                                                       | One-off (check in a clean profile first)                 | A       |
| P2 Global shell: two create buttons, Workspace and Team naming, 3-letter avatars, 99+ badge, redundant wording, nested main, tab titles       | Page frame, Narrator; badge goes with the Decision Inbox | A, B    |
| P2 Inbox (link-blue titles, always-on icons, misaligned rows, two filter rows, Runner item, pane repeats)                         | Decision Inbox                                           | B       |
| P2 Review queue                                                                                                                   | Decision Inbox                                           | B       |
| P2 My work empty Assigned                                                                                                         | Empty states (one line)                                  | A       |
| P2 Team Tasks toolbar, glyphs, avatars, gap, key style, two settings entries, Board, small controls                               | Entity row, page frame, one filled button                | A       |
| P2 Task detail                                                                                                                    | Page frame, entity row                                   | A       |
| P2 Run detail (nine meta items, duplicated tokens, jargon, breadcrumb, Stop, `program:`)                                          | Narrator, page frame, status projection                  | A       |
| P2 Runs list (wide Run column, step paths, Search files tab)                                                                      | Table priority, Narrator, page frame                     | A       |
| P2 Missions and Visions (empty columns, raw keys, no completion, mixed controls, two Release sections, Project heading, Vision ×) | Narrator, status projection, page frame                  | A       |
| P2 Loops, Agents and Schedules                                                                                                    | Page frame, entity row; Schedules join Loops             | A       |
| P2 Knowledge, Marketplace, Views                                                                                                  | Page frame; Views empty state                            | A       |
| P2 Runners                                                                                                                        | Status projection, Narrator                              | A       |
| P2 Settings                                                                                                                       | Page frame                                               | A       |
| P2 Shortcuts dialog                                                                                                               | One-off                                                  | A       |
| P3 all                                                                                                                            | Page frame, entity row, guards; polish Tasks             | A       |

## Constraints

- Format with oxfmt and lint with oxlint; never prettier.
- Branch on validated schemas and options, never on matched words.
- No magic numbers in settings: explicit states such as _Waits for you_.
- Clean cutovers (ADR-0037): no compatibility paths for `commands.start` or free-text Questions.
- Kitman never chooses people's tools; our choices ship as packages.
- Every new noun goes in CONTEXT.md; every decision above that changes architecture gets an ADR (Surfaces amending ADR-0112; the Decision Inbox replacing ADR-0055; PM routing and the decision log).

## Review choices

Filled in from the design review in `index.html` before the Plan Runs start.
