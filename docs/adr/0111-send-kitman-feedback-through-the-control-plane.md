# Send Kitman Feedback through the control plane

- Status: Proposed
- Date: 2026-12-06

A PM driving a customer's Mission meets bugs that are Kitman's, not the customer's, and people want to tell Kitman about bugs and ideas too. One feature serves both: Kitman Feedback, of kind `bug` or `idea`, sent with `feedback.send`. A person sends either kind; an agent sends only bugs. Nobody writes into Kitman's own Workspace, and nothing leaves a customer's Workspace but redacted Run evidence and what a person there chooses to write.

The control plane keeps each Feedback as Kitman's and triages it in Kitman's Workspace, and its sender sees its status and how it was resolved. An agent's bug carries the Run evidence that shows Kitman failed, redacted to Kitman's version, error class, Step and Harness kinds and Run ids, and intake refuses any other field from an agent. A person's bug carries their own description, and that evidence only when it concerns a Run; one with no Run, such as a page that broke or a Run that never started, is triaged as reported. An unverified cause is marked suspected.

An agent has no free-text channel out of its Workspace. An idea an agent has is a draft in its own Workspace, and leaves only when a person there sends it as their own Feedback.

Before a person's Feedback leaves their Workspace, they see exactly what will be sent, typed or forwarded from an agent's draft. Nothing from the Workspace is attached on its own, a link is sent as text and never resolved, and intake refuses a credential-shaped string. What a person writes is theirs to send. Bugs with one fingerprint fold into one Bug Task, counting the Workspaces hit, and the fix's Release wakes the Mission each one blocked. The PM files the failure as a blocker on its own Mission whether or not its Workspace lets it send the bug, so the lead sees why work stopped.

An agent sends bugs from a cloud Workspace unless the Workspace turns that off, because Kitman already processes its data. From a self-hosted one, an agent sends none until the Workspace turns them on, and then sends them to a public intake. A person sends Feedback whenever they choose.

## Considered options

- **A Defect Report only agents send.** Rejected: people need the same channel, and a second one would split triage.
- **The PM files a Task in Kitman's Workspace directly.** Rejected: it gives a customer's agent access to another tenant, and cannot work for a self-hosted control plane.
- **Public GitHub issues.** Rejected: they would publish customers' failure details.
- **Scanning a person's text against the Workspace's Secrets, Tasks, Transcripts and repositories.** Rejected: whether a send is refused would tell the sender that content exists, including content they may not read, and a person's own words are theirs to send.
- **Opt-in everywhere for agents.** Rejected for the cloud: almost nobody opts in, and the folded count is how Kitman learns which bugs hurt the most users.
