import { registerScript } from '../registry'
import { getCard } from '../../db'
import { toCemetery } from '../../../engine/effects'
import { noteAddedToEnd } from '../../../engine/knowledge'

// 'Genesis → Search your top five spells for a minion to discard. Bottom the rest.'
registerScript('Forgotten Tomb', {
  genesis: (ctx) => {
    const p = ctx.state.players[ctx.controller]
    const top = p.spellbook.slice(0, 5)
    if (!top.length) return
    p.spellbook = p.spellbook.slice(top.length)
    ctx.state.flow = ctx.state.flow ?? {}
    ctx.state.flow.tomb = top
    // all five are shown (to the searcher only — prompt data is private); only the minions can be picked,
    // the rest are greyed out. With no minion among them the window still opens, with just a Close button.
    const selectable = top.flatMap((id, i) => (getCard(ctx.state.cards[id].name).type === 'Minion' ? [i] : []))
    ctx.ask(
      {
        kind: 'chooseCards',
        title: selectable.length ? 'Forgotten Tomb: discard which minion?' : 'Forgotten Tomb: no minion among your top five spells',
        data: { cards: top.map((id) => ctx.state.cards[id].name), pick: 1, upTo: true, selectable, skipLabel: selectable.length ? 'Discard none' : 'Close' },
      },
      'entomb',
      { top },
    )
  },
  conts: {
    entomb: (ctx, c, choice) => {
      const p = ctx.state.players[ctx.controller]
      const pool: string[] = ctx.state.flow?.tomb ?? []
      const idx = Array.isArray(choice) ? choice[0] : undefined
      const id = typeof idx === 'number' ? (c.top as string[])[idx] : undefined
      if (id && pool.includes(id) && getCard(ctx.state.cards[id].name).type === 'Minion') {
        pool.splice(pool.indexOf(id), 1)
        toCemetery(ctx.state, id)
      }
      const rest = [...pool]
      noteAddedToEnd(ctx.state, ctx.controller, ctx.controller, 'spellbook', 'bottom', rest, () => p.spellbook.push(...rest))
      if (ctx.state.flow) ctx.state.flow.tomb = []
    },
  },
})
