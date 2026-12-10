import { type EffectAPI } from '../registry'
import { getCard } from '../../db'
import { toCemetery, pushLog, beginAreaReveal, recordAffectedSites, sealSpellReveal } from '../../../engine/effects'
import { affinity, meetsThreshold } from '../../../engine/casting'

/** can this hand-response spell be paid for right now? */
export function canRespond(ctx: EffectAPI, cardId: string): boolean {
  const p = ctx.state.players[ctx.controller]
  if (!p.hand.includes(cardId)) return false
  const def = getCard(ctx.state.cards[cardId].name)
  if (p.mana < (def.cost ?? 0)) return false
  return meetsThreshold(affinity(ctx.state, ctx.controller), def.thresholds)
}

/** pay for and discard the response spell. It is CAST like any other magic, so it logs by name and
 *  plays the standard cast reveal (golden caster + spell name, the ally's site glowing). */
export function payResponse(ctx: EffectAPI, cardId: string, allyId?: string): boolean {
  if (!canRespond(ctx, cardId)) return false
  const p = ctx.state.players[ctx.controller]
  const def = getCard(ctx.state.cards[cardId].name)
  ctx.spendMana(ctx.controller, def.cost ?? 0)
  p.hand.splice(p.hand.indexOf(cardId), 1)
  toCemetery(ctx.state, cardId)
  pushLog(ctx.state, ctx.controller, `${p.name} casts ${def.name}.`)
  beginAreaReveal(ctx.state, def.elements?.[0]?.toLowerCase(), def.name, p.avatarUnitId, true)
  const ally = allyId ? ctx.state.units[allyId] : undefined
  if (ally) recordAffectedSites(ctx.state, [{ x: ally.x, y: ally.y }])
  sealSpellReveal(ctx.state)
  // the reveal is this spell's alone: the battle it interrupted must not write into it
  if (ctx.state.flow?.areaReveal) ctx.state.flow.areaReveal.open = false
  return true
}
