import * as Effect from 'effect/Effect'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { generated, repositoryRoot, shippedSteps } from '../src/shipped-steps'
import { forkSteps, stepsPage } from '../src/steps-page'

const { steps, byLoop } = await Effect.runPromise(shippedSteps)

writeFileSync(path.join(repositoryRoot, generated.page), stepsPage(steps))

writeFileSync(path.join(repositoryRoot, generated.fork), forkSteps(byLoop))
