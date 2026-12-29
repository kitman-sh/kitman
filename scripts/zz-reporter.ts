import type { Reporter, TestModule } from 'vitest/node'
export default class implements Reporter {
  onTestModuleEnd(module: TestModule) {
    const d = module.diagnostic()
    console.log(`DIAG|${module.project.name}|${module.relativeModuleId}|${[d.environmentSetupDuration, d.prepareDuration, d.collectDuration, d.setupDuration, d.duration].map(x => Math.round(x)).join('|')}|${Date.now()}`)
  }
}
