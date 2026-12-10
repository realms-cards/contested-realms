import { registerScript } from '../registry'
import { siteAt } from '../../../engine/grid'
import { summonRegion } from '../../../engine/statics'
import type { Region } from '../../../engine/types'

// 'May be cast under any site. / Burrowing, Submerge'
registerScript('Sewer Rats', {
  summonAnywhere: true,
  summonFilter: (state, player, at) => {
    const region = summonRegion(at as { region?: Region })
    if (region === 'underground' || region === 'underwater') return null // under ANY site
    const site = siteAt(state, at.x, at.y)
    return site && site.controller === player ? null : 'Sewer Rats surface only on your own sites.'
  },
})
