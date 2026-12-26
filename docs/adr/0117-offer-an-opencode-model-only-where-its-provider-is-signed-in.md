# Offer an OpenCode model only where its provider is signed in

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR-0067](0067-run-agents-on-the-harness-the-runner-has.md) (a Runner looks for OpenCode too, and reports the providers it is signed in to), [ADR-0114](0114-route-agent-steps-dynamically-across-enabled-harnesses-and-models.md) (a choice needs its provider's login as well as its Harness, and a model whose provider trains on what it is sent stays out until a Workspace admin accepts that provider)

## Context

Kitman routes a Step to a Harness and a model, and asks of a Runner only whether it offers the Harness. That is enough for a Harness with one login. OpenCode signs in to many providers, each a subscription of its own, so a Runner with OpenCode installed may serve one OpenCode model and not another. Offering all of them would launch Steps that stop at once for want of a login.

OpenCode can also sign in with a Google AI Ultra plan, whose monthly allowance is separate from Antigravity's. Its requests follow Google's Unpaid Services Terms: Google logs prompts, code, tool calls and responses to improve its models, including through human review. A Runner serves other people's Runs, so one person's sign-in would settle those terms for a whole Workspace's code.

## Decision

- **A Runner looks for OpenCode, last of the Harnesses.** It offers OpenCode where it is installed and signed in to at least one provider.
- **A Runner reports the providers each such Harness is signed in to,** by OpenCode's own provider ids and never with anything of the credential. Every stored credential counts, not only the one OpenCode marks active, because OpenCode uses a provider's only credential whether or not it is marked.
- **An OpenCode choice names its provider,** as `<provider>/<model>`, and only a Runner that reports that provider is offered it, whichever layer the choice came from. A Runner that reports no providers, such as one on an older version, is offered none.
- **A provider that trains on what it is sent needs a Workspace admin's acceptance.** The Google AI Ultra plan is the first. Until an admin accepts it in the Workspace's Model Routing Policy, no layer routes to it: not the router, an override, a Kit's pin nor a Step's own choice. Accepting it covers all its models, which can still be disabled one by one.
- **A Step's OpenCode may use only its choice's provider,** so neither a default model nor a helper task reaches a provider the Step was not routed to.
- **Holds stay per Runner, Harness and model.** A spent plan allowance is found out once for each of its models.

## Consequences

- A Runner signed in to a new provider serves its models once it has restarted and reported it.
- A Workspace that wants the Google AI Ultra plan's allowance turns it on once.
- A provider an operator defined only in their personal OpenCode config is not reported, so nothing is routed to it.
- In `docker` no operator login reaches a Step, so a Runner whose agents run there reports no OpenCode providers.

## Rejected alternatives

- **Offer every OpenCode model wherever OpenCode is installed, and hold what fails.** Each Runner would lose an attempt to each model it can never serve, every time a hold ends.
- **Route to the Google AI Ultra plan by default.** It needs no setup, but code Google has logged cannot be taken back.
- **Accept the terms per Runner.** The Runner's owner does not own the code of the Runs it serves.
- **Hold all of a plan's models when one is refused.** It saves one failed attempt, by guessing which models share an allowance.
