# Code Mode Workflow Example

This synthetic example shows the expected Kitman MCP shape after the Code Mode refactor. IDs and content are placeholders.

## Discover Operations

Use operation search when you do not know the exact public SDK/API operation.

The descriptor catalog is available as `operations` and the shorthand alias `ops`.
Use `kitman.searchOperations({ query })` for tokenized descriptor search.

```kitman-code-search
async ({ operations }) => {
  return operations
    .filter((operation) => /task|context|session/i.test(`${operation.name} ${operation.summary}`))
    .map(({ name, summary, path, inputTypeScript }) => ({ name, summary, path, inputTypeScript }));
}
```

## Start Work

Use explicit Team context, find the Task, read its build order, and request a fresh ContextPack.

```kitman-code-execute
async ({ kitman }) => {
  const teamId = 'team_123';
  const taskList = await kitman.tasks.list({ teamId, options: { limit: 100 } });
  const task = taskList.items.find((item) => item.title.toLowerCase().includes('code mode mcp refactor'));

  if (!task) return { teamId, task: null, nextStep: 'ask_human_for_task' };

  const dependencies = await kitman.taskDependencies.list({ taskId: task.id });

  const contextPack = await kitman.contextPacks.generate({
    taskId: task.id,
    input: { mode: 'implementation' }
  });

  return {
    teamId,
    task,
    dependencies,
    contextPackId: contextPack.contextPackId,
    launchBrief: contextPack.contentMarkdown
  };
}
```

## Record Work

Record a finding, a decision, and a test result against the same Session.

```kitman-code-execute
async ({ kitman }) => {
  const finding = await kitman.sessions.recordUpdate({
    sessionId: 'session_123',
    input: {
      kind: 'finding',
      content: 'The old MCP docs described a smaller named-tool surface; ADR 0013 now makes Code Mode parity canonical.',
      metadata: { confidence: 'high' }
    }
  });

  const decision = await kitman.sessions.recordUpdate({
    sessionId: 'session_123',
    input: {
      kind: 'decision',
      content: 'Use Code Mode MCP as the default agent interface.',
      metadata: { rationale: 'It preserves public API/CLI parity while keeping model context compact.' }
    }
  });

  const testResult = await kitman.sessions.recordUpdate({
    sessionId: 'session_123',
    input: {
      kind: 'test_result',
      content: 'Ran documentation validation checks; no whitespace errors found.',
      metadata: { command: 'git diff --check', result: 'passed' }
    }
  });

  return { sessionId: 'session_123', finding, decision, testResult };
}
```

## Propose Memory And Link Artifacts

Propose durable Memory for human approval and link delivery artifacts without embedding raw logs, source, diffs, or secrets.

```kitman-code-execute
async ({ kitman }) => {
  const memory = await kitman.memories.propose({
    workspaceId: 'workspace_123',
    input: {
      scopeType: 'team',
      scopeId: 'team_123',
      content: 'Kitman MCP should preserve public API/CLI parity through Code Mode; missing Code Mode coverage for a public operation is a parity bug.',
      confidence: 'high',
      source: { taskId: 'task_123', sessionId: 'session_123' }
    }
  });

  const artifact = await kitman.taskLinks.create({
    taskId: 'task_123',
    input: {
      kind: 'merge_request',
      url: 'https://gitlab.example.com/org/repo/-/merge_requests/123',
      title: 'Refactor MCP to Code Mode',
      provider: 'gitlab',
      externalId: '123',
      metadata: { repositoryPath: 'org/repo' }
    }
  });

  const linkedArtifacts = await kitman.taskLinks.list({ taskId: 'task_123' });

  return { memory, artifact, linkedArtifacts };
}
```

## Handoff

End the Session with a compact handoff.

```kitman-code-execute
async ({ kitman }) => {
  const handoff = await kitman.sessions.recordUpdate({
    sessionId: 'session_123',
    input: {
      kind: 'handoff',
      content: '# Handoff\n\nSummary: Code Mode MCP implementation is ready for review.\n\nNext steps: run full verification and review operation descriptors.',
      metadata: { target: 'human' }
    }
  });

  await kitman.sessions.end({
    sessionId: 'session_123',
    input: {
      summary: 'Code Mode MCP implementation is ready for review.'
    }
  });

  return { handoff };
}
```
