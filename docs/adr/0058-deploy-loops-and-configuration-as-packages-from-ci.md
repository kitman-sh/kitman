# Deploy Loops and Kitman's configuration as Packages from CI

- Status: Accepted
- Amended by: [ADR-0104](0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md) (a Loop an agent wrote exists in its Run alone, is built in the agent's sandbox, and its bundle is built again from its source on a Runner)
- Date: 2026-10-12
- Supersedes: [ADR-0050](0050-run-loops-as-effect-programs-on-runners.md) where Loop and Agent source is stored in Kitman as versions, checked on Runners, resolved through Marketplace Kits, activated through Proposals, reviewed as Kitman versions, and never read from repository files; [ADR-0036](0036-use-one-governed-marketplace-resource-lifecycle.md) for its `agent` and `loop_bundle` resource kinds; [ADR-0044](0044-use-stable-resource-references-for-task-profile-loop-defaults.md) where Loops and Agents follow aliases
- Amends: ADR-0053 (a Package may declare a Team's Workflow States and milestone mapping), ADR-0057 (a Package may declare Task Types)

## Context

Today a Loop is one TypeScript file stored in Kitman as a version. It can import only the SDK, Effect and other stored Loops (`kitman:loop/<id>`), so it cannot use a library, and people edit it through `kitman loop edit` in a temporary directory. A Runner bundles and checks every saved version, so Runners spend their capacity on builds. Agents are stored the same way, and every Loop version needs its own Proposal before it starts automatically. Task Types, Workflows, Schedules and Kits are set by hand in the web, so a Workspace cannot be reviewed, reproduced or rolled back.

The people who write Loops are TypeScript developers. They already review code in merge requests and deploy from CI, and frameworks such as Nuxt have taught them to configure a project in one typed file.

## Decision

- **A Package is a git repository.** It is a plain TypeScript project: `package.json`, a lockfile, and `kitman.config.ts`, whose default export is `defineConfig({ … })`. The config declares:
  - `loops`: the Loop modules it imports, each a `defineLoop` value, which a fork spreads;
  - `agents`, as data, whose instructions may be Markdown files in the repository;
  - `taskTypes`;
  - `teams`: a Team's Workflow States and milestone mapping, by Team key, creating the Team when it does not exist;
  - `kits`: Kits authored from the repository's context files and skill directories, and Marketplace Kits it installs and assigns;
  - `schedules`.

  Each record has a stable key in the config; a name is only for display. Team membership, Projects, RepoBindings, Connections and approved verifications stay outside Packages.
- **Loops and Agents exist only in Packages.** The other records may also be made by people in the web, CLI or API.
- **Layers.** A Loop or Agent id resolves from the Project, then the Workspace, then Kitman's shipped Loops. A layer holds any number of Packages, but an id belongs to one Package per layer. A Project's Package declares only Loops, Agents and Schedules.
- **Loops are shared as code.** `@kitman-sh/sdk` and `@kitman-sh/loops`, the shipped Loops, are public npm packages. A fork depends on a Loop and spreads it; any npm or git dependency works the same way. The following are deleted:
  - `kitman:loop/<id>` imports;
  - LoopBundle export and import;
  - the Marketplace's `agent` and `loop_bundle` resource kinds. The Marketplace carries Kits only.
- **Packages are built where they are deployed from, never on a Runner.** `kitman deploy` does the build:
  1. it installs dependencies from the lockfile;
  2. it runs each Loop's checks twice, the second time from the first run's journal;
  3. it bundles `kitman.config.ts` into one self-contained module ([ADR-0059](0059-run-each-loop-program-in-its-own-process-from-a-self-contained-bundle.md));
  4. it reads out what the config declares, as data.

  It uploads the bundle, the declarations, and the repository and commit they came from. Kitman stores the bundle by its content digest. The SDK exports the same build, so the API, SDK and MCP deploy Packages that are already built, and an agent deploys from its shell with the CLI. The API and worker never run Package code.
- **Plan, then deploy.**
  - `kitman deploy --plan` compares the new declarations with the current version's declarations and with the live records. It reports what will be created, changed, removed or adopted, where records have drifted, which Tasks will move, conflicts, and declared Secrets that have no value.
  - `kitman deploy` applies the same comparison in one transaction, against the version it was planned from. A deploy that another deploy overtook fails and is run again.
  - The CLI refuses a deploy when the current version's commit is not an ancestor of HEAD, so an older pipeline cannot roll back a newer deploy.
  - New Runs use the new bundle. Runs already going keep the bundle they were admitted with.
- **A Package owns what it declares.**
  - A Package's first deploy adopts an unowned record that has the name of a declared record. Records made outside Packages are never touched.
  - Removing a declaration removes its record:
    - a removed Task Type's Tasks move to the Workspace's default Task Type;
    - a removed Workflow State's Tasks move to the Team's first remaining state of the same category, else to its default state;
    - a removed Loop stops starting on its When Clauses and Schedules.
  - People may edit a Package's records. The plan shows the edit as drift, and the next deploy puts the declared value back.
  - `kitman package remove` removes a Package and everything it owns.
- **Deploying is activating.** A deployed Loop starts on its When Clauses and Schedules, and Runs started that way act for the person who deployed it. Any Workspace member may deploy to a Project. Deploying to the Workspace takes a Workspace owner or admin, or a Deploy Binding one of them made. Loop activation Proposals are deleted, and Loops and Agents are not Proposal targets: the Package's merge request is their review.
- **Deploy Bindings let CI deploy without a stored token.**
  - A Workspace owner or admin binds one repository branch to one Package and layer.
  - A pipeline authenticates with its CI job's OIDC ID token, from the code host the repository's CodeHostConnection names (GitLab or GitHub).
  - Kitman accepts tokens from the bound branch for deploys, and from any branch of the repository for plans.
  - A binding acts for the person who made it, and stops working when they are no longer a Workspace owner or admin.
- **Development.**
  - `kitman dev` builds the working tree and uploads it as a version in no layer, which only the person who built it can run, on their personal Runner. It then starts a Run pinned to that version and follows it.
  - `bun test` with `testLoop` works offline.
  - `kitman init --package` scaffolds a Package, and `kitman loop fork <loop>` scaffolds one that depends on `@kitman-sh/loops` and spreads that Loop.
- **Migration** is a direct cutover ([ADR-0037](0037-direct-canonical-prelaunch-cutover.md)). The stored Loops and Agents are development data, so nothing is carried over:
  - the cutover drops the `loops`, `loop_versions`, `loop_sources`, `loop_bundles` and `agent_definitions` tables and the Loop activation Proposals;
  - it cancels Runs still pinned to the old bundles, which rely on the Runner's SDK;
  - the shipped Loops become the `@kitman-sh/loops` Package, which each release deploys as the bottom layer.

## Consequences

- A Workspace's setup is reviewed in merge requests, reproduced from git, and rolled back by reverting a commit and letting the pipeline deploy.
- Loop authors use any npm library, their own editor, type checker and test runner.
- Runners spend no capacity on builds, and deploying needs no Runner online.
- Kitman trusts the declarations the deploying client read out. They describe only that Package, and the control plane still checks every Step against them.
- The web cannot author Loops or Agents. It shows Packages, their versions, provenance and drift, and marks the records a Package owns.
- An edit in the web to a record a Package owns lasts only until the next deploy.

## Not doing

- Building Packages on Runners or in Kitman.
- Pulling Packages from git, or deploying on a push webhook: the pipeline deploys.
- Long-lived deploy tokens, or CI systems without OIDC.
- Read-only locks on records a Package owns.
- Kitman commenting plans on merge requests.
- Declaring Projects, RepoBindings, Connections, approved verifications or Team membership in a Package.
- A Marketplace for Loops or Agents, and aliases for Loops and Agents.
- Any Loop runtime other than Effect Workflow programs, including Flue.
