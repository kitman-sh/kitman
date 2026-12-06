import { writeFileSync } from 'node:fs'
import { catalogPath, renderErrorClasses, repositoryRootOf, scanErrorClasses, shown } from './error-classes'

const root = repositoryRootOf(import.meta.dirname)

const classes = scanErrorClasses(root)

writeFileSync(catalogPath(root), renderErrorClasses(classes))

console.log(`Wrote ${classes.length} error classes to ${shown(root, catalogPath(root))}`)
