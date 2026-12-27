import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { defaultHostsGuide, withDefaultHosts } from '../src/default-hosts'
import { repositoryRoot } from '../src/shipped-steps'

const guide = path.join(repositoryRoot, defaultHostsGuide)

writeFileSync(guide, withDefaultHosts(readFileSync(guide, 'utf8')))
