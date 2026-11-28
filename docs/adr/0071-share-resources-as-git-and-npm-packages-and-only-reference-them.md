# Share resources as git and npm Packages, and only reference them

- Status: Accepted
- Date: 2026-10-20
- Supersedes: [ADR-0036](0036-use-one-governed-marketplace-resource-lifecycle.md)
- Amends: [ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md), where a Package installs and assigns Marketplace Kits

## Context

ADR-0058 made Loops and Agents code: they live in Packages, which are git repositories, and are shared through npm and git dependencies. Kits did not follow. The Kit Marketplace kept each Kit's content in Kitman, with its own versions, trust review, installation and update lifecycle (ADR-0036). That content is hard to automate, renovate and keep up to date in Kitman, while git and npm already handle distribution, versions, review and updates. Anyone who wants to share a way of working, such as a process with its Loops, AgentEnvironment and Kits, needs one place to publish it, and that place should be one they already use.

## Decision

- **Everything shareable lives in git or npm.** Loops, Agents, Kits and AgentEnvironment setup are a Package or something a Package depends on: a git repository or an npm package, Kitman's own or anyone's.
- **Kitman keeps what a deploy put there, not the source.** It stores the deployed version with the repository or package, version and digest it came from, and shows that content read-only. Changing a Kit's content means changing its source and deploying. In Kitman people choose only where a Kit applies: as a Workspace default or requirement, or attached to or opted out of a Project.
- **A marketplace only references.** When there is one, it is a directory of references to such repositories and packages that makes adding one to a Workspace and its Runners easy. It holds no copy of their content.
- **Memory is what Kitman keeps.** Facts and rules people want agents to know, without writing a Package, are Memory.

## Consequences

- Shared resources update the way other code does: merge requests, Renovate, npm and git versions.
- The web has no Kit editor. It shows a Kit's content, its source and version, where it applies and where agents used it.
- The current marketplace, which stores Kit content in Kitman, is removed. A marketplace built later lists references and adds them through Packages.

## Not doing

- Keeping a shared resource's source of truth in Kitman.
- A web editor for Kit content.
