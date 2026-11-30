import type { Continuing } from '@kitman/core/run-context'

/** Tells an agent what is already on the branch it starts from, and where to find what was left unsettled. */
export const continuingBrief = (continuing: Continuing) =>
  [
    `This continues the work on ${continuing.branch}, whose ChangeRequest is ${continuing.url}. Build on what is there; do not start over.`,
    ...(continuing.lastRunId === undefined
      ? []
      : [
          `The last Run on it, ${continuing.lastRunId}, ended ${continuing.lastRunStatus ?? 'unfinished'}${continuing.lastRunSummary === undefined ? '' : `: ${continuing.lastRunSummary}`}.`
        ]),
    ...(continuing.revision === undefined
      ? []
      : [
          `It last pushed ${continuing.revision}. If the branch head is newer, someone pushed since: read \`git log ${continuing.revision}..HEAD\` first and keep their work.`
        ]),
    "The ChangeRequest's description lists what was left unsettled; settle those first."
  ].join('\n')
