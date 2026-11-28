# Keep everything but credentials

- Status: Accepted
- Date: 2026-11-06

## Context

Kitman refused or hid text that looked like a URL, an email address, a path, code, a log, a diff, or a transcript. It applied these rules to data it stored and to what the CLI printed. A Task description with a link printed as `[REDACTED:url]`, and a steer with a link or the words "source code" was refused. The people who read this data can already read the work it describes, so the rules protected nothing and made Runs harder to read and steer.

## Decision

- Kitman refuses or removes only secrets and credentials, including a URL that carries one in its userinfo or query string. It checks every value, whatever its key or other content.
- The CLI prints what the caller may read, with secrets and credentials removed, as Code Mode results do.
- Steers and other prose may span lines, cite links, and quote code.
- What leaves Kitman passes `leavesKitman` and keeps the full rules: telemetry and the files that `kitman sync` writes.
- Limits on size, depth, and value types stay, because they bound storage rather than judge content.

## Consequences

- Stored Run data, live events, audit metadata, and agent Output can hold personal data and pasted logs. Anyone who can read the Run can read them.
- A link with any query string is still refused in stored data, even when the query holds no credential.
- Loop definitions and delivery payloads keep their stricter rules on keys and references. Those are identifiers and structure, not prose.
