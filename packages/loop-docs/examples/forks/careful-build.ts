import { defineLoop } from '@kitman-sh/sdk/loop'
import { loops } from '@kitman-sh/software-engineering'

export default defineLoop({ ...loops.build, id: 'careful-build', title: 'Careful build' })
