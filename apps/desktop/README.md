# Kitman desktop

Kitman's desktop app (KIT-22, KIT-196, KIT-1197). Its window, drawn with [Rune](https://github.com/anomalyco/rune), lists the Decision Inbox items waiting on you (**Needs you**), shows a Question's Run and its status, and answers the Run's open Questions with the recommended answer first and already picked. A tray badge counts the decisions that need you, an OS notification fires when a decision newly appears in Needs you (and nothing else alerts), and clicking it opens the decision in the window or in the browser at `/inbox/<decision>`. The app talks to the public Kitman API, the same contract the CLI uses, and signs in with the CLI's own session.

It is a Rust crate, not a Bun workspace package. The monorepo's `bun run` scripts do not build or test it. CI does, with the commands below.

## Status

| Piece                                 | State                                                                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| API client, Inbox model, badge count  | Built and tested (`src/api.rs`, `src/inbox.rs`, `src/app.rs`)                                                           |
| Sign-in                               | Reads the CLI's `auth.json` on every call; when the API refuses the token, `kitman whoami` renews it (`src/session.rs`) |
| Window: Inbox, Run status, Questions  | Built with Rune (`src/ui.rs` holds the state, `src/view.rs` draws it); tested headless through Rune's `Runtime`         |
| OS notification, click opens the item | Built with notify-rust (`src/notify.rs`); a click opens the window on the item; not yet seen on a desktop               |
| Tray icon and badge                   | Built with tray-icon (`src/tray.rs`, hosted in `src/main.rs`); not yet seen on a desktop                                |
| Builds on macOS                       | Cross-built from Linux for arm64 and x86_64 (see below); not yet run on a Mac                                           |
| Builds on Windows                     | Not checked                                                                                                             |

Rune is pinned to rev `686f7383` of its `dev` branch, which is never rewritten. To move the pin, read Rune's changelog from the old rev to the new one, change `rev` in `Cargo.toml` and run the checks below.

## The look

The window and the tray wear [Kitman's brand](../../brand-spec.md): `src/brand.rs` holds the colours, and `icons/tray-32.rgba` is the tab icon's pixels, written by `bun run --filter @kitman/brand generate:logos`. The badge is the ball, with the count in it.

## The window

- The left pane lists the decisions in **Needs you** (ranked by held Tasks then age), showing each decision's title, Mission (when it has one), held Tasks (`heldCount`), and age.
- For a Question with an asking Run, the right pane shows its Loop, its state (Needs you, Running, Failed and so on, as on the web) with its summary, and each open Question. The pane reloads after each answer and when you choose the decision again, keeping an answer being typed or sent. The recommended answer is the first option, labelled Recommended, already picked, with the reason beside it, so answering it takes one press of **Answer**. A Question that takes free text has a field; with no options, the field starts with the recommendation typed in. Typed text wins over a picked option.
- Answering a Question removes its decision from Needs you right away. A failed answer says why and can be sent again; the same answer again is a retry of one submit, with the same idempotency key.
- **Open in browser** opens the decision on the web at `/inbox/<decision>`.
- Closing the window leaves the app in the tray; the tray menu's **Open Kitman** brings it back.

### Headless

Any run Rune counts as headless (`rune::is_headless`) renders the window without a display, with made-up items (`src/demo.rs`) instead of Kitman and with no tray or poller, for looking at it or for an agent to check its work:

```sh
cargo run -- --list-scenes                      # inbox, question, free-text
cargo run -- --snap window.png --scene question # needs a GPU, or a software Vulkan driver
cargo run -- --tree tree.json --scene question  # the element tree as JSON
```

The tests drive the same view through `rune::Runtime`, with no GPU: they tap rows and options, type, and check what the window asks Kitman to do.

## What counts and what alerts

- The **badge** shows the exact `decisionInbox.count` from the server, minus decisions answered here that a poll started earlier may still include.
- The tray menu's first line reads `Kitman: N decisions need you` (with `1 decision needs you` for a single decision), or why the Decision Inbox cannot be read.
- An **alert** fires when a decision newly appears in Needs you; nothing else alerts. The first poll only learns what is already there, so starting the app does not replay Needs you.
- Clicking a notification whose decision has since left Needs you opens it in the browser at `/inbox/<decision>`.
- Each submitted answer to a Question carries its own idempotency key, so a second answer, from you or someone else, is refused as already answered instead of silently dropped.
- The app polls `decisionInbox.needsYou` and `decisionInbox.count` every 15 seconds. (Web live tokens require a browser session, so the desktop client diffs Needs you decision refs across polls.)

## Running it

```sh
kitman login --api-url <API> && kitman init   # the app reads ~/.config/kitman/{config,auth}.json
cd apps/desktop && cargo run
```

`KITMAN_API_URL` overrides the API, as for the CLI. `KITMAN_WEB_URL` is the web app items open in, with its path if it has one. It defaults to `https://kitman.sh/app` with the hosted API and to `http://localhost:3010` beside a local one. Nothing the API or the CLI config publishes names the web app, so with any other API it is required. `KITMAN_CLI` is the `kitman` command used to renew the session; it defaults to `kitman` on the `PATH`. When the Inbox cannot be read, for example because the session cannot be renewed, the tray icon turns grey without a count, the window and the first line of the tray menu say why (such as to run `kitman login`, or to set `KITMAN_CLI` when `kitman` is not on the app's `PATH`), and one OS notification says so. The tray menu's **Quit Kitman** item quits the app.

The app polls one Workspace: the CLI's active Workspace (`kitman init`), read when the app starts. Web push reaches your phone for every Workspace you belong to, so an item in another Workspace alerts on the phone but not on the desktop, and the badge leaves it out. After `kitman init` to another Workspace, restart the app.

### Platform requirements

- **Linux:** Wayland or X11, with libxkbcommon and libwayland-client (and their `-dev` packages to build); the window needs a GPU or a software Vulkan driver. GTK 3 and libayatana-appindicator3 (or libappindicator3) for the tray, which runs GTK on a thread of its own, and a notification daemon on the session bus. On Hyprland, the tray needs a bar with a StatusNotifier tray, such as Waybar's `tray` module. tray-icon is built without its default `libxdo` feature, because only menu accelerators need it.
- **macOS:** notifications go through the notification centre; the first one asks for permission.
- **Windows:** notifications are toasts.

## Checks

These are what CI runs:

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

### Checking the macOS build from Linux

CI only builds for Linux. To build the macOS binary without a Mac, you need std's source for your rustc (`library/` of `rust-lang/rust` at your version's tag, with the `library/backtrace` submodule) and a macOS SDK. This is how arm64 and x86_64 were built with rustc 1.99.1 and MacOSX15.5.sdk:

```sh
SDK=/path/to/MacOSX15.5.sdk
RUSTC_BOOTSTRAP=1 __CARGO_TESTS_ONLY_SRC_ROOT=/path/to/rust/library \
CC_aarch64_apple_darwin=clang CFLAGS_aarch64_apple_darwin="-isysroot $SDK" \
CARGO_TARGET_AARCH64_APPLE_DARWIN_LINKER=clang \
RUSTFLAGS="-C link-arg=--target=arm64-apple-macos11 -C link-arg=-fuse-ld=lld -C link-arg=-Wl,-syslibroot,$SDK" \
cargo build --locked -Zbuild-std=std,panic_abort --target aarch64-apple-darwin
```

For x86_64, use `x86_64` in the variable names and the target, and `--target=x86_64-apple-macos10.12` in the link argument. Both link a Mach-O executable. Only a Mac shows whether it runs.
