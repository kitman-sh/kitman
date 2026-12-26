# Review code with Sonnet and plans with Opus

- Status: Accepted
- Date: 2026-12-25
- Task: KIT-1493
- Amends: [ADR-0122](0122-build-with-the-family-a-subscription-gives-most-of-and-keep-the-planning-model-for-planning.md) (the shipped order of models for `reviewer` and `plan-reviewer`)

## Context

ADR-0122 has Gemini Neon review code, because it kept Neon from building and so from running out. Every Build and every landing reviews code, some of them several times, and that alone spends a Google subscription. Once it is spent, planning loses Neon too. Reviewing a change is lighter work than writing a plan or judging one: a mistake in a plan is built many times over.

## Decision

1. **Claude Sonnet reviews code.** After it come GPT-6.3 Astra, Claude Opus, any other flagship, then the cheaper models. For `reviewer` Sonnet ranks as a flagship, so a posture still puts a cheaper tier ahead of it where it did.
2. **Claude Opus reviews plans**, then GPT-6.3 Astra. A plan still goes to another family than the one that wrote it while another flagship can run.
3. **Kitman routes no review to a Google model**, custom ones included. A Workspace whose policy leaves only Google models gets an error that says so, not the Runner's default Harness. An override or a Kit's pin that names one is still followed.
4. **Cross-vendor review orders the models behind Sonnet** and does not move Sonnet itself.

## Consequences

- With the shipped order, Sonnet reviews what Opus built, so both come from one vendor. A Workspace that wants another vendor's review first sets an override for `reviewer`.
- Neon's subscription goes to planning, investigation and research.
- A Workspace with only a Google subscription has its reviews done by the Claude Opus that Antigravity serves.

## Rejected alternatives

- **Google models last for reviews, not left out.** Whenever Claude and Codex are held, reviews would spend the subscription planning needs.
- **Sonnet for plan reviews too.** There are few of them, and a weak one costs a whole plan's Builds.
- **Pinning the models in the Kit.** A pin goes ahead of the router, so the Workspace's posture and disabled models would no longer count.
