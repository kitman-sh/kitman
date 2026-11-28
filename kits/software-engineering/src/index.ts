import build from './build'
import errand from './errand'
import fileTasks from './file-tasks'
import hillclimb from './hillclimb'
import firewatch from './firewatch'
import plan from './plan'
import projectUpdate from './project-update'
import release from './release'
import research from './research'
import hindsight from './hindsight'
import landEpic from './land-epic'
import review from './review'
import shepherd from './shepherd'
import sweep from './sweep'
import tidy from './tidy'

/** The Kit's Loops, by id; a fork spreads the one it replaces. */
export const loops = {
  build,
  errand,
  'file-tasks': fileTasks,
  hillclimb,
  firewatch,
  plan,
  'project-update': projectUpdate,
  release,
  research,
  hindsight,
  'land-epic': landEpic,
  review,
  shepherd,
  sweep,
  tidy
} as const

export {
  build,
  errand,
  fileTasks,
  hillclimb,
  firewatch,
  plan,
  projectUpdate,
  release,
  research,
  hindsight,
  landEpic,
  review,
  shepherd,
  sweep,
  tidy
}
