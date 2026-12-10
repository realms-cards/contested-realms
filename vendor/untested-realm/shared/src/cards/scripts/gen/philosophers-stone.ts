import { registerScript } from '../registry'
import { getCard } from '../../db'
import type { GameState } from '../../../engine/types'

// (Maddening Bells scripted in m26, with a proper Spellcaster check.)

/** the elements the bearer has already cast THIS turn (flow.philosopherSeen[bearer] = { turn, els });
 *  a tally from an earlier turn reads as empty — "each turn" means every turn, the opponent's too, so it
 *  can't wait for a start-of-turn reset that only fires on its controller's turn */
function seenThisTurn(state: GameState, bearerId: string): string[] {
  const e = state.flow?.philosopherSeen?.[bearerId]
  return e && e.turn === state.turn ? e.els : []
}

// 'The first spell of each element cast by the bearer each turn costs ① less.'
registerScript("Philosopher's Stone", {
  costModifier: (state, sourceId, caster, cardName) => {
    const art = state.artifacts[sourceId]
    if (!art || art.carriedBy !== caster.id) return 0
    const elements = getCard(cardName).elements.map((e) => e.toLowerCase())
    if (!elements.length) return 0
    const seen = seenThisTurn(state, caster.id)
    return elements.some((e) => !seen.includes(e)) ? -1 : 0
  },
  // only a spell cast BY THE BEARER uses up its element — not one its controller's avatar or another
  // spellcaster casts, nor any of the opponent's
  onSpellCast: (ctx, _by, cardName, casterId) => {
    const art = ctx.state.artifacts[ctx.sourceId]
    if (!art?.carriedBy || casterId !== art.carriedBy) return
    const list = [...seenThisTurn(ctx.state, art.carriedBy)]
    for (const e of getCard(cardName).elements.map((x) => x.toLowerCase())) if (!list.includes(e)) list.push(e)
    ctx.state.flow = ctx.state.flow ?? {}
    ctx.state.flow.philosopherSeen = { ...(ctx.state.flow.philosopherSeen ?? {}), [art.carriedBy]: { turn: ctx.state.turn, els: list } }
  },
})
