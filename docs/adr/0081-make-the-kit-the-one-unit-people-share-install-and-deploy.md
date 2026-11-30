# Make the Kit the one unit people share, install and deploy

- Status: Accepted
- Amended by: [ADR-0104](0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md) (an agent's sandbox on a Runner builds the Loop that agent wrote)
- Date: 2026-10-29
- Supersedes: [ADR-0041](0041-use-kits-as-the-workspace-policy-inheritance-boundary.md); the Package as a concept of its own in [ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md); personal Kit toggles and Agent Sync Profiles in the AgentEnvironment sync decisions
- Amends: [ADR-0071](0071-share-resources-as-git-and-npm-packages-and-only-reference-them.md), where a Kit is added only through a Package

## Context

Kitman has three things that bundle agent work, and people have to learn all three. A Package is the repository a pipeline deploys, with Loops, Agents, Schedules and Kits. A Kit is context, skills, plugins and MCP servers, and can be authored in a Package, stored in Kitman, or installed from a Marketplace source with its own versions and installations. A Marketplace reference is a Loop or a Package that Kitman adds by opening a merge request to `kitman.config.ts`. Where a Kit applies is decided by Workspace `default` and `mandatory` assignments, Team attachments with provenance, Team opt-outs, backfills, personal opt-in toggles and Agent Sync Profiles.

The results don't match what people expect. Installing a Kit doesn't make it work on Runners: an agent Step on a Runner gets only the skills Kitman stores inline. Skills from git or npm, plugins and MCP servers reach only a person's own harness through `kitman sync`. Kitman's shipped researcher Agent names a Kit whose only skill comes from git, so on a Runner it gets none. A Workspace can't add anything from the Marketplace until it has a configuration repository, a pipeline and a Deploy Binding.

People already know how plugins work: you install one and everything it brings works.

## Decision

- **A Kit is the one unit.** It is a TypeScript module whose default export is `defineKit({ … })`. It holds Loops, Agents, skills, instructions, plugins, MCP servers, and the Kits it `extends`. It is shared as an npm package or a git repository, and versioned by them. "Package", as a Kitman concept, goes away.
- **Your configuration is a Kit you deploy.** The repository a pipeline deploys with `kitman deploy` holds a Kit, and that Kit is deployed to an Owner: the Workspace or a Team. Only a deployed Kit declares the records that configure a Workspace or a Team: Task Types, Teams' Workflows and Schedules. Everything else from ADR-0058 stays as it was: built where it is deployed from and never on a Runner, plan then deploy, the Kit owns what it declares, and deploying activates it.
- **Installing a Kit brings in everything it has.** A Kit is installed on an Owner either way:
  - in code, by listing it in the deployed Kit's `extends`;
  - in one click, with the Marketplace's Add.

  Its Loops start on their When Clauses. Its skills, instructions, plugins and MCP servers reach every agent Step of that Owner's Runs, and reach the harnesses of that Owner's people through sync. A Team's Runs get the Workspace's Kits as well as the Team's own.
- **Add installs an npm Kit directly.** A Kit published to npm carries its prebuilt, self-contained bundle and its declarations. The bundle is built when the Kit is published, never in Kitman. Add records the install on the Owner. Kitman fetches the bundle from npm, checks it against npm's integrity hash, and stores it by digest. The install follows the Kit's latest version unless someone pins it. A Kit that lives only in git is still added through a merge request to the deployed Kit.
- **A Kit's build is self-contained.** Building a Kit copies in the files of its skills, instructions and plugins, including those that come from git or npm, and builds in the Kits it `extends`. Runners and `kitman sync` take a Kit from Kitman by digest and fetch nothing else.
- **Kits compose like Nuxt layers.** `extends` lists imported Kit values, typed, as Effect Layers are composed. npm, git and local Kits arrive through the package manager and its lockfile, so the build has no resolver of its own.
  - **Priority:** a Kit wins over what it extends, and an earlier `extends` entry wins over a later one.
  - **Overriding:** a higher-priority Kit replaces a same-named Loop, Agent, skill, plugin or MCP server whole, so a Kit can override one skill of a Kit it extends. Unnamed entries such as instructions and hooks are all kept.
  - **Shared names don't fail:** the build reports each override.
  - **Same Kit twice:** a Kit is known by its name, so two copies of one Kit count as one, at the higher version.
  - **On one Owner:** its deployed Kits win over its installed Kits. Two installed Kits that share a name are refused, and the fix is to `extend` both, in the order wanted, in a Kit you deploy.
- **One materializer renders a Kit for a Harness.** It is used both for a Runner's agent Step and for `kitman sync` on a person's machine, so a Kit behaves the same in both places.
- **Sync sets up a new machine.** A person installs Kitman, logs in, and runs `kitman sync`. Every Harness found on the machine then gets the Kits of their Workspace and their Teams, plus the Kits they installed for themselves. `--harness` narrows it to one Harness. Secrets stay off the machine, as before.
- **No policy layers.** These are deleted:
  - Workspace `default` and `mandatory` Kit assignments, Team opt-outs and their backfills;
  - personal Kit toggles and Agent Sync Profiles;
  - Kits authored or edited in Kitman;
  - the Kit Registry.

  Pins, review gates and trust prompts stay opt-in ([ADR-0069](0069-default-to-the-frictionless-setup.md)).
- **The change is clean and breaking.** Kitman is 0.x. `defineConfig` becomes `defineKit`. Tables, API fields, CLI commands, MCP operations and routes change, and a migration carries the deployed versions, installs and attachments across. No aliases are kept.

## Consequences

- People learn one word. A Marketplace item, a dependency in code and a Workspace's own setup are all Kits.
- A Workspace can add a published Kit before it has a repository or a pipeline.
- Installing a Kit changes what Runners do. Removing it stops its Loops from starting and its setup from reaching agents. Runs already admitted keep what they were admitted with.
- Publishing an npm Kit takes a build step, `kitman kit build` in the package's `prepack`, so Kitman never builds and npm publishes.
- Kitman's shipped Loops become the `@kitman-sh/loops` Kit, still deployed at release as the bottom layer.
- Earlier ADRs keep their wording. Where they say Package, read Kit.

## Not doing

- Building Kits in Kitman or on Runners.
- Installing a git Kit without a merge request.
- Choosing Kits per Agent, or making a Kit mandatory.
- Records that configure a Workspace or a Team in installed Kits.
- Syncing secret values to machines.
