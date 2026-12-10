import { registerScript } from '../registry'
import { pushLog } from '../../../engine/effects'
import { occupies } from '../../../engine/grid'
import { oversizedTeleportPlacements } from '../../../engine/movement'
import type { EffectAPI } from '../registry'

// FAQ: "Gargantula must be at the same location as the minion to wrap it in her web, so if the minion
// cannot be dragged there it will not be disabled" (one already sharing her location is cocooned)
function cocoon(ctx: EffectAPI, preyId: string) {
  const self = ctx.state.units[ctx.sourceId]
  const prey = ctx.state.units[preyId]
  if (!self || !prey || !occupies(prey, self.x, self.y, self.region)) return
  prey.disabled = true
  prey.counters = { ...prey.counters, cocooned: 1 }
  pushLog(ctx.state, ctx.controller, `${prey.name} is wrapped in silk!`)
}

// 'Genesis → Gargantula may drag an adjacent minion here, disabling it in a
//  cocoon until a unit at its location taps to free it.'
registerScript('Gargantula', {
  genesisTargets: [{
    what: 'minion', count: 1, upTo: true, targeted: false, where: 'adjacent', label: 'an adjacent minion',
  }],
  genesis: (ctx) => {
    const self = ctx.state.units[ctx.sourceId]
    const t = ctx.targets[0]
    if (!self || !t || !('unit' in t)) return
    const prey = ctx.state.units[t.unit]
    if (!prey) return
    // The drag doesn't target (no "target" in its text), so neither Ward nor Stealth stops it.
    // An oversized / multi-square body (a 2x2, an animated aura or wall) only has to cover her square:
    // already covering it, it stays; else it lands in a placement that does — the controller picks
    // among several (anchor corner / rotation).
    if (!occupies(prey, self.x, self.y, self.region) && (prey.size === '2x2' || (prey.extraSquares?.length ?? 0) > 0)) {
      const places = oversizedTeleportPlacements(ctx.state, prey, { x: self.x, y: self.y })
      if (places.length > 1) {
        ctx.ask(
          { kind: 'teleportPlace', title: `How does ${prey.name} land?`, data: { placements: places, unitId: prey.id, region: self.region } },
          'place',
          { preyId: prey.id, placements: places },
        )
        return
      }
      if (places[0]) ctx.teleport(prey.id, places[0].x, places[0].y, self.region, { push: true, ...(places[0].shape ? { shape: places[0].shape } : {}) })
      else ctx.teleport(prey.id, self.x, self.y, self.region, { push: true }) // no fit: refused (logged)
    } else {
      ctx.teleport(prey.id, self.x, self.y, self.region, { push: true }) // forced drag: Cage/push-ban/no-void aware
    }
    cocoon(ctx, prey.id)
  },
  conts: {
    place: (ctx, c: { preyId: string; placements: { x: number; y: number; shape?: { dx: number; dy: number }[] }[] }, choice) => {
      const self = ctx.state.units[ctx.sourceId]
      const idx = typeof choice === 'number' ? choice : Array.isArray(choice) ? choice[0] : 0
      const p = c.placements[idx] ?? c.placements[0]
      if (!self || !p || !ctx.state.units[c.preyId]) return
      ctx.teleport(c.preyId, p.x, p.y, self.region, { push: true, ...(p.shape ? { shape: p.shape } : {}) })
      cocoon(ctx, c.preyId)
    },
  },
  // The "cut free" ability (a unit sharing the cocoon's location taps to free it) is surfaced by the
  // engine from the `cocooned` counter — see grantedAbilities — so the minion can still be freed even
  // if this Gargantula has since died (the silk, and the release condition, outlive the spider).
})
