# Kitman web app — UX/UI audit

- **Date:** 2026-12-19
- **Target:** https://kitman.sh (production), one Workspace
- **Tool:** agent-browser 0.43 (own Chrome, copy of the Default profile for sign-in)
- **Viewports:** 1440×900 in light and dark, 834×1112 (tablet), 390×844 (phone)
- **Measured against:** `apps/web/DESIGN.md` and `apps/web/PRODUCT.md`, plus general UX practice

Screenshots are in `screenshots/`, close-ups of the worst problems in `screenshots/crops/`, and accessibility snapshots in `snapshots/`. Each finding names its evidence.

Severity:

- **P1:** broken, wrong or misleading.
- **P2:** works, but is cluttered, confusing or against the design system.
- **P3:** polish.

---

## Summary: the six themes

1. **Internals leak into the main content.** The Mission page opens with about 50 lines of raw event log: ISO timestamps, UUIDs and `task.state_changed`. A Run's _Steps_ tab shows the Loop's source outline (`on failure src/build.ts:876`, `input.words === undefined && …`). The Inbox shows `CPU PSI some=29.5%`. Run rows show scheduler internals and step paths (`implemented/reproducing`). DESIGN.md forbids "raw diagnostics as primary content".
2. **Truncation is applied to the wrong things.** Task keys collapse to `KIT-10…` and `K..` before titles do. Review-queue type chips read `Q.`, `Cha…`, `C.`. On a phone, rows lose their Task title completely.
3. **Status signals contradict each other.** The Inbox says _mk-desktop needs attention_ while the Runner page and the sidebar say _Online_ and _All Runners online_. A Run is _Running_ while its subtitle says _#9 in the queue_. A _Succeeded_ Run shows _1 failed_. A red failure icon sits next to _Shepherd finished_.
4. **Pages explain themselves instead of acting.** Several pages have explanatory paragraphs (Runners, Knowledge, Marketplace, Board, Schedules, Mission's second _Release_ section). One page explains a missing feature: "Kitman lacks what a Release published…". DESIGN.md says page headings are a title and actions, with no explaining paragraph.
5. **Inconsistent page anatomy.** Some pages have a breadcrumb and some don't, so the title sits at y=144 on some and y=169 on others. Keys are bold sans-serif in the Inbox and monospace in lists. Dates mix "1h ago", "Dec 7, 12:52 AM" and ISO format. Loops are Title Case while Agents are lowercase slugs. Two create buttons (_New work_ and _New run_) sit on most pages.
6. **Responsive layout breaks.** On a phone, Task titles vanish and the Mission page overflows sideways. On a tablet, the Runs table scrolls horizontally and the rail loses its labels. DESIGN.md requires dropping columns before scrolling and keeping a labelled rail.

---

## P1: broken, wrong or misleading

| #   | Where                      | Finding                                                                                                                                                                                                                                                                                                                                                                                                                       | Evidence                                                                                                   |
| --- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 1   | Team Tasks, 390px          | **Task titles disappear.** Rows that carry a _Waiting on KIT-…_ chip show only the key, the chip, a tag icon and `…`. The title is gone, and so are the state and priority icons. The list cannot be used on a phone.                                                                                                                                                                                                         | `crops/F07-mobile-task-titles-missing.png`, `50-m390-team-tasks.png`                                       |
| 2   | Inbox, every width         | **Task keys truncate before titles.** You get `KIT-10…`, `KIT-1…`, and on a phone `Kl…` or `K..`. The key is the identifier and must never truncate; the title should.                                                                                                                                                                                                                                                        | `crops/F01-inbox-key-truncation.png`, `50-m390-inbox.png`, `60-t834-inbox.png`                             |
| 3   | Review queue               | **Type chips truncate to nonsense:** `Q.`, `Cha…`, `Chan…`, `Ch…`, `C…`, `C.`. Each row's title and subtitle repeat the same Task line (`KIT-729 A Release whose gate…` twice).                                                                                                                                                                                                                                               | `crops/F02-review-queue-truncated-chips.png`                                                               |
| 4   | Mission detail             | **The first thing under the header is a raw event log.** About 50 lines like `2026-12-19T14:14:09.166Zrun.question_askedmission 01a23bf5-…: Read task.state_changed`. There is no space between timestamp, event and subject, and states appear as UUIDs (`pickup state 01a15579-…`). The page's real content (Problem, Decisions, Tasks) starts about 1,500px down. The page is about 8,000px tall.                          | `crops/F04-mission-raw-event-log.png`, `23-mission.png`, `23b-mission-mid.png`                             |
| 5   | Run detail and Loop detail | **Steps show the Loop's code, not the work.** The top entries are `on failure src/build.ts:876` twice, `tried`, `branch`, then the raw conditions `input.words === undefined && input.taskId === undefined` and `input.outcome === 'performance'`, and branches marked _Not taken_. The steps a person cares about (implement, review) are buried several levels down.                                                        | `crops/F05-run-steps-show-source-code.png`, `20-run-running.png`, `21-run-queued.png`, `25-loop-build.png` |
| 6   | Task detail sidebar        | **The _Target branch_ field is broken.** Its label appears twice: once in the label column, vertically centred against a 7-line block, and once as a bold heading inside the value column. The input is a monospace italic placeholder cut off at `Its Milestone's or`. It has its own _Save_ button, unlike every other field, plus a 5-line help paragraph.                                                                 | `crops/F03-task-target-branch-field.png`, `22-task-KIT-1060.png`                                           |
| 7   | Inbox split pane           | **The detail pane overflows sideways.** The Task title is cut mid-word ("…leaves the Tas") and the ChangeRequest line is clipped ("…a hand-made tag alrea").                                                                                                                                                                                                                                                                  | `crops/F06-inbox-pane-clipped.png`, `34-inbox-item-open.png`                                               |
| 8   | Runner health              | **Contradictory health.** The Inbox's top item is _mk-desktop needs attention_ (347 occurrences, CPU contention). Meanwhile the Runners page shows a green _Online_, the drawer shows _Online · Credential active_, and the sidebar shows _All Runners online_. The attention state appears only in the Inbox.                                                                                                                | `01-inbox.png`, `14-runners.png`, `38-runner-click.png`                                                    |
| 9   | Runs list                  | **Status and subtitle disagree.** _Running_ rows say "#9 in the queue, behind 3 Runs…". A _Succeeded_ Run shows `19/20 · 1 failed`. In the Inbox, KIT-1004 has a red failure icon with _Shepherd finished_.                                                                                                                                                                                                                   | `04-runs.png`, `01-inbox.png`                                                                              |
| 10  | Schedules                  | **The empty state contradicts the list.** It says "No Team has a Schedule yet." and then lists _Hindsight · weekly on Mon at 10:00_ and _Sweep · weekly on Mon at 07:00_. Nothing says whether those are on, offered or off, and there's no control.                                                                                                                                                                          | `crops/F09-schedules-contradiction.png`, `27-schedules.png`                                                |
| 11  | Releases                   | **The Releases page lists no releases.** It shows two repository names with a small `gitlab.com · default branch master` label above each. There is no latest version, date, status or _Release now_. Inside a repository, a stale `feature/KIT-493` branch with 63 ChangeRequests leads the page, followed by an apology: "Some may already be released: Kitman lacks what a Release published after they merged contains…". | `09-releases.png`, `crops/F08-release-apology-text.png`, `24-release-repo.png`                             |
| 12  | Mission detail, 390px      | **Horizontal overflow.** The property row (Lead, Target date, Visibility, Teams) runs to x=768 on a 390px screen. The PM table and event log are clipped at the right edge.                                                                                                                                                                                                                                                   | `50-m390-mission.png`                                                                                      |
| 13  | Runs table, 834px          | **The table scrolls sideways** (1068px of content in a 666px container) instead of dropping low-priority columns, which DESIGN.md requires.                                                                                                                                                                                                                                                                                   | `60-t834-runs.png`                                                                                         |
| 14  | Loop detail                | **_Recent Runs_ stays as skeletons for about 7 seconds** on every visit.                                                                                                                                                                                                                                                                                                                                                      | `25-loop-build.png` (loading), `25b-loop-build-loaded.png`                                                 |
| 15  | Runner detail              | **It opens as a right-hand slide-over drawer.** DESIGN.md says: "Do not use drawers or slideovers." The Runner row also isn't a link (no `href`), although the page text says "open one to see and change what it can do".                                                                                                                                                                                                    | `38-runner-click.png`                                                                                      |
| 16  | Console                    | `Hydration completed but contains mismatches` was logged 3 times while browsing (Nuxt SSR/client mismatch). `Error restoring session … Transport request timed out` was logged 6 times; this one may come from a browser extension in the copied profile and needs checking in a clean profile.                                                                                                                               | console log                                                                                                |

## P2: cluttered, confusing or against the design system

### Global shell

- **Two create buttons on most pages.** The header has _New work_ (outline), and each page adds its own solid button (_New run_ on the Inbox, Runs and Loops; _New task_). _New work_ opens a menu with **one** item, _New task_. A one-item dropdown should be a button. DESIGN.md says the menu has _New task_ and _New run_. (`30-new-work-menu.png`)
- **Workspace and Team share one name.** The header switcher shows the name, and the sidebar lists a Team with the same name. It's unclear which of the two you're in.
- **Team avatars are 16px squares with 3-letter text** (`INF`, `KIT`, `KRO`, `PIL`). That text is unreadable; use a colour plus one letter, or nothing.
- **The Inbox badge shows `99+` while the real count is 508** (from the accessible name). There is no _Mark all read_, and one item has collapsed 347 notifications. The Inbox is effectively unmanageable.
- "All Runners online · 1 online" is redundant wording.
- The top bar is mostly empty space between the Workspace switcher and search.
- **Nested `<main>` elements** on most pages; there is a `main` inside `main`. The Task and Mission pages have **no `<h1>`**.
- Browser tab titles: Run pages are titled `Run 01a28dfc-14dc-…` (a UUID), Mission pages `Mission - Kitman` (not the Mission's name), and the Loop page `Loop build` (a lowercase slug).

### Inbox

- **Every title is link-blue.** The whole list reads as a page of links, with no hierarchy between key, title and event. Titles should be ink-coloured, with the key muted.
- **Three action icons (read, snooze, done) are always visible on every row,** about 60 icons per screen. Show them on hover or focus, as the keyboard shortcuts already allow.
- **Read and unread rows don't line up.** The unread dot takes up layout space, so read rows shift 16px left. (`crops/F10-inbox-read-unread-shift.png`)
- **The time column moves** depending on whether a _Retry_ pill is present (10h ago at x≈1195, 1h ago at x≈1250).
- **Two stacked filter rows:** _For me / My Teams_ tabs, then the chips _Inbox / Unread / Snoozed / Done_. An _Inbox_ chip on the _Inbox_ page is redundant; call it _All_.
- The Runner attention item has no action (_Open Runner_, _See load_). It shows raw PSI text and an unexplained `347`.
- The detail pane repeats the title three times (_What changed · KIT-1002_ → _Shepherd finished / KIT-1002 A Release…_ → the Task header). It has no border, while the list next to it is a bordered card.

### Review queue

- The date sits on its own line for older items ("Nov 28, 8:01 PM") but on the right for newer ones ("6d ago"), so row heights vary.
- The question appears twice in the detail: once as the 19px heading and again in bold body text.
- Three-week-old questions about a missing checkout are still at the top. Stale items need expiry or a "still relevant?" step.

### My work

- _Assigned_ shows only a collapsed **Done 12** group, with no message such as "Nothing open is assigned to you". Only the _Runs_ tab shows a count.

### Team Tasks (list and board)

- **The toolbar has nine controls, three of them filled:** _Active_ chip (dark), _List_ toggle (dark), _New task_ (blue). There are also _Filter_, _State_, _Manual_, _Triage_, _Board_ and _Save view_. DESIGN.md says one filled button per screen.
- Priority glyphs are tiny bar fragments, and "no priority" renders as a lone `.` that looks like a rendering glitch.
- Every unassigned row shows an empty person icon in the assignee column. That's noise.
- Titles truncate at about 490px while there's a 70–150px gap between the label chips and the assignee column.
- The key style here is monospace grey (`KIT-220`); in the Inbox it's bold sans-serif in link colour.
- Two settings entry points (the gear in the header and _Settings_ under the Team in the sidebar).
- **Board:** the page title changes from _Tasks_ to _Board_, and the breadcrumb to _Kitman > Board_. Every card has a `→` button. A help sentence sits under the toolbar. Long card titles are clamped mid-sentence with no ellipsis (KIT-452 ends "…retries and wasted work, a"). The lane scroll chevron overlaps cards. (`39-team-board.png`)
- 82 controls under 24px tall in the list (checkboxes, glyph buttons), against DESIGN.md's 32px minimum on desktop.

### Task detail

- The _Assignee_ control shows _Build agent_ and then repeats it as a chip (_Build agent · Queued_) underneath.
- Header actions sit above the title in the breadcrumb row. _Move to Team…_ includes a literal ellipsis, and the _Start run_ split button is the only filled control.
- The _Runs_ card is a large tinted box holding one line (_Queued · Build · Evidence (0)_).
- Labels in the sidebar are vertically centred against tall values (_Assignee_, _Target branch_), so they float.

### Run detail

- **Nine metadata items in three lines.** Token usage appears twice with identical numbers ("Tokens with Child Runs: 235,133 input…" and "Tokens, the Run's own: 235,133 input…"). "Input: taskId from the Run; outcome from the Run" and "Lands: On master, from the Workspace" are jargon.
- The breadcrumb ends with a meaningless _Run_ (`Runs > KIT-1056 > Run`).
- _Stop_ is a prominent red outline button in the header. DESIGN.md says destructive actions are red ghost and out of the way.
- On a queued Run, the waiting banner starts with `program:` ("program: #29 in the queue…"), and a _Live_ dot shows even though nothing is running.

### Runs list

- The _Run_ column is about 290px wide, so titles wrap to 3–4 lines plus 2–3 lines of scheduler text. _Steps_, _Time_ and _Started_ get a lot of space for a few words each.
- Raw step paths appear under titles: `In rallied/reviewed/review`, `In implemented/reproducing`.
- _Search files_ is a tab next to _Runs_; it's a different tool, not a view of Runs.

### Missions and Visions

- In the Missions list, _Health_ is "No update", _Lead_ is "No lead" and _Target_ is "—" in every row. That's three columns with no information. _Teams_ shows the raw key `KIT`, not the Team name.
- The Visions page has an identical grey "No update" badge on all 8 Missions. The Vision's description contains a Runner UUID.
- Visions lists 8 Missions, 3 of them at 100%, but Missions › Active shows 3. 100%-done Missions are never marked complete.
- On the Mission page, the property row mixes control types and heights: native `mm/dd/yyyy` date input, a _Health_ badge that isn't a control, and _Teams_ as a bare key. The labels are misaligned (_Health_ and _Teams_ sit 5px higher).
- The Mission page has **two "Release" sections**. The second is a 5-line governance explanation. There's an outdated heading "Also in this **Project**" (Project was renamed Mission). The Vision chip has an × that unlinks it in one click.
- A solid _Write update_ button sits halfway down the page.

### Loops, Agents and Schedules

- The _Loops / Agents / Schedules_ tabs appear on a Loop's **detail** page between the header and the content, so they look like tabs of the _Build_ Loop.
- Every Loop row has a soft _Run_ button, and there's also a solid _New run_ in the header. "Layer Workspace" repeats on every row, even though the filter already says _Workspace layer_. Rows are 124px tall.
- Every Agent row has its own _Open Agent_ button instead of the row being the link. "Harness Default · Model Default" repeats on every row.
- On the Loop page, the right-hand cards stick out 18px past the page gutter. The _Input_ card shows the raw schema (`epic object, optional`). The _Recent Runs_ column is about 170px wide, so titles wrap to 5 lines.
- _Workspace layer_ is an unexplained term in the page header.

### Knowledge, Marketplace and Views

- Knowledge and Marketplace have subtitles, against DESIGN.md. On Knowledge, the _Workspace layer_ select is misaligned with the title.
- Knowledge shows one memory in a card; its metadata repeats _Workspace_ twice ("Workspace" chip and "The Workspace").
- On Marketplace, cards have different actions. _Go-to-Market_ has only _Details_ and no way to add it. _Software Engineering_ has _Check for updates_, _Pin 0.135.1_ and `…`, but no _Details_. _Add to_ sits far from the search box. The npm name wraps.
- Views' empty state suggests _Open Infra Tasks_, a Team with **0** Tasks, while _Kitman_ has 398.

### Runners

- The _Working on_ column shows two keys per line (`KIT-1039 KIT-1027`) and raw step paths (`implemented/implement`).
- The _Shared Runner_ button doesn't say what it does.

### Settings

- **Three navigation levels on screen** (app rail, settings list of 20+ items, content). _Task Types and templates_ wraps to two lines.
- The page is titled _Profile_ and then _Your profile_: two titles.
- The avatar is a raw URL text field; there's no upload or "use GitHub avatar".
- _Save profile_ (solid) and _Discard changes_ show before anything has changed.
- The user menu has both _Profile_ and _Set up Kitman_, for a fully set-up Workspace, alongside the _Settings_ link right below it.

### Keyboard shortcuts dialog

- The _Does_ column starts at different x positions in the _Anywhere_ and _On this page_ tables. The dialog is pinned 32px from the top and its content is cut off at the bottom. (`33-shortcuts.png`)

## P3: polish

- Placeholders are italic everywhere (_Search by Task or Loop_, _What needs doing?_, _Describe the work._). Italic placeholders read as content.
- On Runs, Loops and Inbox there's a double line between the tab bar and the list (two 1px borders about 25px apart).
- On a phone, the top bar repeats the page title that also appears right below it (_Inbox_ / **Inbox**).
- The Inbox count badge is grey on desktop and coral on mobile.
- On a tablet, the rail collapses to unlabelled icons. Team icons become identical blue squares. DESIGN.md asks for a labelled rail at desktop and a bottom bar under 600px; tablet falls between.
- In _New task_, _Template_ comes before _Title_. Priority, Assignee, Type and Labels are all shown up front; DESIGN.md says to "ask for the minimum up front" and put the rest under _More options_.
- _Teams_ list: the key (`INF`) is shown as a small label above each Team name. DESIGN.md says no eyebrow labels.
- In the Missions list, percentages are monospace while the rest of the row is sans-serif.

---

## What works well

- **Search (Ctrl K)** is fast and well grouped (Go to, Visions, Missions, Tasks with state), and shows the matching page first. (`32-search-runner.png`)
- The _Keyboard shortcuts_ dialog shows the matching on-page control for every shortcut and lets you turn off single-key shortcuts.
- The _New task_ modal is clear: Title is focused, required fields are marked, and _Create more_ is there.
- Dark mode is consistent and readable on the pages checked. (`70-dark-*.png`)
- The Workspace switcher and user menu are clean and short.
- At 390px, the bottom tab bar with _More_ works, and Settings sections become a select.

## Top 10 to fix first

1. Make Task titles render on mobile list rows (P1 #1).
2. Never truncate Task keys; truncate titles (P1 #2, #3).
3. Move the Mission PM event log into a collapsed _Activity_ section and render events as sentences with names and relative times, not UUIDs and ISO stamps (P1 #4).
4. Run _Steps_: show the steps that ran (implement, review, verify) at the top level. Hide error-handling wrappers, _Not taken_ branches and source locations behind a _Show Loop outline_ toggle (P1 #5).
5. Rebuild the _Target branch_ field like the other sidebar fields (P1 #6).
6. Use one Runner health model everywhere. If the Runner needs attention, show it on the Runners page and the sidebar indicator, not only in the Inbox (P1 #8).
7. Make Run status match its subtitle. Don't show queue position on Running Runs, and don't show _Succeeded_ with _1 failed_ without explaining the retry (P1 #9).
8. Make Releases show releases (latest version, date, what's waiting, _Release now_). Remove the apology text and hide stale branches (P1 #11).
9. Inbox clean-up: ink-coloured titles, row actions on hover, a fixed time column, reserved space for the unread dot, _Mark all read_ (P2 Inbox).
10. One create entry point: make _New work_ a real menu with _New task_ and _New run_, and drop the duplicate page-level buttons. Or the other way round (P2 Global).

## How this was captured

- `bin/cap <name> <url>` opens a page, waits, then saves a screenshot to `screenshots/` and an accessibility snapshot to `snapshots/`.
- `bin/scrollshot <name> <y>` scrolls the app's inner scroll container. The app scrolls inside a container, not the document, so agent-browser's `--full` screenshots only capture the first 900px.
- agent-browser ran its own Chrome with `--profile Default`, a copy of your Chrome profile's sign-in, at fixed viewports set with `set viewport`. Nothing was changed in the app: no Tasks created, no answers or actions submitted. The _New task_ modal was opened and closed with Escape.
