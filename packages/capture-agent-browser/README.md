# @kitman-sh/capture-agent-browser

Capture Kitman web Surfaces with [`agent-browser`](https://github.com/vercel-labs/agent-browser). Every hook call runs in its own isolated browser session and closes that session on exit.

## Prerequisites

Install `agent-browser` and make sure it is available on `PATH`. This package does not install `agent-browser` or Chromium.

## Usage

Name `@kitman-sh/capture-agent-browser` as your Surface's capture module in `kitman.config.ts`:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  surfaces: {
    web: {
      up: { command: 'bun run dev --port $PORT' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT',
      capture: { module: '@kitman-sh/capture-agent-browser' },
      paths: ['apps/web/**'],
      variants: {
        desktop: { width: 1440, height: 900 },
        phone: { width: 390, height: 844 },
        dark: { width: 1440, height: 900, colorScheme: 'dark' }
      }
    }
  }
})
```

The default export is `defineCapture<AgentBrowserVariant, AgentBrowserLocator>`.

## Variants

Each variant configures browser emulation for one capture call:

| Field         | Type                | Default         | Description                                                  |
| ------------- | ------------------- | --------------- | ------------------------------------------------------------ |
| `width`       | `number`            | browser default | Viewport width in CSS pixels. Set it together with `height`. |
| `height`      | `number`            | browser default | Viewport height in CSS pixels. Set it together with `width`. |
| `colorScheme` | `'light' \| 'dark'` | `'light'`       | Preferred color scheme passed to `agent-browser set media`.  |

When a variant omits `colorScheme`, the hook applies `light` explicitly. A previous run's theme cannot leak into the capture.

Setting only one of `width` or `height`, or passing a non-positive or non-integer dimension, marks every target `missing` with cause `unsupported`.

## Locators

Each target passes a locator object:

| Field     | Type     | Required | Description                                                             |
| --------- | -------- | -------- | ----------------------------------------------------------------------- |
| `path`    | `string` | yes      | Path, query, or hash joined onto the Surface `address`.                 |
| `waitFor` | `string` | no       | Selector or visible text that must appear before taking the screenshot. |

`waitFor` rules:

- Strings starting with `text=` wait for visible text (`agent-browser wait --text ...`).
- Strings starting with `css=` wait for a CSS selector (`agent-browser wait ...`).
- Strings starting with `#`, `.`, `[`, `@`, or `:`, strings containing CSS combinators or attributes, and bare HTML tag names wait for a selector.
- Other strings wait for visible text.

## State file

If `$stateDir/agent-browser-state.json` exists, the hook loads it with `agent-browser state load` before opening any target. When that file is absent, the session starts with no cookies and no storage.

## Session isolation

Every hook call runs in its own `agent-browser` session:

- The session name is generated from random bytes (`kitman-capture-<hex>`) for that call. It never uses the default session and is never reused.
- The hook never passes `--profile`, `--restore`, or `--auto-connect`.
- Ambient session, profile, restore, CDP, namespace, and state environment variables are stripped before invoking `agent-browser`.
- Viewport and color scheme are set explicitly on the session (`light` when unset).
- Console logs, page errors, and network request logs are cleared before each target.
- The session is closed with `agent-browser close` on success, target failure, thrown error, `SIGTERM`, and `SIGINT`.

Concurrent captures (head, baseline, different variants, or separate Runs) never share cookies, storage, console errors, or theme.

## Output and errors

For each target, the hook navigates to `address` joined with `path`, waits for `waitFor` if given, saves a full-page PNG into `outDir`, and reports `mediaType: 'image/png'`.

- A target whose document responds with HTTP `404` is `missing` with cause `not_found` and a `not_found` problem.
- A target whose `waitFor` times out is `missing` with cause `not_found` and a `not_found` problem.
- Console errors and uncaught page errors recorded during a captured target's load become `page_error` problems naming that target.
- If `agent-browser` is missing from `PATH` or a command fails, affected targets are `missing` with cause `tool_failed`, and one `tool_failed` problem names `agent-browser`.

## Out of scope

- Full-page stitching of inner scroll containers.
- Video recording.
- Installing `agent-browser`.

## License

Source-available under the [O'Saasy License](https://github.com/kitman-sh/kitman/blob/master/LICENSE.md).
