## How it runs

::build-flow

Two reviewers read the change, and every fix is read again. When nothing blocks, it opens the pull request. If the rounds run out first, it asks you, or the pull request says what still stands.

::

<!-- start -->

<!-- inputs -->

<!-- outputs -->

## Why it stopped

| Reason            | What happened                                          |
| ----------------- | ------------------------------------------------------ |
| Settled           | Nothing blocks. This is the good one.                  |
| Dispute stands    | The agent said no to a finding. The reviewers held on. |
| Findings returned | A fix changed nothing. The same findings came back.    |
| Round cap         | The last round still found something that blocks.      |
| Nothing to do     | The branch already had the change. No pull request.    |

<!-- offers -->

<!-- more -->
