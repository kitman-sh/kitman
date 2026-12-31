# Does Antigravity do real work in an Environment?

**Decision (2026-12-31): not verified / staying on host.** Antigravity's own program, `agy` `1.6.4`, starts in an Environment
without a login and checks its settings, but it does no work until someone signs in. **The owner skipped the
`agy login --no-browser` sign-in test, so none of the four pieces of work was tested.**

| Question                                             | Answer                                              |
| ---------------------------------------------------- | --------------------------------------------------- |
| Does it start without a login?                       | yes                                                 |
| Does it work on a prompt without a login?            | no: it asks to sign in, waits 60 s and exits with 1 |
| Does it fix a failing test?                          | not tested: no sign-in                              |
| Does it change several files with a helper agent?    | not tested: no sign-in                              |
| Does it use an MCP server?                           | not tested: no sign-in                              |
| Does it resume a conversation after a pause?         | not tested: no sign-in                              |
| Where does its login live without a desktop keyring? | not tested: no sign-in                              |
| May two Environments share one login at once?        | not tested: no sign-in                              |

## What was run

Tested on 2026-12-25 and 2026-12-26, on x64, in VMs of smolvm `1.45.0` with Kitman's own image,
[`docker/environment`](../../../docker/environment/Dockerfile). `agy` was Google's own release, unmodified, run through its
normal command line, with `AGY_CLI_DISABLE_AUTO_UPDATE=true` unless said otherwise. [`harnesses.md`](harnesses.md) describes
how the VMs' connections are watched and what a "seen" host is.

Below, "by its documentation" marks what was read and not tried.

## Without a login

| Command                  | Result                                                       | Hosts seen            |
| ------------------------ | ------------------------------------------------------------ | --------------------- |
| `agy --version`          | `1.6.4`, exit 0                                              | none                  |
| `agy login --status`     | "not signed in", exit 1                                      | none                  |
| `agy login --no-browser` | prints a sign-in address, with its input closed              | none                  |
| `agy conversations list` | exit 0                                                       | none                  |
| `agy mcp list`           | exit 0                                                       | none                  |
| `agy -p <prompt>`        | prints a sign-in address, waits 60 s for the sign-in, exit 1 | `play.googleapis.com` |

- With `--output-format json`, `agy -p` ends with its error as JSON.
- `agy -p` waited the 60 s even with its input from `/dev/null`, so a caller without a person needs a time limit of its own or
  a look at `agy login --status` first.
- `agy -p` also creates `conversation_summaries.db` and the empty directories `conversations/` and `brain/` in
  `~/.gemini/antigravity-cli`, and files in `~/.gemini/config`.

## Its settings file

| Settings                                                  | `agy --version` | `agy -p`                                               |
| --------------------------------------------------------- | --------------- | ------------------------------------------------------ |
| Valid, with `--settings <file>`                           | exit 0          | goes on to ask for the sign-in                         |
| Broken JSON, with `--settings <file>`                     | exit 0          | says so and exits with 1 at once, reaching no host     |
| A value a setting does not have, with `--settings <file>` | not tested      | says so and exits with 1 at once, reaching no host     |
| Broken JSON in `~/.gemini/antigravity-cli/settings.json`  | exit 0          | no early error: goes on to the sign-in, file unchanged |

So `--version` says nothing about the settings, and only a file given with `--settings` is refused when it is broken.

## Hosts

**Seen, without a login: `play.googleapis.com` on port 443, and no other.** Only `agy -p` reached for it, also with updates
switched off. Google's page on networks does not name it. Whether `agy` works with it denied was not tested. The sign-in
address is at `accounts.google.com`, for the person's browser; `agy` itself was not seen to reach for it.

The hosts of a signed-in `agy` were not tested. By [its documentation][networking] they are:

| For                                   | Hosts                                                                                                                                                      |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signing in                            | `accounts.google.com`, `oauth2.googleapis.com`, `auth.cloud.google`, `sts.googleapis.com`, `antigravity.google`                                            |
| Settings and finding the project      | `cloudcode-pa.googleapis.com`, `cloudresourcemanager.googleapis.com`, `www.googleapis.com`                                                                 |
| Personal, Team and Workspace accounts | `daily-cloudcode-pa.googleapis.com`, `aicode.googleapis.com`                                                                                               |
| Updates                               | `antigravity-cli-auto-updater-974169037036.us-central1.run.app`, `antigravity-hub-auto-updater-974169037036.us-central1.run.app`, `storage.googleapis.com` |

