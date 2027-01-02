# @kitman-sh/capture-agent-desktop

Capture Kitman desktop app Surfaces with [`agent-desktop`](https://github.com/vercel-labs/agent-desktop).

## Prerequisites

Install `agent-desktop` and make sure it is available on `PATH`. This package does not install `agent-desktop`.

## Usage

Name `@kitman-sh/capture-agent-desktop` as your Surface's capture module in `kitman.config.ts`:

```ts
import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  surfaces: {
    desktop: {
      up: { command: 'bun run desktop:start' },
      ports: [],
      address: 'MyApp',
      capture: { module: '@kitman-sh/capture-agent-desktop' },
      paths: ['apps/desktop/**'],
      variants: {
        standard: { width: 1280, height: 800 },
        dark: { width: 1280, height: 800, colorScheme: 'dark' },
        light: { width: 1280, height: 800, colorScheme: 'light' }
      }
    }
  }
})
```

The default export is `defineCapture<AgentDesktopVariant, AgentDesktopLocator>`.

## Variants

Each variant configures window sizing and appearance for one capture call:

| Field         | Type                | Default | Description                                                                   |
| ------------- | ------------------- | ------- | ----------------------------------------------------------------------------- |
| `width`       | `number`            | current | Window width passed to `agent-desktop resize-window`. Set it with `height`.   |
| `height`      | `number`            | current | Window height passed to `agent-desktop resize-window`. Set it with `width`.   |
| `colorScheme` | `'light' \| 'dark'` | unset   | Appearance passed to `agent-desktop set-appearance` when the variant sets it. |

When a variant omits `colorScheme`, the hook does not call `set-appearance`.

When a variant requests `colorScheme` and the installed `agent-desktop` reports it cannot set the appearance, the hook marks every target `missing` with cause `unsupported` and records an `unsupported` problem. It never captures a window in the wrong theme.

Setting only one of `width` or `height`, passing a non-positive or non-integer dimension, or passing an invalid `colorScheme` marks every target `missing` with cause `unsupported` and records an `unsupported` problem.

## Locators

Each target passes a locator object:

| Field    | Type     | Required | Description                                                                     |
| -------- | -------- | -------- | ------------------------------------------------------------------------------- |
| `window` | `string` | yes      | Exact window title inside the application named by the Surface `address`.       |
| `view`   | `string` | no       | Deep-link URL registered by the application, opened before taking a screenshot. |

The hook finds each window by running `agent-desktop list-windows --app <address>` and matching `window.title` to `locator.window`.

When a target specifies `view`:

1. The hook records the window's current title and accessibility snapshot (`agent-desktop snapshot --window-id <id>`).
2. It runs `agent-desktop open-url <view>`.
3. It polls `list-windows` and `snapshot` until either the window title or the normalized accessibility tree changes from before the open.
4. Normalization drops ephemeral `snapshot_id` fields and snapshot prefixes on `ref` tokens so two identical trees never look different.
5. If neither changes before the timeout expires, the hook marks the target `missing` with cause `not_found` and records a problem naming `view`.

## Unsupported requests and errors

For each captured target, the hook saves a PNG into `outDir` with `agent-desktop screenshot --window-id <id> --output <file>` and reports `mediaType: 'image/png'`.

- **Unsupported appearance:** If `set-appearance` returns an unsupported or unknown-command error, every target is `missing` with cause `unsupported` and one `unsupported` problem is returned.
- **Unresizable window:** If `resize-window` fails (for example on a fixed-size dialog or a Wayland-native window), the hook records a problem (`unsupported` when the tool reports the operation is unsupported, `tool_failed` otherwise) and still captures the window as it is.
- **Window not found:** If no window matches `locator.window` (or `agent-desktop` returns `APP_NOT_FOUND` or `WINDOW_NOT_FOUND`), that target is `missing` with cause `not_found` and a problem names the window title.
- **View did not change:** If opening `locator.view` changes neither the window title nor the accessibility tree within the wait window, that target is `missing` with cause `not_found` and a problem names the view.
- **Missing or failing tool:** If `agent-desktop` is absent from `PATH` or a required command fails, remaining targets are `missing` with cause `tool_failed` and one `tool_failed` problem names `agent-desktop`.

## Commands invoked

The hook expects `agent-desktop` to print a single JSON envelope (`{ ok, data, error }`) on stdout and invokes:

- `list-windows --app <address>`
- `snapshot --window-id <windowId>`
- `open-url <view>` (only when `locator.view` is set)
- `set-appearance <light|dark>` (only when `variant.colorScheme` is set)
- `resize-window --window-id <windowId> --width <width> --height <height>` (only when `variant.width` and `variant.height` are set)
- `screenshot --window-id <windowId> --output <file>`

Check your installed `agent-desktop` version for `open-url` and `set-appearance` support. Versions that do not implement `set-appearance` return `unsupported` cleanly when a variant requests `colorScheme`.

## Out of scope

- Declaring a desktop surface for Kitman's own `apps/desktop`.
- Installing `agent-desktop`.

## License

Source-available under the [O'Saasy License](https://github.com/kitman-sh/kitman/blob/master/LICENSE.md).
