# Hide Only Kitman-Managed Skills By Default

Kitman harness sync will hide or disable only skills that Kitman previously materialized or explicitly manages for that harness. Unknown user-owned skills in global harness folders remain untouched unless the user selects a future strict managed context mode, because default sync must not surprise users by suppressing or deleting skills installed outside Kitman. Sync prefers harness-native visibility controls, and removes only Kitman-created exposure links or files when that is the cleaner harness-specific mechanism.
