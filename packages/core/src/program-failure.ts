/** How a program's failure reads as its Run's failure summary: its error's class, then its message. */
export const programFailureSummary = (errorClass: string, message: string) => `${errorClass}: ${message}`

/** How a failed Step reads, in a Run's failure summary too, where it tells which Step ended the Run. */
export const stepFailureMessage = (step: string, reason: string) => `Step "${step}" failed: ${reason}`

/** The error class a `programFailureSummary` starts with; it may be any word, so look it up before showing it. */
export const programErrorClass = (failureSummary: string) => /^(\w+): /u.exec(failureSummary)?.[1]
