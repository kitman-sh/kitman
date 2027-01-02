/** The SDK's error tags; a forge name such as `GitLab:` stays. */
const failureTag =
  /^(?:[A-Z][A-Za-z]*(?:Failed|Error)|MergeRefused|OutputInvalid|QuestionRefused|WaitTimedOut|CapabilityDenied|ChangeRequestClosed|InputInvalid|Unapproved|PipelineCanceled|PipelineNotRun|DuplicateStep|ManifestInvalid|ReplayDiverged|StepNamedTwice|BlockingCycle):(?:\s+|$)/

const failedStepPrefix = /^Step "[^"]*" failed:\s+/

const quotedUuid = /(?<!\s)\s*"?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"?/gi

/** A failure message without its error tag or ids a person cannot read. */
export const untaggedFailure = (raw: string) => raw.trim().replace(failureTag, '').replaceAll(quotedUuid, '').trim()

/** A failure message without its error tag, the Step the banner's title names, or ids a person cannot read. */
export const failureWords = (raw: string) => {
  const words = untaggedFailure(raw).replace(failedStepPrefix, '').trim()

  return words === '' ? undefined : words
}
