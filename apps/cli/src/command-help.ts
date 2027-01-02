import { ExperimentErrorRateHelp, SimilarKinds } from '@kitman/core'
import { missionNoun } from './mission-noun'

/** What `kitman --help` prints. */
export const Usage = [
  'Usage: kitman <init|pair|docs|similar|signals|run|inbox|loop|agent|routing|profile|classifier|experiment|embedder|deploy|validate|verify|surface|secret|registry|policy|claim|team|repo|mcp|sync|whoami|config|kit|task|memory|proposal|decision|context|schedule|delivery|reconcile|lifecycle|logout> [options]',
  '',
  'Set up, in a repository (run it again to repair what is missing):',
  '  kitman init [--yes] [--api-url <url>]',
  '  kitman pair [<pairing code>] [--api-url <url>]   (what the command the web shows runs; no code finishes or re-keys with your session)',
  '  kitman pair [<pairing code>] --vm   (checks that this Linux machine starts VMs, joins it as a Runner that works in them, and runs a first check in one; needs no Docker or herdr-core)',
  '  kitman pair [<pairing code>] --deploy <repository> <target> [--allow <name>,<name>]   (joins this machine as a Runner that runs only deploys, and accepts the deploys of that repository, such as github.com/acme/app, to that Deploy Target, which may set the variables and Secrets --allow names)',
  "  kitman pair <runner pairing code> --credential-file <path>   (writes a shared Runner's credential for a container or its replicas to mount)",
  '  kitman runner start --credential-file <path>   (or KITMAN_RUNNER_CREDENTIAL_FILE; starts the Runner the file holds)',
  '  kitman runner settings <runner> [--io-concurrency auto|<n>] [--compute-concurrency auto|<n>] [--priority normal|background]',
  '    [--sandbox srt|docker|vm|host] [--check-sandbox srt|docker|vm|host|none] [--docker-image <image@sha256:…>|none]',
  '    [--check-hosts <host,…>|none] [--check-docker-image <image@sha256:…>|none] [--check-registry-image <image@sha256:…>|none]',
  '    [--failed-workspace-retention-hours <hours>|none] [--memory auto|<GiB>] [--cpu auto|<cores>]',
  '    [--harness-version claude|codex|pi|opencode|antigravity=previous|current]...',
  '    [--environment-disk auto|<GiB>]',
  "    (--environment-disk: the disk its Environments' snapshots, images and Harnesses may take together, from 20 GiB; auto is a third of the disk)",
  "    (--memory and --cpu: how much of its machine the Runner may use; auto leaves room for the machine's other users. They change nothing about what it starts yet)",
  '  kitman runner settings history <runner>   (each change: who, when, old and new value)',
  '',
  "Kitman's docs, as this version ships them and offline: Kits, Agents and their layers, Loops, Runners and the CLI:",
  '  kitman docs search "<query>" [--limit <n>] [--json]',
  "  kitman docs read <path> [--json]   (a path search printed; a guide's own path reads the whole guide)",
  '',
  `Find related work by Task key, source, or text (kinds: ${SimilarKinds.join(', ')}):`,
  '  kitman similar <task-key|kind:id> [--kinds <kind,...>] [--team <team>] [--limit <n>] [--json]',
  '  kitman similar --text "<words>" [--kinds <kind,...>] [--team <team>] [--limit <n>] [--json]',
  '',
  'Query platform Signals (active, unsuperseded measurements):',
  '  kitman signals <signal>... [--agent <agent>] [--exact] [--loop <loop>] [--team <team>] --since <time> [--until <time>] [--by <harness,model,effort,profile,agent,arm,loop,classifier,revision,stage,mode>] [--json]',
  '',
  'Runs:',
  '  kitman run start <loop> "<words>" [--input <json>|--input <field>=<value>...] [--team <team>|--no-team] [--type <task type>] [--constraint <text>]... [--fresh] [--sandbox vm|current] [--override-blockers]',
  "    (--sandbox: runs the agents and checks of this Run and its Child Runs in vm, or in a Runner's sandbox other than vm, whatever the Runner is set to; only a person may choose it)",
  '  kitman run show <run>',
  '  kitman run explain <run> [--step <step>] [--json]',
  '  kitman run intent <run> [--set-goal <text>] [--add-constraint <text>] [--remove-constraint <id>] [--corrections on|off]',
  '  kitman run drift <run> [--dismiss <constraint> --reason <text>]',
  '  kitman run files <run> [--step <step>]',
  '  kitman run file get <run> <id> [--out <path>] [--align]',
  '  kitman run file read <run> <id> [--offset <bytes>] [--length <bytes>] [--align]',
  '  kitman run file search "<query>" [--regex] [--case-sensitive] [--task <key|id>] [--run <id>] [--loop <loop>] [--check <name>] [--status <status>] [--since <iso>] [--until <iso>] [--name <text>] [--limit <n>] [--cursor <token>]',
  '  kitman run test-failures [--task <key|id>] [--run <id>] [--loop <loop>] [--check <name>] [--test <text>] [--since <iso>] [--until <iso>] [--limit <n>]',
  '  kitman run list [--team <id>] [--loop <loop>] [--state <state>[,<state>…]] [--limit <n>] [--no-graph] [--json]   (--no-graph leaves out mini graphs and reads faster)',
  '  kitman run wait <run> [--until attention|finished]',
  '  kitman run answer <run> ["<option or words>"] [--question <name>]   (on a terminal, with no answer: asks each open Question)',
  '  kitman run steer <run> "<note for the agent>"',
  "  kitman run terminal <run> [--runner <runner>]   (opens a shell as the project's user in the Run's Environment, on its Runner's machine)",
  "  kitman run ports <run> [open <port>|close <port>] [--runner <runner>]   (lists listening ports in the Run's Environment, or opens/closes one on this machine's loopback)",
  "  kitman run attach <run> [--take-over|--end]   (runs the Run's open converse Step as your own Harness here, or takes over the agent's terminal in its Environment; --end ends a converse Step unattached)",
  "  kitman run follow <run>   (prints its agents' Transcripts as they grow, until the Run settles)",
  '  kitman transcript <run> [--step <step>] [--attempt <n>]',
  '  kitman run stop <run>',
  '  kitman run resume <run> [--steer "<note for the retried Step>"]',
  '  kitman run close <run> --complete|--abandoned [--reason <text>]',
  '  kitman run actions <run>',
  '  kitman run children <run>',
  '  kitman run action <run> <action> [--override-blockers]',
  '  kitman task assign <task> --to <person>   (by email, name or id)',
  '  kitman task assign <task> --loop <loop> [--override-blockers]   (starts a Run of the Loop on the Task; you stay its owner)',
  `  kitman task ${missionNoun.command} <task> <${missionNoun.command}>|none   (by name or id; none takes it out of its ${missionNoun.noun})`,
  '  kitman inbox [--unread|--snoozed|--done]',
  '  kitman inbox my-teams [--team <team>]',
  '  kitman inbox read|unread|done|undone|unsnooze <task:id|run:id|proposal:id|mission_update:id>...',
  '  kitman inbox snooze <task:id|run:id|proposal:id|mission_update:id>... --until <time>',
  '  kitman inbox unsubscribe <task>...',
  '  kitman cr show <id|url> [--json]   (its branches, head and, once merged, the revision it merged as)',
  '  kitman cr approve <id|url> [--summary <text>]   (approves the head Kitman last saw; only a person, not an agent or a tool acting for one)',
  '  kitman cr request-changes <id|url> --summary <text>',
  "  kitman cr merge-through <id|url>   (lets it merge while a person holds its target branch's merge turn)",
  '  kitman finding list --run <run> | --change-request <cr> [--json]   (lists Review findings with fates and raising attempts)',
  '',
  '',
  'Loops and Agents the Kits deployed here declare (kitman deploy changes them):',
  '  kitman loop list',
  '  kitman loop show <loop>',
  '  kitman loop starts [--limit <n>]   (what Events started, or why they started nothing)',
  '  kitman loop when <loop> <event> on|off   (turn an automatic start on or off for the Team)',
  `  kitman loop input <loop> [--team <team>|${missionNoun.flag} <${missionNoun.command}>] [--when <name>] [<field>=<value>...] [--off|--on] [--clear]`,
  `                                          (read or set the Workspace's, a Team's or a ${missionNoun.noun}'s Input Defaults)`,
  "  kitman agent list [--team <team>] [--loop <loop>]   (each Agent as the Team's Runs resolve it, or the Workspace's without a Team; --loop resolves each role of that Loop)",
  '  kitman agent resolve <agent> [--team <team>] [--loop <loop>] [--role <role>] [--task <task>] [--fact <name>=<value>]... [--json]   (dry-run resolves an Agent for a Task and/or explicit Facts without writing anything)',
  '  kitman agent report [<agent>] [--exact] [--loop <loop>] [--team <team>] --since <time> [--until <time>] [--by agent,harness,model,effort] [--json]   (how each Harness, model and effort performed)',
  '  kitman agent rules [--team <team>] [--json]   (Agent Rules and predicates in position order)',
  '  kitman agent set <agent[,<agent>...]|--all-agents> [--when <predicate JSON or @file>] [--profile <p>[,<p>...]] [--effort <e>] [--add-skill <s>] [--remove-skill <s>] [--instructions-section "<heading>" --instructions-file <path> [--append|--replace]] [--loop <loop>] [--role <role>] [--clear candidates|effort|skills|instructions] [--team <team>] [--json]   (creates or updates the rule with exact match, keeping omitted fields)',
  '  kitman agent unset <agent[,<agent>...]|--all-agents> [--when <predicate JSON or @file>] [--loop <loop>] [--role <role>] [--team <team>] [--json]   (deletes the rule with exact match)',
  "  kitman routing [--domain <domain>] [--json]   (the Workspace's live model routing table and fleet supply)",
  '  kitman profile list [--team <team>] [--json]   (active Model Profiles; Team Profiles shadow Workspace Profiles)',
  '  kitman profile show <name> [--team <team>] [--json]',
  '  kitman profile set <name> --harness <h> --model <m> [--effort <e>] [--context-window <n>] [--team <team>] [--json]   (declaratively creates or updates a Profile, clearing omitted --effort or --context-window, writes an immutable revision, and prints any Runner validation warning)',
  '  kitman profile delete <name> [--team <team>] [--json]   (writes a deleted revision; prior revisions stay readable)',
  '  kitman profile history <name> [--team <team>] [--json]   (every revision with who and when)',
  '  kitman profile restore <name> --revision <n> [--team <team>] [--json]   (restores a prior revision as a new revision)',
  '  kitman price list [--harness <h>] [--team <team>] [--json]   (shipped model price catalogue and effective overrides)',
  '  kitman price show <model> [--harness <h>] [--profile <p>] [--team <team>] [--json]   (effective per-field USD/1M prices and provenance)',
  '  kitman price set <model> [--harness <h>] [--profile <p>] [--input <usd>] [--output <usd>] [--cache <usd>] [--team <team>] [--json]   (sets a revisioned price override; 0 allowed, omitted fields inherit)',
  '  kitman price history <model> [--harness <h>] [--profile <p>] [--team <team>] [--json]   (revision history for price overrides)',
  '  kitman budget list [--team <team>] [--json]   (active Budgets with current-period spend, remaining, and completeness; Team shadows Workspace)',
  '  kitman budget show <name> [--team <team>] [--json]   (show an active Budget and its live UTC period status)',
  '  kitman budget set <name> --amount <usd> --period <day|week|month> [--agent <a>] [--exact] [--loop <l>] [--team <team>] [--json]   (create or update a revisioned Budget; amount > 0 required)',
  '  kitman budget delete <name> [--team <team>] [--json]   (writes a deleted revision; prior revisions stay readable)',
  '  kitman budget history <name> [--team <team>] [--json]   (immutable revision history for a Budget)',
  '  kitman quota [--harness <h>] [--team <team>] [--json]   (per-Runner quota holds, reported resets, estimated windows, and usage since last reset)',
  '  kitman classifier list [--team <team>] [--json]   (active Classifiers; Team Classifiers shadow Workspace Classifiers)',
  '  kitman classifier show <name> [--team <team>] [--json]',
  '  kitman classifier set <name> --file <json> [--team <team>] [--json]   (declaratively creates or updates a Classifier from a JSON file and writes an immutable revision)',
  '  kitman classifier delete <name> [--team <team>] [--json]   (writes a deleted revision; prior revisions stay readable)',
  '  kitman classifier history <name> [--team <team>] [--json]   (every revision with who and when)',
  '  kitman classifier restore <name> --revision <n> [--team <team>] [--json]   (restores a prior revision as a new revision)',
  '  kitman classifier tags <task> [--json]   (each effective Classifier tag for a Task, with stage, correction, model result, and flags)',
  '  kitman classifier correct <task> <classifier>=<tag>[,<tag>] | <classifier> --clear [--json]   (sets, replaces, or clears a human Classifier tag correction)',
  `  kitman experiment list [--team <team>] [--json]   (active Experiments for the Workspace or Team)`,
  `  kitman experiment show <e> [--team <team>] [--json]   (shows an Experiment with errorRate and Bonferroni perInterval rate)`,
  `  kitman experiment create --file <json> [--error-rate <r>] [--team <team>] [--json]   (creates a draft Experiment; --error-rate overrides JSON errorRate. ${ExperimentErrorRateHelp})`,
  `  kitman experiment update <e> [--file <json>] [--error-rate <r>] [--team <team>] [--json]   (edits a draft Experiment; --error-rate overrides JSON errorRate. ${ExperimentErrorRateHelp})`,
  `  kitman experiment delete <e> [--team <team>] [--json]   (deletes a draft Experiment while keeping its revision history)`,
  `  kitman experiment history <e> [--team <team>] [--json]   (every revision with status, action, arms, and errorRate)`,
  `  kitman experiment start <e> [--team <team>] [--json]   (starts a draft Experiment, refusing overlaps in the same Owner and pinning Profile revisions)`,
  `  kitman experiment advance <e> [--team <team>] [--json]   (advances a running canary Experiment to its next step; only a person may advance)`,
  `  kitman experiment stop <e> [--team <team>] [--json]   (stops a running Experiment)`,
  `  kitman experiment propose <e> --arm <arm> [--team <team>] [--json]   (opens a Proposal for an Experiment arm; disqualifying measures are named when it does not qualify)`,
  '',
  'Kits of your own, to deploy with kitman deploy:',
  '  kitman init --kit [dir]            (a new Kit with an example Loop and a GitLab pipeline)',
  '  kitman loop fork <loop> [dir]      (a new Kit that forks a software-engineering Loop, replacing one Step)',
  "  kitman loop outline <loop> [dir] [--mermaid] [--out <file>]   (the Steps, branches, repeats and ends read from a Kit's source)",
  '',
  "A repository's or a Kit's kitman.config.ts:",
  '  kitman validate [path] [--json]   (evaluates the nearest kitman.config.ts at or above the path, a Kit as kitman kit build does without writing it, or a repository config with what it extends; prints what it resolves to and where each part came from, and exits 1 naming the key path of each error)',
  '',
  "The current repository's checks, from its kitman.config.ts or conventional tasks:",
  '  kitman verify list   (each check this checkout resolves, and where it comes from)',
  '  kitman verify run [names…] [--sandbox]   (runs them as a verification does; needs no login)',
  '',
  'Surfaces this checkout declares, brought up on this machine; needs no login:',
  '  kitman surface up <name>   (brings it up, prints its address and state directory, and keeps it up until you stop it)',
  "  kitman surface run <name> -- <command>   (runs the command against it, tears it down and exits with the command's code)",
  '  kitman surface capture <name> --targets <json> [--variant <name>]... --out <dir>   (captures each target in every variant, or those named, and prints the captures and problems as JSON)',
  '',
  'Secrets, for the Workspace or with --team for one Team; values are write-only:',
  '  <command> | kitman secret set <name> [--host <host>...] [--team <team>]   (reads the value from stdin; a Step may send it only to these hosts, kept when none is given)',
  '  <command> | kitman secret set <name> --deploy-target <target> [--repository <owner/name>] [--team <team>]   (only a deploy of the repository, by default the current one, to that target gets it, as a value, once a person has approved its deploy files)',
  '  kitman secret delete <name> [--deploy-target <target> [--repository <owner/name>]] [--team <team>]',
  '  kitman secret list [--team <team>]',
  '  kitman secret move <name> [--deploy-target <target> [--repository <owner/name>]] [--team <team>] --to <team>|workspace',
  '',
  'Registry Connections, push credentials for a container registry, for the Workspace or with --team for one Team; credentials are write-only:',
  '  <command> | kitman registry add <name> --host <host> --username <user> [--path-prefix <path>] [--repository <path>] [--team <team>]   (reads the credential from stdin and checks that it can push to --repository, else to --path-prefix)',
  '  kitman registry remove <name> [--team <team>]',
  '  kitman registry list [--team <team>]',
  '',
  "Network hosts the Workspace's, a Team's or one Run's agent Steps and checks may reach, or may not; a repository names its own in its kitman.config.ts:",
  '  kitman network-host list [--workspace | --team <team> | --run <run>]',
  '  kitman network-host list --defaults [--json]   (what every Environment reaches with nothing set, by group; needs no login)',
  '  kitman network-host add <host> --workspace | --team <team> | --run <run>   (example.com, example.com:8443 or *.example.com; --run lasts until the Run settles, for who may answer its Questions)',
  '  kitman network-host remove <host> --workspace | --team <team> | --run <run>',
  "  kitman network-host block <host> --workspace | --team <team>   (nothing below can open it; --workspace needs an owner or admin; not Kitman's own hosts or a model's)",
  '  kitman network-host unblock <host> --workspace | --team <team>',
  '',
  'Policies the Workspace, a Team or a Run may block for its own Runs, webSearch or subscriptions (logins other than an API key); a repository blocks its own in its kitman.config.ts:',
  '  kitman policy show --workspace | --team <team> | --run <run>   (each level that blocks one)',
  '  kitman policy block <policy> --workspace | --team <team> | --run <run>   (no level below can lift it; --workspace needs an owner or admin)',
  '  kitman policy unblock <policy> --workspace | --team <team> | --run <run>',
  '',
  'Shared resources Runs claim, such as a deploy target:',
  '  kitman claim list',
  '  kitman claim hold <resource> --reason <text>   (no Run gets it until released; merge:<RepoBinding id>:<branch> stops merges into that branch)',
  '  kitman claim release <resource> --reason <text>',
  '',
  'A private Team, and all it holds, is seen by its members alone:',
  '  kitman team private <team>',
  '  kitman team open <team>',
  '  kitman team invite <team> <person>',
  '  kitman team delivery <team> gated|auto   (only a person, signed in as an owner or admin)',
  '  kitman team milestones <team> [<milestone> <state>|none] [--json]   (the state each milestone moves a Task to; released is a full Release containing its changes)',
  "  kitman team scope <team> required|optional   (whether agents must state a Task's scope; only a person)",
  '  kitman team embedder <team> [on|off] [--json]   (show where this Team’s text goes, or turn embedding on|off for a Private Team)',
  '',
  `When Release runs: on each merge, when a Milestone is done, when a ${missionNoun.noun} is done, or only when a person, a Schedule or a Loop starts it (manual). A ${missionNoun.noun} inherits its Team's, a Team the Workspace's:`,
  `  kitman release workspace [merge|milestone|${missionNoun.command}|drain|manual] [--max-wait <minutes>] (setting it needs an owner or admin)`,
  `  kitman release team <team> [merge|milestone|${missionNoun.command}|drain|manual|inherit] [--max-wait <minutes>]`,
  `  kitman release ${missionNoun.command} <${missionNoun.command}> [merge|milestone|${missionNoun.command}|drain|manual|inherit] [--max-wait <minutes>]`,
  `  kitman release ${missionNoun.command} <${missionNoun.command}> branch [<name>|none]   (the branch its work merges into; none merges into each repository's default branch)`,
  `  kitman release milestone <${missionNoun.command}> <milestone> branch [<name>|none]   (made from and delivering into its ${missionNoun.noun}'s branch; none takes the ${missionNoun.noun}'s)`,
  `  kitman release task <task> branch [<name>|none]   (its own, whatever its Milestone and ${missionNoun.noun} say; none takes theirs)`,
  '  kitman release list [<repository>] [--no-prereleases] [--limit <n>] [--after <cursor>] [--json]   (each Release Kitman recorded, newest first, with where it is deployed, its ChangeRequests and Tasks; with a repository, what each branch merged that no Release contains)',
  '  kitman release show <tag> | <release id> | <repository> <tag> [--since <tag>] [--json]   (where it is deployed, and the ChangeRequests and Tasks it contains, as read from the forge; --since, those between an earlier Release and it)',
  `  kitman release status [--json]   (each repository's latest Release, what merged since that no Release contains, and the ${missionNoun.plural} whose work it is, with how to release one now)`,
  '  kitman release targets [<repository>] [--json]   (each Deploy Target in its order: the Release it runs and since when, the Releases cut since that have not reached it with their Tasks and how to deploy one, and its deploys, failures and rollbacks with their Runs)',
  '  kitman release targets <repository> <target> --runners <runner,...>|none [--json]   (names the only Runners that deploy to it, whoever starts the Run, each one deploy at a time beside its other work; none, and the personal Runner of whoever started the Run deploys to it; a Workspace owner or admin only)',
  '',
  'Visions and their measures:',
  '  kitman vision measure list <vision> [--json]   (each measure with its latest value, target, which way is better, and its values since the Vision first became active)',
  '  kitman vision measure add <vision> <name> (--unit <unit> --direction up|down | --source <catalog key>) --target <number> [--baseline <number>] [--json]   (a catalog key sets the unit and direction; its owner or a Workspace admin only)',
  '  kitman vision measure record <vision> <measure> <value> [--at <time>] [--json]   (a value as at that time, now when left out; never in the future)',
  '',
  `The PM of a Vision or a ${missionNoun.noun}:`,
  '  kitman pm <vision|mission>   (talks to its PM: starts a talk-to-pm Run and attaches your own Harness to its conversation, which writes only Memory about it, steers to its running PM, and for a Vision its Proposals and shaping; name a subject called on, off, show or shape by its id)',
  '  kitman pm show <vision|mission> [--limit <n>] [--cursor <cursor>] [--json]   (the PM: off, running or paused and its Run, its token spend total and per Task released while a PM was on over the Missions you can see, and its actions, newest first, each as a sentence with any words of the PM and any details)',
  '  kitman pm on <vision|mission> [--json]   (turns on the PM of a Vision, or of a Mission that serves none: one PM Run you own drives its active Missions; its owner, lead or a Workspace admin only)',
  '  kitman pm off <vision|mission> [--json]   (turns the PM off: ends its PM Run and the Child Runs driving its Missions as abandoned)',
  "  kitman pm shape <vision> [--json]   (asks the Vision's PM to propose, ranked, the Missions it judges serve its measures; its owner or a Workspace admin only)",
  '',
  `${missionNoun.plural}:`,
  `  kitman ${missionNoun.command} show <${missionNoun.command}> [--json]   (per repository: its target branch and the ChangeRequest delivering it, level, behind or in conflict, its Tasks merged and not released, its Releases and latest Release Run, and the Input Defaults its Releases take)`,
  `  kitman ${missionNoun.command} updates <${missionNoun.command}> [--json]   (its posted Updates, newest first, each with who drafted and who approved it)`,
  `  kitman ${missionNoun.command} updates <${missionNoun.command}> auto|approve [--json]   (auto lets its PM post its Updates without approval, approve makes them wait for approval again; its lead or a Workspace admin only, in person)`,
  `  kitman ${missionNoun.command} delivery-grant <${missionNoun.command}> [--json]   (how far its PM may deliver its work without asking, on which Deploy Targets, who allowed it and until when, and the latest merges, tags and deploys done or refused under its grants)`,
  `  kitman ${missionNoun.command} delivery-grant <${missionNoun.command}> set --ceiling <merge|tag|deploy> [--target <name>...] [--expires <YYYY-MM-DD|ISO>] [--json]   (gives or replaces the grant: deploy takes at least one --target, repeated for each, merge and tag take none; a date lasts to its end in UTC; it does not bound external CI deploys that a merge or tag push starts by itself; its lead or a Workspace admin only, in person)`,
  `  kitman ${missionNoun.command} delivery-grant <${missionNoun.command}> end [--json]   (ends the grant, keeping its recorded acts; its lead or a Workspace admin only, in person)`,
  `  kitman ${missionNoun.command} update <${missionNoun.command}> --planned-version <version>|none [--json]   (sets the full semver version its Releases cut under the mission-version Version Scheme; its lead or a Workspace admin only)`,
  `  kitman ${missionNoun.command} update <${missionNoun.command}> [--promise <text>|none] [--gate <task>|none] [--status <status>] [--json]   (sets its Promise and gate Task, its lead or a Workspace admin only, or its status; a gated ${missionNoun.noun} completes only once its gate is done and every other Task is closed)`,
  `  kitman ${missionNoun.command} release <${missionNoun.command}> [--milestone <milestone>] [--repository <repository>] [--when <clause>] [--yes] [--json]   (Release now, as the Milestone's close or else the ${missionNoun.noun}'s, with that When Clause's Input Defaults: shows what it tags, ships and deploys, and with --yes starts exactly that plan; after a Release that published its tag and failed, it deploys that tag again, cutting nothing)`,
  '',
  'Deploy Targets of a repository:',
  '  kitman deploy-target list <repository> [--json]   (its Deploy Targets in its order, then any other a Deploy named, with what each runs)',
  '  kitman deploy-target set <repository> <target>...|none   (its ordered list, such as staging production, none clears it; a Deploy may name any other target)',
  '  kitman deploy-target history [<repository> [<target>]] [--limit <n>] [--json]   (the Deploys Kitman recorded, newest first)',
  '',
  `Where delivery lands: on the default branch, or a sub-task on its epic's branch and the epic on the default branch once every sub-task is done. A ${missionNoun.noun} inherits its Team's, a Team the Workspace's:`,
  '  kitman land workspace [default|epic]   (setting it needs an owner or admin)',
  '  kitman land team <team> [default|epic|inherit]',
  `  kitman land ${missionNoun.command} <${missionNoun.command}> [default|epic|inherit]`,
  '',
  'Repositories, Memory and Decisions belong to the Workspace or one Team:',
  '  kitman repo list',
  '  kitman repo add [--from-current-repo] [--team <team>]',
  '  kitman repo move <repository> --to <team>|workspace',
  '  <command> | kitman repo token set <repository> --purpose fetch|push|agent   (reads a GitLab token from stdin and checks what it may do)',
  '  kitman repo token list <repository> [--purpose fetch|push|agent]',
  '  kitman repo token remove <repository> --purpose fetch|push|agent',
  '  kitman memory move <memory> --to <team>|workspace',
  '  kitman decision move <decision> --to <team>|workspace',
  '',
  'Kits, built from the current directory and deployed to the Workspace or with --team to one Team:',
  '  kitman deploy [--plan] [--team <team>]   (--plan prints what would change; deploying needs a clean tree)',
  '  kitman dev <loop> "<words>" [--input <json>] [--team <team>]   (runs the working tree on your personal Runner)',
  '  kitman kit build [dir] [--out <dir>]   (for prepack: writes the built Kit into the npm package)',
  '',
  'Kits on the Workspace, a Team with --team, or yourself with --me: deployed from a repository or installed from npm:',
  '  kitman kit list [--team <team>|--me]',
  '  kitman kit show <name> [--team <team>|--me]',
  '  kitman kit add <npm name> [--team <team>|--me]',
  '  kitman kit pin <name> <version> [--team <team>|--me]',
  '  kitman kit unpin <name> [--team <team>|--me]',
  '  kitman kit remove <name> [--team <team>|--me] [--yes]   (a deployed Kit prints the plan; it is removed only with --yes)',
  '',
  'Every docs, similar, signals, run, loop, agent, validate, verify, surface, secret, registry, policy, claim, deploy, dev and kit command takes --json.'
].join('\n')

