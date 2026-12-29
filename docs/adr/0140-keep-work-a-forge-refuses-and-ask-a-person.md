# Keep work a forge refuses, and ask a person

- Status: Accepted
- Date: 2026-12-29
- Task: KIT-1481

## Context

GitHub refuses a push that creates or changes a file under `.github/workflows/` from an App without the `workflows` permission, or from a token without the `workflow` scope. It refuses hidden refs as it does branches. So an agent Step that changed a workflow lost every checkpoint, and then failed at its last push with its commit only in the Runner's workspace, which is deleted soon after.

## Decision

- **A refusal is a Question, not a failure.** The first refused checkpoint asks a person, naming the file and the missing permission, while the agent works on. A refused push of finished work asks again and parks the Step. Only a person answers either, and Kitman asks them for a Step launched with `questions: 'refuse'` too, as that is about the agent's own Questions.
- **The work is kept on the Step's checkpoint ref, as a git bundle.** A commit with no parent holds the bundle as a file, so GitHub sees no workflow change in it. The ref stays until the Run settles, on any Runner, and a person can fetch the commit from it with git alone.
- **Finished work is pushed, not redone.** The Output the agent submitted is kept with the attempt. After the answer a Runner takes the commit from the ref, pushes it or finds it already on the branch, and completes the Step without an agent.
- **The permission is used only where a person granted it.** Kitman asks GitHub for a token with `workflows` only for pushes of a Run in which a person answered **Permission granted**, and only to the Step's own repository. If GitHub does not give one, it pushes with the token it had, and asks again if that is refused.
- **An older Runner is not offered such a Step.** It would start the agent again. Runners that can push it report `finishedWork`.

## Consequences

- Waiting for the answer uses none of the Step's time budget, as a person may take days.
- When the work can be neither kept nor asked about, such as when the forge is down, the Step fails and says where the commit is.
- A Runner lost between the accepted Output and the kept commit resumes the agent from its last checkpoint, as before.

## Not doing

- Deciding whether Kitman's GitHub App asks for the `workflows` permission.
- Keeping the work of a `command` Step, which fails and names the file and the permission. The command can be run again.
