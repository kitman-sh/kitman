import { engineSuite } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { obstacle, realEngine, realEngineName } from './environments.test-support'

engineSuite(realEngineName, realEngine, { skip: obstacle !== undefined })
