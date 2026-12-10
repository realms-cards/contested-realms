import { registerScript, type EffectAPI } from '../registry'
import { nearbySquaresW, siteAt } from '../../../engine/grid'
import { effectSummonUnit } from '../../../engine/effects'
import { shuffleDeck } from '../../../engine/knowledge'
import { payZoneToll, zoneAccessToll } from '../../../engine/statics'

// ================= cards =================

// 'Spellcaster / Tap → Search your hand, cemetery, or spellbook for another Adept
// Illusionist and summon it nearby. Shuffle if needed.'
// summon a fresh Adept Illusionist (from `cardId`) onto a chosen nearby site
function summonIllusionist(ctx: EffectAPI, cardId: string, x: number, y: number): void {
  effectSummonUnit(ctx.state, {
    // "summon another Adept Illusionist" = another copy of THIS card (cardId) — self-referential,
    // so a copier of this ability (Vivien) summons another copy of ITSELF.
    id: `u${ctx.state.nextId++}`, cardId, name: ctx.state.cards[cardId]?.name ?? 'Adept Illusionist', owner: ctx.state.cards[cardId].owner,
    controller: ctx.controller, isAvatar: false, x, y, region: 'surface',
    tapped: false, damage: 0, enteredTurn: ctx.state.turn, modifiers: [], carrying: [],
    carryingUnits: [], usedThisTurn: {},
  })
  ctx.log('Another Adept Illusionist shimmers into being.')
}

type Zone = 'hand' | 'cemetery' | 'spellbook'
const ZONES: Zone[] = ['hand', 'cemetery', 'spellbook']
const zoneLabel = (zone: Zone, toll: number) =>
  zone === 'cemetery' && toll ? `cemetery (pay (${toll}) — Bureau of Occult Control)` : zone

// the zones holding another copy that this player may search: the cemetery only if they can pay the
// Bureau of Occult Control's toll (FAQ: unpaid, the Illusionist still searches hand and spellbook)
function searchableZones(ctx: EffectAPI, name: string): Zone[] {
  const p = ctx.state.players[ctx.controller]
  const toll = zoneAccessToll(ctx.state)
  return ZONES.filter((zone) =>
    p[zone].some((id) => ctx.state.cards[id].name === name) && (zone !== 'cemetery' || p.mana >= toll))
}

// take the copy out of `zone` (paying the cemetery toll) and summon it at a chosen nearby site
function fetchFrom(ctx: EffectAPI, zone: Zone, name: string): void {
  const self = ctx.state.units[ctx.sourceId]
  if (!self) return
  const p = ctx.state.players[ctx.controller]
  const idx = p[zone].findIndex((id) => ctx.state.cards[id].name === name)
  if (idx < 0) return ctx.log('No other Adept Illusionist found.')
  if (zone === 'cemetery' && !payZoneToll(ctx.state, ctx.controller)) {
    return ctx.log('The Bureau of Occult Control demands (2) for cemetery access.')
  }
  const [cardId] = p[zone].splice(idx, 1)
  if (zone === 'spellbook') shuffleDeck(ctx.state, p.id, 'spellbook')
  // "summon it NEARBY": the controller chooses which nearby site (own square included).
  // Only prompt when there's a real choice; one (or zero) option summons directly.
  const spots = nearbySquaresW(ctx.state, self.x, self.y).filter((s) => siteAt(ctx.state, s.x, s.y))
  if (spots.length <= 1) {
    const spot = spots[0] ?? { x: self.x, y: self.y }
    summonIllusionist(ctx, cardId, spot.x, spot.y)
  } else {
    ctx.ask({ kind: 'chooseSquare', title: 'Summon the other Adept Illusionist at which nearby site?', data: { squares: spots.map((s) => ({ x: s.x, y: s.y })) } }, 'mirror', { cardId })
  }
}

registerScript('Adept Illusionist', {
  abilities: [{
    key: 'mirror',
    label: 'Tap → Summon another Adept Illusionist nearby',
    cost: { tap: true },
    effect: (ctx) => {
      const self = ctx.state.units[ctx.sourceId]
      if (!self) return
      // "another Adept Illusionist" = another copy of THIS card — search by the acting unit's own
      // name, so if the ability is copied (Vivien), it hunts for another copy of the copier.
      const zones = searchableZones(ctx, self.name)
      if (!zones.length) {
        const blocked = ctx.state.players[ctx.controller].cemetery.some((id) => ctx.state.cards[id].name === self.name)
        return ctx.log(blocked ? 'The Bureau of Occult Control demands (2) for cemetery access.' : 'No other Adept Illusionist found.')
      }
      // WHICH zone it comes from is the player's choice (hand, cemetery or spellbook)
      if (zones.length === 1) return fetchFrom(ctx, zones[0], self.name)
      const toll = zoneAccessToll(ctx.state)
      const options = zones.map((z) => zoneLabel(z, toll))
      ctx.ask({ kind: 'chooseOption', title: 'Take the other Adept Illusionist from where?', data: { options } }, 'zone', { zones, options, name: self.name })
    },
  }],
  conts: {
    zone: (ctx, c, choice) => {
      const zone = (c.zones as Zone[])[(c.options as string[]).indexOf(String(choice))]
      if (zone) fetchFrom(ctx, zone, c.name as string)
    },
    mirror: (ctx, c, choice) => {
      if (!choice || typeof choice.x !== 'number' || typeof choice.y !== 'number') return
      const cardId = (c as { cardId?: string }).cardId
      if (cardId) summonIllusionist(ctx, cardId, choice.x, choice.y)
    },
  },
})