An enterprise's Google Cloud has further hosts there.

## The login

- **Where it lives was not tested.** By its documentation `agy` keeps it in the system's keyring, on Linux over D-Bus, and
  the [install][install] and [troubleshooting][troubleshooting] pages name no file it falls back to. Kitman's image has no
  keyring and no D-Bus. What `agy` does with a new login there is open.
- **Whether two Environments may share it at once was not tested.** [Google's terms][terms] and [FAQ][faq] allow running the
  unmodified `agy -p`, and forbid sharing one person's access among several people. They do not say whether one person may use
  it in two VMs at once.

## Switching things off

| What                                | How                                                                                        | Tested                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Web search                          | No setting. A `PreToolUse` hook that denies `search_web`, in `~/.gemini/config/hooks.json` | no                                                             |
| Updating itself                     | No setting. The variable `AGY_CLI_DISABLE_AUTO_UPDATE=true`                                | in part: no update host was seen, with the variable or without |
| Use of the work to improve products | No setting in the file. "Enable Telemetry" in `/config`, kept with the account             | no                                                             |

- **Web search**: the [settings' schema][schema] has no permission rule for it and says that a rule `agy` cannot parse is
  ignored. `agy` took a rule that denies `search_web(*)` without an error, which does not show whether the rule does anything.
  By [its documentation][hooks] `agy` allows the call when the hook itself fails.
- **Updates**: `agy` was in a directory its user cannot write, as Kitman's mount is too, and there `agy update` exits with 1 before
  it reaches for any host. An `agy` its user can overwrite, or one signed in, was not tested.
- **Improving products**: by the [terms][terms], what a consumer account sends may be used to improve Google's products and
  models unless the person opts out. The file's `enableTelemetry` is [ignored][reference]. For Gemini Team and Google Workspace
  pay-as-you-go, [the work trains no models by default][workspace]. `showFeedbackSurvey` switches off only the question for
  feedback after a task.

## The repeatable test

`bun run test:environments` has the case "starts Antigravity … in an Environment without a login", in
[`environments-harness-agents.test.ts`](../../../apps/cli/src/environments-harness-agents.test.ts). In a VM without a network it checks the version, that
`agy` is not signed in, that it refuses broken JSON and an unknown value given with `--settings`, and that with a valid file
it goes on to ask for the sign-in. It reads and needs no login.

## Decision

**Verdict:** not verified / staying on host (2026-12-31).

Signed-in `agy` behavior, keyring-less login storage in Kitman's image (no D-Bus keyring), and multi-VM login sharing were
not verified because the owner skipped the `agy login --no-browser` sign-in test. Under KIT-1409's fallback clause,
Antigravity remains on `host` (unchanged) with no runtime code changes. This closes KIT-1409 and unblocks `KIT-1410`,
`KIT-1421`, `KIT-1429`, and `KIT-1431`.

## Not tested

- All that needs a sign-in: the six questions above, the hosts of a signed-in `agy`, and the hook that denies web search.
- arm64.

To revisit this decision, sign in inside a new Environment with `agy login --no-browser`.

## Sources

Google's pages, read on 2026-12-25: [installing][install], [troubleshooting][troubleshooting], [settings][settings],
[the settings' schema][schema], [the command line][reference], [hooks][hooks], [networks][networking],
[Workspace][workspace], [the FAQ][faq] and [the terms][terms].

[install]: https://antigravity.google/docs/install.md
[troubleshooting]: https://antigravity.google/docs/cli/troubleshooting.md
[settings]: https://antigravity.google/docs/settings.md
[schema]: https://antigravity.google/schemas/v1/settings.json
[reference]: https://antigravity.google/docs/cli/reference.md
[hooks]: https://antigravity.google/docs/hooks.md
[networking]: https://antigravity.google/docs/business/networking.md
[workspace]: https://antigravity.google/docs/workspace.md
[faq]: https://antigravity.google/docs/faq.md
[terms]: https://antigravity.google/terms
