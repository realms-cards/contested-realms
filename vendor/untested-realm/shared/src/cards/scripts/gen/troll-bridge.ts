import { registerScript, getScript, type EffectAPI } from '../registry'
import type { GameState, PlayerId, UnitState } from '../../../engine/types'
import { pushLog, toCemetery, isCasterLocked, dealDamageToUnit, makeCtx } from '../../../engine/effects'
import { isDisabled } from '../../../engine/statics'

// 'The first time a lone enemy enters here each turn, strike it unless they discard a card.'
registerScript('Troll Bridge', {
  onUnitEntersSquare: (ctx, moved, from) => {
    const self = ctx.state.sites[ctx.sourceId]
    // "a lone ENEMY enters" — includes the enemy AVATAR (text says enemy, not minion); fires on forced
    // moves too (emitUnitMoved → onUnitEntersSquare). "lone" counts only UNITS (artifacts/auras never
    // stop it from triggering).
    // A site's "here" spans surface AND subsurface, so an enemy swimming/burrowing in from outside the
    // site also enters here. `from` outside the site rules out an in-place region change.
    if (!self || moved.controller === self.controller) return
    if (moved.x !== self.x || moved.y !== self.y) return
    if (from.x === self.x && from.y === self.y) return
    // FAQ: a "lone enemy" is one "not entering simultaneously with another enemy unit. Stationary units at
    // the Troll Bridge [are] ignored" — so count the ENEMIES travelling with it (its carrier and everything
    // that carrier carries: a War Horse carrying its Avatar = 2 → no toll; your Bodach Bogeyman carrying
    // one enemy = 1 → toll), never whoever was already standing here.
    if (enemiesEnteringWith(ctx.state, moved.id, self.controller) > 1) return
    ctx.state.flow = ctx.state.flow ?? {}
    const key = `troll:${ctx.sourceId}`
    if (ctx.state.flow[key] === ctx.state.turn) return
    ctx.state.flow[key] = ctx.state.turn
    // caster-locked cards (Morgana's / an Omphalos's own spells) aren't a free part of the hand, so the
    // toll can't take them. Resolve by captured id, not hand index, since the list is now filtered.
    const ids = tollableHand(ctx.state, moved.controller)
    if (!ids.length) return trollStrike(ctx, moved.id)
    ctx.ask(
      { kind: 'chooseCards', title: TOLL_TITLE, data: { cards: ids.map((id) => ctx.state.cards[id].name), pick: 1, upTo: true }, player: moved.controller },
      'toll',
      { unitId: moved.id, ids },
    )
  },
  // Two bridges crossed in one move (Hotwheel's roll) queue two tolls at once: the second is rebuilt
  // from the hand as it is when its turn comes, so a card paid to the first is not offered again.
  refreshPrompts: {
    toll: (state, prompt) => {
      const ids = tollableHand(state, prompt.player)
      prompt.ctx.ids = ids
      prompt.data = { ...prompt.data, cards: ids.map((id) => state.cards[id].name) }
      if (!ids.length) prompt.title = 'No card left to pay the toll: the troll strikes.'
    },
  },
  conts: {
    toll: (ctx, c, choice) => {
      const idx = Array.isArray(choice) ? choice[0] : choice
      const u = ctx.state.units[c.unitId as string]
      if (!u) return
      const ids = (c.ids as string[]) ?? []
      const id = typeof idx === 'number' && idx >= 0 && idx < ids.length ? ids[idx] : undefined
      const p = ctx.state.players[u.controller]
      if (id && p.hand.includes(id)) {
        p.hand = p.hand.filter((h) => h !== id)
        toCemetery(ctx.state, id)
        pushLog(ctx.state, u.controller, `${u.name} pays the troll's toll.`)
      } else {
        trollStrike(ctx, u.id)
      }
    },
  },
})

const TOLL_TITLE = 'Pay the toll: discard a card? (skip to be struck)'

/** enemy units (of the bridge's controller) moving together with `unitId`: the whole carrying group —
 *  up to its outermost carrier, then everything carried below — since they all enter at once */
function enemiesEnteringWith(state: GameState, unitId: string, bridgeController: PlayerId | null): number {
  let root = state.units[unitId]
  // only a carrier that came along: a unit dragged off its carrier (Grapple Shot) is still marked carried
  // when it enters, but the carrier it left behind isn't entering with it
  const along = (u: UnitState, c: UnitState | undefined): c is UnitState => !!c && c.x === u.x && c.y === u.y && c.region === u.region
  while (root?.carriedBy && along(root, state.units[root.carriedBy])) root = state.units[root.carriedBy]
  if (!root) return 0
  let n = 0
  const stack = [root]
  const seen = new Set<string>()
  while (stack.length) {
    const u = stack.pop()!
    if (seen.has(u.id)) continue
    seen.add(u.id)
    if (u.controller !== bridgeController) n++
    for (const id of u.carryingUnits ?? []) if (state.units[id]) stack.push(state.units[id])
  }
  return n
}

// caster-locked cards (Morgana's / an Omphalos's own spells) aren't a free part of the hand
function tollableHand(state: GameState, player: PlayerId): string[] {
  return state.players[player].hand.filter((id) => !isCasterLocked(state, id))
}

function trollStrike(ctx: EffectAPI, unitId: string): void {
  const site = ctx.state.sites[ctx.sourceId]
  const u = ctx.state.units[unitId]
  if (!site || !u) return
  // the bridge itself strikes with power 3 (the troll beneath) — a STRIKE, so strike effects apply and the
  // struck unit's "when struck" fires (Phantasmal Shade)
  dealDamageToUnit(ctx.state, u, 3, ctx.controller, { source: { player: ctx.controller, kind: 'strike', name: 'Troll Bridge' } })
  pushLog(ctx.state, null, `The troll lashes out at ${u.name}!`)
  const survivor = ctx.state.units[unitId]
  const struck = survivor ? getScript(survivor.name)?.onSelfStruck : undefined
  if (survivor && struck && !survivor.silenced && !isDisabled(ctx.state, survivor)) struck(makeCtx(ctx.state, survivor.id, survivor.controller, []))
}
