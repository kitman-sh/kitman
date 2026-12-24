# Choose among declared choices by typed rules, and record why

- Status: Accepted
- Date: 2026-12-13
- Amends: [ADR-0047](0047-select-models-per-step-with-declared-fallbacks.md) (the declared list is the Kit's Agent patched by its Owner's rules, ordered by typed Facts, and every choice gets a receipt)

## Context

An Agent's Harness, model and effort change only when a Kit the Workspace or Team deploys declares an Agent that `extends` it, so switching the reviewer's model is a Kit change. Its choices are a fixed ordered list (its own fields, then `fallbacks`), stored when its Step starts; the Runner takes the first choice it can serve. Nothing about the work, such as the paths it touches, its Task Type or its size, can change that order. Each attempt records the Harness, model and tokens it ran on, but not why, and a Review finding is not linked to the attempt that raised it, so nobody can tell whether one model is better or cheaper than another.

The December 2026 Run data showed the cost: Review seats on GPT-6.2 Sol ran out of quota, their Antigravity choices on `gemini-4-neon` failed several times each before Opus served, and the bad model id was only found when a Runner claimed the Step.

## Decision

1. **Selection is data the control plane evaluates.** Kits keep shipping their Agents as defaults. A Workspace or a Team changes them with [Model Profiles](../../CONTEXT.md#model-profile) and [Agent Rules](../../CONTEXT.md#agent-rule) kept in Kitman, with revisions, edited from the web, CLI, API and MCP. Nothing a Kit runs decides a model at run time, and `defineKit` overrides keep working.
2. **Rules are `{ match, set }` with closed, schema-validated operators.** A match selects by Agent id, role or Loop and by typed [Facts](../../CONTEXT.md#fact); there is no regex and no word matching. A set patches `candidates` (Profiles or full choices; an Agent's `fallbacks` are candidates written in its Kit), `effort`, `skills` (adding or removing only names the Owner's Kits provide) and `instructions` (appending or replacing a `## ` section). `network`, `sandbox` and `tools` stay with Kits.
3. **Every matching rule applies, in a declared order, and a later field wins:** the Kit's Agent (a Team's Kit extending its Workspace's), the Workspace's unconditional then conditional rules, the Team's unconditional then conditional rules, then an active Experiment's arm. Nothing wins by being more specific. A Kit upgrade never removes a rule; a rule naming an Agent or skill the Kits no longer provide is flagged.
4. **Preference early, availability late.** Facts order the choices when a Step starts. Quota, logins and what a Runner offers only skip choices when it is claimed, as [ADR-0047](0047-select-models-per-step-with-declared-fallbacks.md) and Harness Holds already do. Quota needs no rules.
5. **Unknown is a value.** A predicate on an unknown Fact is false unless it asks for `unknown`.
6. **Classifiers turn Facts into a closed tag set** through ordered stages, `human` then `static` then `model`, the first that is not `unknown` deciding. A model stage is a toolless, read-only, network-less `classifier` Agent whose Output schema is generated from the tag set, runs only on Runners the Task's Team may use with secrets redacted, is never itself routed by model tags, and is cached by its Owner, Classifier revision and the hash of its shaped input. A routed Step waits for it only while it is running or claimable now; otherwise its tags are `unknown`.
7. **Every choice has a receipt.** The [Choice Record](../../CONTEXT.md#choice-record) on each StepAttempt holds the concrete choice, the rules and Profile revisions that applied, the Facts seen, Classifier provenance, the Experiment arm and the choices skipped with their reasons.
8. **Nothing promotes itself.** [Experiments](../../CONTEXT.md#experiment) measure arms with [Signals](../../CONTEXT.md#signal). Their verdict opens a [Proposal](../../CONTEXT.md#proposal) to revise an Agent Rule or Model Profile, which a person approves. A new Classifier model stage starts in `shadow`.
9. **Kitman ships no thresholds.** A number appears only in a rule, an Experiment or a Budget a person writes; stopping and waiting are `auto`. Each Experiment has its own error rate, which the person who starts it chooses and which is 5% when they choose none. Its verdicts hold at that rate across all its measures, arms and looks, and its A/A noise floor and its stop use it. Where the rate is chosen, Kitman says what it costs: a lower rate needs more data before any verdict, a higher one makes a Proposal more likely to be noise. The method: paired designs first, an A/A run of the current model before any quality A/B to learn the noise floor, and McNemar contrasts of paired Review finding fates in anytime-valid confidence sequences, so that looking early is safe. Cost, quota and latency verdicts come fast; quality verdicts are slow at small volume and act as a guardrail there.
10. **Prices come from a catalogue Kitman ships, which an Owner overrides.** Kitman ships list prices per model and updates them with releases; a Workspace or Team overrides any price, as it must for a subscription. A model with no price has price `unknown`.
11. **Experiments do not overlap within one Owner.** An Experiment whose match overlaps another active one of the same Owner is refused; between a Team and its Workspace, the Team's applies.
12. **Related work may inform choices, never decide them.** A `bandit` Experiment's context is typed Facts and Classifier tags. Related work found by meaning comes only from `similar()`, which the Mission "Find related work by meaning" builds with embeddings computed on Runners; this decision adds no embedding infrastructure. A bandit may add the rewards of related Tasks to its posterior, and a Classifier model stage may be shown human-tagged related Tasks as few-shot examples. No rule, stage, tag or assignment branches on a similarity score.

## Consequences

- Switching the reviewer to another model is one CLI or web edit, and the next attempt's Choice Record says which rule did it.
- "Opus for frontend and design, Neon for backend, systems and devops" is one Workspace Classifier and two rules, for every Agent in every Loop, and the first implementation attempt is routed from the plan's planned paths.
- A model id that no Runner offers is reported when the Profile is edited, not when a Step is claimed.
- Agent Rules and Model Profiles become Proposal targets, while Loops and Agents themselves still change only with their Kits.
- Every attempt carries more stored data, and a model stage spends a cheap model's tokens on each new input it classifies.

## Rejected alternatives

- **Selector code in Kits, or regex and keyword matching.** Selection would run Kit code at run time, could not be explained, and could not be changed without a Kit release.
- **A separate Router primitive.** A model that picks Profiles directly is an Experiment's `bandit` design over declared Profiles, measured like any other arm.
- **Most-specific rule wins.** Specificity orders are hidden; a declared order with "later field wins" is readable from the rules alone.
- **Rules that ship in Kits, or GitOps export and import.** Rules are an Owner's decisions; a Kit may later suggest rules a Workspace adopts, never ones active silently.
- **Promoting the winning arm automatically.** A verdict is evidence for a person, not a change.
- **Embeddings built for model choice, or a nearest neighbour that decides a tag or an arm.** Embeddings are a platform layer of their own, shared with search and duplicates; and a neighbour that decided would hide a similarity threshold no person wrote.
- **One error rate for every Experiment.** A fixed rate would be a number Kitman chose for everyone; the person who starts an Experiment knows how much data they have and what a wrong Proposal costs them.
- **Default thresholds** for budgets, canary steps or verdicts. Any number Kitman picked would be wrong for most Workspaces and invisible to them.
