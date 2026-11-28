# Use Typed Materialization Plans For AgentEnvironment Sync

Kitman will plan AgentEnvironment materialization as typed operations before applying local filesystem or installer changes. This keeps preview/apply behavior consistent with existing harness config sync, lets local CLI and future AgentRunner execution share the same planning model, and avoids burying source installation side effects inside harness config rendering.