/** Usage lines `kitman --help` leaves out, under the heading `kitman <command> --help` prints them with. */
const moreUsage: readonly (readonly [heading: string, lines: readonly string[]])[] = [
  [
    'Sign in and out, and see who and where you are:',
    [
      '  kitman login [--api-url <url>]',
      '  kitman logout [--all] [--api-url <url>]   (--all signs out of every Kitman API)',
      '  kitman whoami',
      '  kitman config show   (the API URL, Workspace and Team in use, and where each came from)'
    ]
  ],
  [
    'Workspaces and Teams in use:',
    [
      '  kitman workspace list',
      '  kitman workspace create <name>',
      '  kitman workspace use <workspace> [--local]   (--local writes it to this directory’s .kitman/config.json)',
      '  kitman workspace channel [stable|next]   (the releases its Runners and unpinned npm Kits follow; admins set it)',
      '  kitman feedback send bug|idea "<text>" [--run <run>...]   (shows exactly what is sent, and sends it once you confirm)',
      "  kitman feedback list [--limit <n>] [--cursor <cursor>]   (this Workspace's Kitman Feedback, newest first: its status and how Kitman resolved it)",
      "  kitman feedback agents [on|off]   (whether the Workspace's agents send Kitman Feedback bugs; an owner or admin sets it)",
      '  kitman embedder show [--json]   (the selected Runner-reported Embedder space or none, and the Workspace catalogue with Runner counts and routes)',
      '  kitman embedder set <space-key>|none [--json]   (select a catalogued Embedder space or none; only Workspace owners and admins change it)',
      '  kitman embedder status [--json]   (authorized source counts per status and kind, enumeration progress, and online Runner status for active and backfilling Embedders)',
      '  kitman embedder usage [--since <YYYY-MM-DD>] [--json]   (daily embedding tokens, requests, and unreported requests by purpose; cost is unknown)',
      '  kitman embedder failed [--json]   (failed embedding sources you may read, grouped by kind with their errors)',
      '  kitman embedder retry [<kind>:<id>] [--json]   (re-queue eligible failed sources or remove ineligible ones; omit <kind>:<id> for all Workspace failed sources, owner/admin only)',
      '  kitman team list',
      '  kitman team use <team> [--local]'
    ]
  ],
  [
    'Runners:',
    [
      '  kitman runner list',
      '  kitman runner show <runner> [--since <iso>]   (its state, how many Environments its last 200 Runs that used `vm` lost and to what, or with --since all such Runs that began after that time, how much memory and processor it may use now and what others on its machine use, the Environments it wants or runs without a claim, for `after-merge` or to prepare a snapshot or image, and while it drains to update: since when, until when, and the Runs it waits on)',
      '  kitman runner status|logs|restart <runner> [--follow]   (--follow keeps printing logs)',
      '  kitman runner drain <runner> [--no-wait]   (drains a Runner in a container so its pod can be replaced from a new image; waits until it stops unless --no-wait is given)',
      '  kitman runner remove [<runner>] [--force]   (takes the Runner off Kitman and this machine with everything it made there, and kitman with the last one; it asks before it ends running work, unless --force is given, and run again it finishes what was left)',
      "  kitman runner install [<runner>]   (moves this machine's service for the Runner into its slice, keeping the rest of it, and restarts it)",
      "  kitman runner engine install|status|remove [<runner>]   (the Engine, which runs the Runner's Environments, and Egress, which decides their connections, each a service of its own; Linux only)",
      "  kitman runner pod   (in a pod of a StatefulSet: joins with the pairing code under the pod's ordinal, once, then keeps its Runner, Engine and Egress running; see deploy/kubernetes)",
      "  kitman egress serve --runner <runner> --port <port> [--directory <dir>]   (decides every connection out of the Runner's Environments, on this machine's loopback, until it is stopped; --directory is where it keeps its files)",
      '  kitman runner doctor [<runner>] [--team <team>] [--backend <backend>]',
      '  kitman runner register [<name>] [--backend herdr] [--team <team>] [--scope-type workspace|team|personal] [--scope-id <id>]',
      '    [--team-access all|selected] [--role deploy]   (registers this machine as a Runner of the active Workspace; with the role deploy, one that runs only deploys to targets that name it, on this machine itself, and needs no Harness)',
      '  kitman runner deploys accept <repository> <target> [--allow <name>,<name>]   (lets this machine run the deploys of that repository, such as github.com/acme/app, to that Deploy Target, for each of its Runners a target names; they may set only the variables and Secrets --allow names; Kitman cannot change it)',
      '  kitman runner deploys revoke <repository> <target>   (takes that back, with the names it allowed)',
      '  kitman runner deploys list   (the deploys this machine accepts, and the names each allows)',
      '  kitman runner heartbeat <runner>',
      '  kitman runner rescope <runner> --scope-type workspace|team|personal [--scope-id <id>] [--team-access all|selected]',
      '  kitman runner grant list <runner>   (the Teams a Runner serving selected Teams serves)',
      '  kitman runner grant add|remove <runner> --team <team>',
      '  kitman runner replica list <runner>',
      '  kitman runner sizes <runner>   (the memory, cores and duration it expects work to need, by repository and kind of work or check)',
      '  kitman runner room <runner> [--days <n>]   (what `auto` would have started beside what the set numbers did, over the last 7 days or up to 30)',
      '  kitman runner embedders <runner>   (the embedders each replica reports, their status, reason, route, and online state)',
      '  kitman runner models [--team <team>] [--harness <harness>] [--json]   (models offered by online Runners eligible for the Workspace or Team, and where lists are unknown)',
      '  kitman runner holds <runner>   (the Harnesses it launches no Step on, why, and until when)',
      '  kitman runner holds clear <runner> --harness <harness>   (once the Harness is logged in again, or its quota reset)',
      '  kitman runner login add claude [<runner>] [--login-file <path>]   (puts your own Claude subscription login on your personal Runner, on its machine, once you accept what that risks; best is the token of `claude setup-token`; Kitman never gets the login)',
      '  kitman runner login add codex [<runner>]   (runs Codex sign-in in a throwaway Environment and keeps the login on your personal Runner, strictly one Step at a time; never copies ~/.codex/auth.json)',
      '  kitman runner login list [<runner>]   (the kind of each login it has, and when you accepted it)',
      '  kitman runner login remove claude|codex [<runner>]   (deletes the login from its machine, and says how to revoke it)',
      '  kitman runner attach|detach <workspace> --runner <runner>   (your personal Runner, in another Workspace you are a member of)',
      '  kitman runner attachments <runner>',
      '  kitman runner bootstrap|install --local [--profile <profile>]   (prepares this machine; creates nothing in Kitman)'
    ]
  ],
  [
    'Code Mode MCP and Harness setup:',
    [
      '  kitman mcp   (serves the Code Mode MCP on stdio)',
      '  kitman mcp setup --name <tool> [--local]   (a delegated credential for an MCP client)',
      "  kitman sync [--harness <id>]   (writes your Kits' skills and MCP servers into this machine's Harnesses)"
    ]
  ],
  [
    'Tasks of the active Team:',
    [
      '  kitman task list [--status <state>]',
      '  kitman task show <task>',
      '  kitman task thread <task> [--limit <n>]',
      '  kitman task note|decision <task> "<text>"|--content <text>|--stdin [--session <session>]',
      '  kitman task sessions <task>',
      '  kitman task session-updates <session>',
      '  kitman task dependencies <task>',
      '  kitman task suggestions <task> [--limit <n>] [--json]',
      '  kitman task suggestion accept <task> <candidate> --kind duplicate|related [--json]',
      '  kitman task suggestion dismiss <task> <candidate> [--json]',
      '  kitman task assets <task> [--limit <n>]',
      '  kitman task upload-asset <task> <path> [--filename <name>] [--content-type <type>] [--description <text>] [--session <session>]',
      '  kitman task download-asset <asset> <path>',
      '  kitman task delete-asset <asset>'
    ]
  ],
  [
    'Memory, Proposals and Decisions:',
    [
      '  kitman memory list [--status <status>] [--scope-type <scope>] [--scope-id <id>] [--vision <vision>|--mission <mission>] [--limit <n>] [--after <cursor>]',
      '  kitman memory add "<text>"|--content <text>|--stdin --vision <vision>|--mission <mission>',
      '  kitman memory propose "<text>"|--content <text>|--stdin --scope-type <scope> --scope-id <id>',
      '  kitman memory approve|reject|deprecate|withdraw <memory>',
      '  kitman proposal list [--team <team>] [--status <status>] [--target-type <type>] [--limit <n>]',
      '  kitman proposal show <proposal>',
      '  kitman proposal approve <proposal> [<revision>]   (a mission Proposal needs the revision you reviewed, and creates its Mission)',
      '  kitman proposal reject <proposal> <revision>',
      '  kitman decision list [--team <team>] [--status <status>] [--limit <n>]',
      '  kitman decision show <decision>'
    ]
  ],
  [
    'ContextPacks:',
    ['  kitman context <task> [--mode planning|implementation|debugging|review|handoff]   (implementation by default)']
  ],
  [
    'Loops in the catalog:',
    ['  kitman loop catalog [--limit <n>]', '  kitman loop validate|test <loop> [--input <json>]']
  ],
  [
    'Deploy Bindings, which deploy a Kit when its repository branch changes:',
    [
      '  kitman deploy bindings',
      '  kitman deploy bind --branch <branch> [--team <team>]   (binds the current repository)',
      '  kitman deploy unbind <binding>'
    ]
  ],
  [
    'Operations:',
    [
      '  kitman schedule publish <schedule> [--input <json>] [--idempotency-key <key>]',
      '  kitman delivery deliver|reconcile [<delivery>] [--input <json>] [--idempotency-key <key>]',
      '  kitman reconcile <delivery> [--input <json>] [--idempotency-key <key>]',
      '  kitman lifecycle capabilities|show',
      '  kitman trigger [--event <event>] [--input <json>] [--idempotency-key <key>]',
      '  kitman work-unit list [--work-unit-kind <kind>] [--status <status>] [--runner <runner>] [--replica <replica>] [--run <run>] [--limit <n>]',
      '  kitman work-unit show|get <work unit>',
      '  kitman work-unit claim|start|heartbeat|complete|fail|cancel <work unit> [--input <json>] [--idempotency-key <key>]'
    ]
  ]
]

