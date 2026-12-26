# Build with the family a subscription gives most of, and keep the planning model for planning

- Status: Accepted
- Date: 2026-12-23
- Amended by: [ADR-0135](0135-review-code-with-sonnet-and-plans-with-opus.md) (Claude Sonnet reviews code, Claude Opus reviews plans, and no review goes to a Google model)
- Amends: [ADR-0114](0114-route-agent-steps-dynamically-across-enabled-harnesses-and-models.md) (the shipped order of models per role, the roles it orders them for, and how cross-vendor review reorders them)

## Context

ADR-0114 ranks models by adding scores for tier, domain and role. With the shipped catalogue, Claude Opus plans everything and Gemini Neon builds backend, devops and performance work. That is the wrong way round for what each is good at and for what a subscription gives: Neon is the stronger planner, and its subscription runs out quickly when it builds, while Claude Code gives far more usage.

The scores also hide three problems. The PM and a designer resolve to the planner role, so moving planning to another model would move them too. Cross-vendor review puts every model of another vendor first, so a fast model reviews ahead of a flagship of the author's vendor. A plan can be reviewed by the model that wrote it.

## Decision

1. **Neon plans and reviews code; Opus designs, builds and releases.** These are the shipped defaults in every domain and for every Workspace. A Workspace override still wins.
2. **`pm`, `designer` and `plan-reviewer` are routing roles of their own.** The PM stays on Opus. A Workspace override for `planner` still covers `pm`, and one for `reviewer` still covers `plan-reviewer`, unless the role has its own, so an override someone set keeps its reach.
3. **A model has a family**, such as Opus or Neon, whatever subscription or version serves it. After the first choice comes the same family on another subscription, since that is a separate usage pool.
4. **Building uses the planning models last.** Implementer and releaser choices go in this order: the first choice, its family on other subscriptions, other flagships, standard models, fast models, and last the families reserved for planning and review.
5. **Only a flagship designs.** With none free the Step waits. A Workspace whose policy leaves no flagship gets an error naming that, because waiting would never end.
6. **Another reviewer is preferred only within a tier.** Cross-vendor review never puts a cheaper model ahead of a flagship, the author's own vendor included.
7. **A plan is not reviewed by the family that planned it** while another flagship can run, whatever the cross-vendor setting says. GPT-6.3 Astra comes first, then Opus.

## Consequences

- When Neon is out of quota, planning falls to Opus and plan review stays on Astra.
- A new model needs its family and tier in the catalogue to be placed. It needs no score.
- A Kit that declares `role: 'planner'` for its PM moves that PM to Neon until it declares `role: 'pm'`.
- Design waits when every flagship is held, where any other Step would fall to a cheaper model.

## Rejected alternatives

- **Workspace overrides for the same result.** Every other Workspace would keep the wrong defaults.
- **Raising and lowering scores until the order comes out right.** Each new model would shift the order again, and "last for building" cannot be said as a score.
- **A cheaper model designing when no flagship is free.** A person approves the design, so a weak one costs more of their time than a wait does.
