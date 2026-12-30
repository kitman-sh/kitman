# Onboard in the web and pair machines with one command

- Status: Accepted
- Date: 2026-10-18
- Amends: [0001](0001-use-oauth-pkce-for-human-cli-login.md) (adds a second way for a person's CLI to sign in)

## Context

A new user's path into Kitman runs through the CLI: `kitman init` in a repository logs in, creates the Workspace, the Project and the RepoBinding, registers a personal Runner and syncs the harness. Nothing documents installing the CLI, herdr or a Harness. A person who signs in to the web first finds no Workspace and no way to make one, and an invited person is never joined to the Workspace that invited them. `kitman init` also never connects a code host, so Build fails when it opens its ChangeRequest. Personal Runners refuse to start on macOS.

## Decision

- **The web onboards.** First sign-in accepts the person's pending invitations, else creates a personal Workspace named after them. The web then walks them through connecting a code host (optional, one click; [ADR-0066](0066-connect-code-hosts-in-one-click.md)), choosing repositories, setting up a machine, and starting a first Run. Every step after the Workspace can be skipped and done later from the same place.
- **Setup state is derived, never stored.** What is done is read from what exists: a connection, a RepoBinding, a Runner's heartbeat and its Harnesses, approved verifications, a Run. No onboarding table or "completed" flag exists, so finishing a step anywhere else (CLI, MCP, settings) completes it in the web too.
- **A machine joins with one pasted command.** The web mints a Pairing Code for the signed-in person and Workspace, and shows one command that carries it. The command installs `kitman` and herdr where missing, redeems the code for the same credentials `kitman login` stores, registers the machine's personal Runner as a user service (systemd or launchd), and syncs the person's harnesses. It asks nothing. The web moves on when the Runner's first heartbeat arrives and shows the Harnesses it found.
- **`--vm` joins a Linux machine that has nothing but KVM.** The command then checks that the machine starts VMs before it spends the code, so a machine that cannot leaves no Runner behind. It installs neither herdr nor a Harness, sets the Runner's sandbox to `vm` as the person who minted the code, and ends with a check in an Environment ([ADR-0125](0125-run-every-run-in-a-microvm-of-its-own.md)).
- **A Pairing Code is single-use, expires within minutes, and is bound to one person and one Workspace.** It grants nothing a `kitman login` by that person would not. A redeemed or expired code is refused.
- **Personal Runners run on Linux and macOS.**
- **`kitman init` remains** the repair command for a machine and a checkout; it is no longer how anyone starts.

## Consequences

- Getting-started documentation starts in the web; the CLI pages describe repair and terminal use.
- A Pairing Code passes through the clipboard and shell history. Its short life, single use and narrow binding are what make that acceptable.
- The API gains an endpoint to mint a Pairing Code (human session) and one to redeem it (unauthenticated, rate limited).