const run = '01a1e94e-0e3b-751c-9bab-5b931ddc7f27'

/** At least one per usage line; each goes with the usage lines its leading words name. */
const examples: readonly string[] = [
  'kitman init --yes',
  'kitman init --kit my-kit',
  'kitman pair 4F7K-9QX2',
  'kitman pair 4F7K-9QX2 --vm',
  'kitman pair 8HJD-2MZP --credential-file ./runner.json',
  'kitman pair 8HJD-2MZP --deploy github.com/acme/app production',
  'kitman runner start --credential-file ./runner.json',
  'kitman docs search "override an agent harness for a team" --limit 5',
  'kitman docs read loop-operations#agents-and-effort',
  'kitman similar KIT-42 --kinds task,decision --limit 10',
  'kitman similar --text "runner sandbox timeout" --team platform',
  'kitman signals tokens.input latency.ms --agent reviewer --since 2026-12-01 --by harness,model',
  'kitman runner settings my-runner --compute-concurrency 2 --sandbox srt',
  'kitman runner settings my-runner --harness-version codex=previous',
  'kitman runner settings history my-runner',
  'kitman runner list',
  'kitman runner show my-runner',
  'kitman runner show my-runner --since 2026-12-18T00:00:00Z',
  'kitman runner logs my-runner --follow',
  'kitman runner drain my-runner',
  'kitman runner remove my-runner',
  'kitman runner install my-runner',
  'kitman runner engine install my-runner',
  'kitman runner pod',
  'kitman egress serve --runner my-runner --port 20100',
  'kitman runner doctor my-runner',
  'kitman runner register "Build box" --backend herdr --scope-type team --scope-id platform',
  'kitman runner register fleet-eu --backend herdr --role deploy',
  'kitman runner deploys accept github.com/acme/app production --allow NPM_TOKEN,REGION',
  'kitman runner deploys revoke github.com/acme/app production',
  'kitman runner deploys list',
  'kitman runner heartbeat my-runner',
  'kitman runner rescope my-runner --scope-type workspace --team-access selected',
  'kitman runner grant list my-runner',
  'kitman runner grant add my-runner --team platform',
  'kitman runner replica list my-runner',
  'kitman runner sizes my-runner',
  'kitman runner room my-runner --days 14',
  'kitman runner embedders my-runner',
  'kitman runner models --team platform',
  'kitman runner holds my-runner',
  'kitman runner holds clear my-runner --harness antigravity',
  'kitman runner login add claude my-runner',
  'kitman runner login add codex my-runner',
  'kitman runner login list my-runner',
  'kitman runner login remove claude my-runner',
  'kitman runner attach 01a1ea66-7081-7da2-8adb-bf5e8e7d3c44 --runner my-runner',
  'kitman runner attachments my-runner',
  'kitman runner bootstrap --local --profile local-fast',
  `kitman run start build "Fix the flaky login test" --team platform`,
  `kitman run start revert !123 "it locks people out of sign-in"`,
  `kitman run show ${run}`,
  `kitman run explain ${run} --step implement`,
  `kitman run intent ${run} --add-constraint "Keep the public API unchanged"`,
  `kitman run drift ${run}`,
  `kitman run files ${run} --step implement`,
  `kitman run file get ${run} 01a1e9a0-6c1f-7d4b-8e21-3f0c2a9b7d10 --out screenshot.png`,
  `kitman run file read ${run} 01a1e9a0-6c1f-7d4b-8e21-3f0c2a9b7d10 --offset 65536 --length 16384`,
  'kitman run file search "Vue warn" --check platform-quality --status failed',
  'kitman run test-failures --check test --since 2026-12-01T00:00:00Z',
  'kitman run list --loop build --state running,needs_you --limit 10',
  `kitman run wait ${run} --until finished`,
  `kitman run answer ${run} "Yes, ship it" --question approve`,
  `kitman run steer ${run} "Use the existing retry helper"`,
  `kitman run terminal ${run}`,
  `kitman run ports ${run}`,
  `kitman run ports ${run} open 3000`,
  `kitman run attach ${run} --take-over`,
  `kitman run follow ${run}`,
  `kitman transcript ${run} --step implement --attempt 2`,
  `kitman run stop ${run}`,
  `kitman run resume ${run} --steer "The migration already exists; reuse it"`,
  `kitman run close ${run} --abandoned --reason "Superseded by KIT-43"`,
  `kitman run actions ${run}`,
  `kitman run children ${run}`,
  `kitman run action ${run} retry`,
  'kitman task assign KIT-42 --to ada@example.com',
  'kitman task assign KIT-42 --loop build',
  `kitman task ${missionNoun.command} KIT-42 "0.11.0 - Loop stability"`,
  'kitman task list --status "In Progress"',
  'kitman task show KIT-42',
  'kitman task thread KIT-42 --limit 20',
  'kitman task note KIT-42 "Reproduced on master"',
  'kitman task sessions KIT-42',
  'kitman task session-updates 01a1e9b2-55d0-7c3e-9a41-0d6e2f8b1c33',
  'kitman task dependencies KIT-42',
  'kitman task suggestions KIT-42 --limit 5',
  'kitman task suggestion accept KIT-42 KIT-39 --kind duplicate',
  'kitman task suggestion dismiss KIT-42 KIT-39',
  'kitman task assets KIT-42',
  'kitman task upload-asset KIT-42 ./trace.log --content-type text/plain',
  'kitman task download-asset 01a1e9c4-1b7a-7f02-8d55-6a3e9c0f2b44 ./trace.log',
  'kitman task delete-asset 01a1e9c4-1b7a-7f02-8d55-6a3e9c0f2b44',
  'kitman inbox --unread',
  'kitman inbox my-teams --team platform',
  `kitman inbox read task:KIT-42 run:${run}`,
  'kitman inbox snooze task:KIT-42 --until 2026-11-18T09:00',
  'kitman inbox unsubscribe KIT-42',
  'kitman cr show 128',
  'kitman cr approve 128 --summary "Looks good"',
  'kitman cr request-changes 128 --summary "The migration drops a column still read by the API"',
  'kitman cr merge-through 128',
  `kitman finding list --run ${run}`,
  'kitman finding list --change-request 128',
  'kitman loop list',
  'kitman loop show build',
  'kitman loop starts --limit 20',
  'kitman loop when conductor change_request.pipeline on',
  `kitman loop input release ${missionNoun.flag} '0.14.0 - Release flows' --when milestone prerelease=rc`,
  'kitman loop input build --team KIT maxRounds=5',
  'kitman loop fork build ./kits/my-build',
  'kitman loop outline release ./kits/software-engineering --mermaid',
  'kitman loop catalog',
  'kitman loop validate build --input \'{"task":"KIT-42"}\'',
  'kitman agent list --team KIT',
  'kitman agent resolve writer --team KIT --task KIT-42 --fact run.depth=1',
  'kitman agent report reviewer --since 2026-12-01 --by model',
  'kitman agent rules',
  'kitman agent set code-reviewer --profile opus,sonnet --effort high',
  'kitman agent set --all-agents --when \'{"fact":"tag.area","in":["frontend","design"]}\' --profile opus',
  'kitman agent unset code-reviewer',
  'kitman routing --domain backend',
  'kitman profile list',
  'kitman profile show neon',
  'kitman profile set neon --harness antigravity --model gemini-4-neon --effort medium',
  'kitman profile delete neon',
  'kitman profile history neon',
  'kitman profile restore neon --revision 1',
  'kitman price list --harness antigravity',
  'kitman price show gemini-4-neon-high',
  'kitman price set gemini-4-neon --output 10 --team backend',
  'kitman price history gemini-4-neon',
  'kitman budget list',
  'kitman budget show daily-build',
  'kitman budget set daily-build --amount 25 --period day --loop build --team backend',
  'kitman budget delete daily-build',
  'kitman budget history daily-build',
  'kitman quota --harness antigravity',
  'kitman classifier list',
  'kitman classifier show area',
  'kitman classifier set area --file area.json',
  'kitman classifier delete area',
  'kitman classifier history area',
  'kitman classifier restore area --revision 1',
  'kitman classifier tags KIT-42',
  'kitman classifier correct KIT-42 complexity=complex',
  'kitman experiment list',
  'kitman experiment show exp-123',
  'kitman experiment create --file experiment.json --error-rate 0.1',
  'kitman experiment update exp-123 --error-rate 0.05',
  'kitman experiment delete exp-123',
  'kitman experiment history exp-123',
  'kitman experiment start exp-123',
  'kitman experiment advance exp-123',
  'kitman experiment stop exp-123',
  'kitman experiment propose exp-123 --arm challenger',
  'kitman verify list',
  'kitman verify run test',
  'kitman surface up web',
  'kitman surface run web -- bun scripts/measure-layout.ts',
  'kitman surface capture web --targets \'[{"id":"home","locator":{"path":"/"}}]\' --variant phone --out captures',
  'printf %s "$TOKEN" | kitman secret set NPM_TOKEN --host registry.npmjs.org --team platform',
  'printf %s "$TOKEN" | kitman secret set NPM_TOKEN --deploy-target npm',
  'kitman secret delete NPM_TOKEN --team platform',
  'kitman secret list --team platform',
  'kitman secret move NPM_TOKEN --team platform --to workspace',
  'printf %s "$TOKEN" | kitman registry add images --host registry.gitlab.com --username deployer --path-prefix acme/app --team platform',
  'kitman registry remove images --team platform',
  'kitman registry list --team platform',
  'kitman network-host list --team platform',
  'kitman network-host list --defaults',
  'kitman network-host add registry.npmjs.org --team platform',
  'kitman network-host remove registry.npmjs.org --team platform',
  'kitman network-host add docs.example.com --run run-1',
  'kitman network-host block pastebin.com --workspace',
  'kitman network-host unblock pastebin.com --workspace',
  'kitman policy show --run run-1',
  'kitman policy block webSearch --team platform',
  'kitman policy unblock webSearch --team platform',
  'kitman policy block subscriptions --workspace',
  'kitman claim list',
  'kitman claim hold merge:repo-1:main --reason "0.14.0-rc.1 is cut; fixes only"',
  'kitman claim release staging --reason "Rolled back by hand"',
  'kitman team list',
  'kitman team use platform',
  'kitman team private platform',
  'kitman team open platform',
  'kitman team invite platform ada@example.com',
  'kitman team delivery platform gated',
  'kitman team milestones platform released Released',
  'kitman team scope platform required',
  'kitman team embedder platform off',
  'kitman release workspace merge',
  'kitman release team platform milestone',
  'kitman release team platform drain --max-wait 60',
  `kitman ${missionNoun.command} updates "Loop stability"`,
  `kitman release ${missionNoun.command} "Loop stability" inherit`,
  `kitman release ${missionNoun.command} "Loop stability" branch release/next`,
  'kitman release milestone "Loop stability" "First cut" branch release/next-m1',
  'kitman release task KIT-12 branch release/1.x',
  'kitman release list acme/platform',
  'kitman release show acme/platform v1.3.0',
  'kitman release show v1.3.0 --since v1.2.0',
  'kitman release status',
  'kitman release targets acme/platform',
  'kitman release targets acme/platform production --runners fleet-eu,fleet-us',
  'kitman vision measure list Growth',
  'kitman vision measure add Growth "Weekly users" --unit users --direction up --target 1000 --baseline 400',
  'kitman vision measure record Growth "Weekly users" 520 --at 2026-12-01T09:00',
  'kitman pm Growth',
  'kitman pm show Growth',
  'kitman pm on Growth',
  'kitman pm off Growth',
  'kitman pm shape Growth',
  `kitman ${missionNoun.command} show "0.15.0 - Release flows"`,
  `kitman ${missionNoun.command} update "Release flows" --planned-version 0.15.0`,
  `kitman ${missionNoun.command} delivery-grant "Release flows" set --ceiling deploy --target staging --expires 2027-01-31`,
  `kitman ${missionNoun.command} release "0.15.0 - Release flows" --milestone Flows`,
  `kitman ${missionNoun.command} release "0.15.0 - Release flows" --yes`,
  'kitman deploy-target list acme/platform',
  'kitman deploy-target set acme/platform staging production',
  'kitman deploy-target history acme/platform production',
  'kitman land workspace default',
  'kitman land team platform epic',
  `kitman land ${missionNoun.command} "Loop stability" inherit`,
  'kitman repo list',
  'kitman repo add --from-current-repo --team platform',
  'kitman repo move platform/api --to workspace',
  'printf %s "$TOKEN" | kitman repo token set platform/api --purpose fetch',
  'kitman repo token list platform/api',
  'kitman repo token remove platform/api --purpose fetch',
  'kitman memory list --status proposed --scope-type team',
  'kitman memory propose "Run the API tests with a disposable Postgres" --scope-type repository --scope-id platform/api',
  'kitman memory add "Grow through referrals before paid ads" --vision Growth',
  'kitman memory approve 01a1e9e8-7a2d-7b6c-91f3-4e8a1d0c6b77',
  'kitman memory move 01a1e9e8-7a2d-7b6c-91f3-4e8a1d0c6b77 --to platform',
  'kitman proposal list --status in_review',
  'kitman proposal show 01a1e9fa-0c4e-7d8f-a2b5-5f9b2e1d7c88',
  'kitman proposal approve 01a1e9fa-0c4e-7d8f-a2b5-5f9b2e1d7c88',
  'kitman proposal reject 01a1e9fa-0c4e-7d8f-a2b5-5f9b2e1d7c88 01a1ea0c-9d1f-7e2a-b3c6-6a0c3f2e8d99',
  'kitman decision list --team platform',
  'kitman decision show 01a1ea1e-2b3c-7f4d-85e7-7b1d4a3f9e00',
  'kitman decision move 01a1ea1e-2b3c-7f4d-85e7-7b1d4a3f9e00 --to workspace',
  'kitman context KIT-42 --mode planning',
  'kitman deploy --plan --team platform',
  'kitman deploy bindings',
  'kitman deploy bind --branch main --team platform',
  'kitman deploy unbind 01a1ea30-4d5e-7a6f-97a8-8c2e5b4a0f11',
  'kitman dev build "Try the new review Step" --team platform',
  'kitman kit build . --out dist/kit',
  'kitman validate packages/api --json',
  'kitman kit list --me',
  'kitman kit show @kitman-sh/software-engineering',
  'kitman kit add @kitman-sh/software-engineering --team platform',
  'kitman kit pin @kitman-sh/software-engineering 0.11.6',
  'kitman kit unpin @kitman-sh/software-engineering',
  'kitman kit remove my-kit --yes',
  'kitman login --api-url http://localhost:3002',
  'kitman logout --all',
  'kitman whoami',
  'kitman config show',
  'kitman workspace list',
  'kitman workspace create Acme',
  'kitman workspace use acme --local',
  'kitman workspace channel next',
  'kitman feedback send bug "Sync hangs after login" --run 01a24bdb-0dcb-7686-9a3a-1326da9e0995',
  'kitman feedback list',
  'kitman feedback agents off',
  'kitman embedder show',
  'kitman embedder set none',
  'kitman embedder status',
  'kitman embedder usage --since 2026-12-01',
  'kitman embedder failed',
  'kitman embedder retry task:01a24bdb-0dcb-7686-9a3a-1326da9e0995',
  'kitman mcp',
  'kitman mcp setup --name codex',
  'kitman sync --harness codex',
  'kitman schedule publish nightly-tidy',
  'kitman delivery reconcile 01a1ea42-5e6f-7b80-a8b9-9d3f6c5b1a22',
  'kitman reconcile 01a1ea42-5e6f-7b80-a8b9-9d3f6c5b1a22',
  'kitman lifecycle capabilities',
  'kitman trigger --event task.created --input \'{"taskId":"KIT-42"}\'',
  'kitman work-unit list --status running --limit 20',
  'kitman work-unit show 01a1ea54-6f70-7c91-b9ca-ae4f7d6c2b33',
  'kitman work-unit complete 01a1ea54-6f70-7c91-b9ca-ae4f7d6c2b33 --idempotency-key complete-1'
]

