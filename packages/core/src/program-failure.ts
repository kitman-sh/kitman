/** How a program's failure reads as its Run's failure summary: its error's class, then its message. */
export const programFailureSummary = (errorClass: string, message: string) => `${errorClass}: ${message}`

/** The error class a `programFailureSummary` starts with; it may be any word, so look it up before showing it. */
export const programErrorClass = (failureSummary: string) => /^(\w+): /u.exec(failureSummary)?.[1]
