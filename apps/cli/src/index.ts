#!/usr/bin/env bun

/** The Repository Profile evaluator the binary carries for the Runner, the CLI and CI (ADR-0112), loaded on first use. */
export const loadRepositoryEvaluator = () => import('@kitman-sh/sdk/repository/evaluate')

const args = process.argv.slice(2)

// `kitman srt` is the pinned srt a compiled Runner sandboxes Steps with; srt's CLI reads its own arguments.
if (args[0] === 'srt') {
  process.argv.splice(2, 1)
  const { runSrtCli } = await import('@kitman/agent-runtime/srt-sandbox')
  await runSrtCli()
}
// `kitman srt-step` is srt around a Step's agent, swapping its Secret references for values outside the sandbox.
else if (args[0] === 'srt-step') {
  const { runSrtStep } = await import('@kitman/agent-runtime/srt-step')
  await runSrtStep(args.slice(1))
}
// `kitman opencode-read` is the process a compiled Runner reads a sandboxed attempt's database in, about twice a
// second, so it loads none of the CLI.
else if (args[0] === 'opencode-read') {
  const { runOpencodeReader } = await import('@kitman/agent-runtime/opencode-store')
  runOpencodeReader()
}
// `kitman opencode-backup <src> <dst>` writes a consistent single-file snapshot of OpenCode's SQLite DB without WAL
// or auth rows.
else if (args[0] === 'opencode-backup') {
  const { runOpencodeBackup } = await import('@kitman/agent-runtime/opencode-store')
  runOpencodeBackup(args[1], args[2])
} else {
  const { runCli } = await import('./run-cli')
  runCli(args)
}