/** Commands that print nothing machine-readable, so their help offers no `--json`. */
const withoutJson = new Set(['init', 'pair', 'login', 'logout', 'mcp', 'sync'])

type Entry = { readonly heading: string; readonly lines: string[]; readonly paths: readonly string[] }

const commandWord = /^[a-z][a-z|-]*$/

/** The words after `kitman` in a usage line or an example, split as a shell would split them. */
const wordsAfterKitman = (line: string) => {
  const command = /(?:^|\| )kitman (.*)$/.exec(line.trim())?.[1] ?? ''

  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2] ?? match[3] ?? '')
}

/** `inbox read|unread <id>` names the paths `inbox read` and `inbox unread`. */
const pathsOf = (line: string) => {
  const words = wordsAfterKitman(line)
  const end = words.findIndex(word => !commandWord.test(word))

  return (end === -1 ? words : words.slice(0, end))
    .reduce<string[][]>((paths, word) => paths.flatMap(path => word.split('|').map(choice => [...path, choice])), [[]])
    .map(path => path.join(' '))
}

const parseEntries = (heading: string, text: readonly string[]) => {
  const entries: Entry[] = []

  for (const line of text) {
    if (line.startsWith('    ')) entries.at(-1)?.lines.push(line)
    else if (line.startsWith('  ')) entries.push({ heading, lines: [line], paths: pathsOf(line) })
    else if (line.trim() !== '' && !line.startsWith('Usage:') && !line.startsWith('Every ')) heading = line
  }

  return entries
}

