# Let a person's own agent carry out what they decided

- Status: Accepted
- Date: 2026-12-27
- Task: KIT-1595
- Amends: the rule of KIT-686 that only a person signed in as themselves decides a Mission Proposal, turns a PM on or off, asks it to shape, or changes a Vision's measures

## Context

A person who works through their own agent, such as Claude Code with the Kitman MCP, reads a Mission Proposal there and says "accept it for me". Kitman refused, because only a person decides. But a person had decided; the agent only carried it out.

Kitman already tells agents apart by their credential. A delegated Agent Auth session is one a person signed in for their own tools ([ADR-0012](0012-use-human-scoped-delegated-tool-credentials-for-dynamic-workspace-resolution.md)). A Step's agent holds its step credential ([ADR-0088](0088-keep-a-steps-agent-to-its-own-credential.md)), a talk-to-pm conversation a converse credential, a Loop's and a PM's own calls no Agent Auth session at all, and an autonomous AgentIdentity its own.

## Decision

- **The person's own agent may carry out these decisions:** accepting and rejecting a Mission Proposal; turning a PM on and off, and asking a Vision's PM to shape; adding, changing and removing a Vision's measures; giving, changing and ending a Mission's delivery grant (since KIT-1638); declining Kitman's offer to add a Surface to a repository, and having it offered again (since KIT-1148). It is a delegated Agent Auth session calling without a step credential.
- **It sends what the person said**, in their own words, as `personsWords`. Without them the call is refused with `persons_words_missing`, which says what to send and to ask the person first. Words that hold a secret are refused, as Kitman keeps them.
- **The person decides, not the agent.** Kitman checks what that person may do, so an agent of someone who could not decide it is refused as they are. The person leads the Mission they accept and owns the PM Run they turn on.
- **Kitman takes the agent's word.** It cannot check that the person said it. So each such decision is an audit event with the person, the agent, its session and the words, shown as "<person>, through <agent>". A PM Run's page names the agent too.
- **The person sees these where their other decisions are**, in the audit log under Settings. That was for admins only; anyone in the Workspace may now list what they did and what their agents did for them (`mine`).
- **An event about a private Vision or Mission shows only to those who can see it**, admins included, as its words and title may tell what it is about. Once the Vision or Mission is deleted, Kitman no longer knows who could see it, so its events show only to the person who decided.
- **Every other agent is refused, with or without the words.** One exception was there before and stays: a talk-to-pm conversation may ask its own Vision's PM to shape, which its Step grants. The person is in that conversation, and shaping only proposes.
- **The session is what the agent's client says it is.** The local MCP server names one id for as long as it runs, which is one harness session. A client that names none has none recorded.

## Consequences

- An agent can put words in a person's mouth. What it can do with them is bounded by the list above, recorded, and shown to that person.
- On a Runner whose owner lets agents run on the `host`, a Step's agent could read the owner's delegated credential and call without its step credential. Kitman cannot tell that call from the owner's own agent, as ADR-0088 says of every call.
- The `kitman` CLI signs in as the person, so what an agent runs through it is still recorded as the person's own.
- An operation that becomes the person's own agent's to carry out takes `personsWords` and goes through `personDeciding`.

## Not doing

- Approving a ChangeRequest, answering a `humanOnly` Question, a Team's delivery mode, repository tokens, connecting GitHub or GitLab by signing in, Runner pairing and deleting a Workspace. Only a person does these themselves, and `personsWords` opens none of them.
- Closing what a person's own agent could already do with that person's rights: setting a release trigger or a Secret, and adding a registry or monitoring connection or a forge with a token. `personsWords` changes nothing there. The Workspace's owner chose to leave these as they are; making them a person's alone would be its own decision.
- Checking the words against the conversation: Kitman does not see it.
- A setting that turns this off: revoking the agent's credential does.
