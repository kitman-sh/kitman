# Kitman's brand

For the site, the app, the desktop app and anything else that wears Kitman's name. The code is in [`packages/brand`](packages/brand): colours in `src/colors.css`, the dog in `src/dog.ts`, `src/dog.css` and `components/`, the logo in `src/logo.ts`. The logo files are in [`logos`](logos), drawn from the same outlines by `bun run --filter @kitman/brand generate:logos`. How the app uses it all is in [its design system](apps/web/DESIGN.md).

## Kitman

Kitman is a golden mountain dog, and always "it". You throw it a task, and it fetches a pull request.

- **By day** it is ink, with gold on its brow, cheek and socks, and white on its muzzle, toes and the tip of its tail. On a white or pale ground those white parts turn butter, or they would disappear.
- **By night** it wears its golden coat, on `ink` and `night`.
- **In the app, the ball in its mouth means that something waits for you**: a Question, or something unread in the Inbox. On the site it may simply be playing fetch.
- It is drawn once, in flat shapes. Don't redraw it, outline it, shade it or give it a face it doesn't have.

Each Loop is a trick:

| Trick     | What Kitman does            |
| --------- | --------------------------- |
| Fetch     | Build                       |
| Sit       | Asks a Question             |
| Stay      | Works on your own machine   |
| Shake     | Waits for a yes, and merges |
| Dig       | Research                    |
| Guard     | Firewatch                   |
| Groom     | Tidy                        |
| Race      | Hillclimb                   |
| Herd      | Sweep                       |
| Roll over | Revert                      |
| Sniff     | Review                      |
| Dream     | Hindsight                   |

Its kennel, with `localhost` over the door, is a Runner.

## Five colours, five jobs

| Colour     | Token      | Job                              |
| ---------- | ---------- | -------------------------------- |
| **Mint**   | `--mint`   | Kitman is working                |
| **Ink**    | `--ink`    | Words, solid buttons and the dog |
| **White**  | `--white`  | What you read                    |
| **Butter** | `--butter` | What Kitman would pick           |
| **Ball**   | `--ball`   | It waits for you, and only that  |

The rest help them: `--gold` on the dog, `--ground` under its feet, `--leaf` for a live dot, `--moss` for links, `--mist` behind the app, `--blush` behind a Question, `--night` for dark surfaces, `--slate` for quiet words, `--line` and `--grey` for lines and wells.

A colour keeps its job everywhere. Coral where nothing waits for you is a false alarm.

## Type

- **Gabarito** for titles, buttons and anything said out loud, 700 to 900.
- **Public Sans** for everything you read.
- **JetBrains Mono** for keys, commands and code.

A big headline may end in the ball instead of a full stop (`BallDot`).

## Shape and motion

- Big flat fields of colour and big round shapes. Things on a field are told apart by colour, not by a thin outline or a decorative shadow. No gradients.
- Things land with a bounce (`--bounce`). A button lifts a little under the pointer and gives when pressed.
- Kitman wags, blinks, breathes when it sleeps, and does its trick. Under `prefers-reduced-motion` it stands still, and nothing is lost.

## Logo

- The wordmark is `KitmanWordmark`, or `logos/kitman-logo.svg`: at least 72px wide. The mark on its own is at least 16px.
- An app icon or an avatar uses the icon: the dog's head in a mint square with round corners. `kitman-icon-needs-you.svg` is the same with the ball in its mouth.
- A browser tab is too small for the coat, so `favicon.svg` is the mark in one ink. When something waits for you, `favicon-needs-you.svg` takes its place: the head in its coat, with the ball.
- Don't stretch it, dye it, tilt it, take its ball, or put a tail on the wordmark.

## Voice

Bark less. Short words, one idea in a sentence, sentence case.

> Fetched #482.
>
> Postgres or Redis?
>
> Stuck. I need a key.
>
> Nothing needs you.

Say what is true today. No invented numbers and no exclamation marks to make up for them. A dog's life gives enough jokes; one on a page is plenty, and none where something went wrong.

## Never

Jokes about eating your code or homework, sports pictures, emoji, purple gradients, royal blue beside red-orange, and dashboards from a stock photo.
