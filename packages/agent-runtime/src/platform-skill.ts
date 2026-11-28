import type { KitSetupEntry } from './kit-setup-materializer'
import { kitmanSkillFiles } from './kitman-skill-files.generated'

/**
 * Kitman's own skill, which teaches an agent to use Kitman. It belongs to the platform, not to a Kit, so every Step and
 * every `kitman sync` gets it with no Kit installed; a Kit that names a `kitman` skill itself replaces it.
 */
export const kitmanSkillEntry: KitSetupEntry = {
  name: 'kitman',
  version: '0',
  archive: {
    setup: { skills: [{ name: 'kitman', policy: 'recommended', source: { kind: 'local_path', path: 'kitman' } }] },
    files: Object.fromEntries(Object.entries(kitmanSkillFiles).map(([file, utf8]) => [`kitman/${file}`, { utf8 }]))
  }
}
