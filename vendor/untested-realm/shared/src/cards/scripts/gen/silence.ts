import { registerScript } from '../registry'
import { siteAt } from '../../../engine/grid'
import { auraRegionAt } from '../../../engine/statics'

// 'Minions occupying affected sites are silenced.'
registerScript('Silence', {
  silencesUnit: (state, selfId, unit) => {
    const aura = state.auras[selfId]
    if (!aura || unit.isAvatar || unit.region !== auraRegionAt(state, unit.x, unit.y)) return false
    return aura.squares.some((s) => s.x === unit.x && s.y === unit.y && siteAt(state, s.x, s.y))
  },
})
