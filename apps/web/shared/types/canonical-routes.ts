/** A Task's page, by its id or any key it has had. */
export const taskPath = (ref: string) => `/work/tasks/${encodeURIComponent(ref)}`