/** Every usage line Kitman documents, with the heading it is listed under. */
export const helpEntries: readonly Entry[] = [
  ...parseEntries('', Usage.split('\n')),
  ...moreUsage.flatMap(([heading, lines]) => parseEntries(heading, lines))
]

const startsWithWords = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix} `)

/** The entries with a path that begins with the longest prefix of `words` any path begins with. */
const entriesFor = (words: readonly string[]) => {
  for (let length = words.length; length > 0; length -= 1) {
    const prefix = words.slice(0, length).join(' ')
    const found = helpEntries.filter(entry => entry.paths.some(path => startsWithWords(path, prefix)))

    if (found.length > 0) return found
  }

  return []
}

const wordCount = (path: string) => path.split(' ').length

/** The entries with a path `words` begin with, and of those paths the longest. */
const entriesNamedBy = (words: readonly string[]) => {
  const named = (entry: Entry) =>
    Math.max(0, ...entry.paths.filter(path => startsWithWords(words.join(' '), path)).map(wordCount))

  const longest = Math.max(0, ...helpEntries.map(named))

  return longest === 0 ? [] : helpEntries.filter(entry => named(entry) === longest)
}

const entryExamples = new Map<Entry, string[]>()

for (const example of examples)
  for (const entry of entriesNamedBy(wordsAfterKitman(example)))
    entryExamples.set(entry, [...(entryExamples.get(entry) ?? []), example])

/** The examples whose leading words name one of `entry`'s paths, and no longer path. */
export const examplesOf = (entry: Entry): readonly string[] => entryExamples.get(entry) ?? []

const optionPattern = /--[a-z][a-z-]*(?: (?:"?<[^>]+>"?(?:\|[a-z]+)*|[a-z0-9]+(?:\|[a-z0-9]+)+))?/g

/** The options `lines` show, each once, as the first line shows it. */
export const optionsOf = (command: string, lines: readonly string[]) => {
  const options = new Map<string, string>()

  for (const match of lines.join(' ').matchAll(optionPattern)) {
    const name = match[0].split(' ')[0] ?? match[0]

    if (!options.has(name)) options.set(name, match[0])
  }

  if (!withoutJson.has(command)) options.set('--json', options.get('--json') ?? '--json')
  options.set('--help', '-h, --help')

  return [...options.values()]
}

/** The arguments Kitman reads: those after `--` are the command's it runs. */
export const ownArguments = (args: readonly string[]) => {
  const separator = args.indexOf('--')

  return separator === -1 ? args : args.slice(0, separator)
}

const isHelpFlag = (arg: string) => arg === '--help' || arg === '-h'

/**
 * Help for the command `args` name, when they ask for it with `--help` or `-h`: its usage lines, options and examples.
 * Undefined when they do not ask, or name no command Kitman documents.
 */
export const commandHelp = (given: readonly string[]) => {
  const args = ownArguments(given)

  if (!args.some(isHelpFlag)) return undefined

  const words = args.filter(arg => !arg.startsWith('-'))
  const entries = entriesFor(words)
  const command = words[0]

  if (command === undefined || entries.length === 0) return undefined

  const lines = entries.flatMap(entry => entry.lines)
  const shown = [...new Set(entries.flatMap(examplesOf))]
  const usage: string[] = []

  for (const [index, entry] of entries.entries()) {
    if (entry.heading !== entries[index - 1]?.heading) usage.push(...(index === 0 ? [] : ['']), entry.heading)
    usage.push(...entry.lines)
  }

  return [
    ...usage,
    '',
    'Options:',
    ...optionsOf(command, lines).map(option => `  ${option}`),
    '',
    shown.length === 1 ? 'Example:' : 'Examples:',
    ...shown.map(example => `  ${example}`)
  ].join('\n')
}
