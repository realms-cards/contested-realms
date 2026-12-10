import { registerScript, type EffectAPI } from '../registry'
import { orthAdjacentWrapped, siteAt, unitsAt, isOrthAdjacent, aura2x2Squares, edgesConnected, inBounds } from '../../../engine/grid'
import { auraRegionAt, isCarriableArtifact } from '../../../engine/statics'
import type { Region } from '../../../engine/types'

// 'Push everything at target location one step, one at a time.'
// A location is ONE square in ONE region (codex) — the target square in the caster's region. "Everything"
// = the units, the ground artifacts AND the auras at that location (the site itself is NOT pushed — FAQ);
// nothing in another region of the square, nor a wall standing on its border. Each is offered its own
// one-step push destination, resolved one at a time.
registerScript('Scatter', {
  targets: [{ what: 'square', count: 1, targeted: true, label: 'target location' }],
  onCast: (ctx) => {
    const t = ctx.targets[0]
    if (!t || !('square' in t)) return
    scatterNext(ctx, { x: t.square.x, y: t.square.y, region: ctx.caster!.region }, [])
  },
  conts: {
    // the caster picked what is pushed next → ask where it goes
    next: (ctx, c, choice) => {
      const id = Array.isArray(choice) ? choice[0] : choice
      const pick = pushables(ctx, locOf(c), c.done as string[]).find((p) => p.id === id)
      if (pick) pick.ask()
      else scatterNext(ctx, locOf(c), c.done as string[])
    },
    // a UNIT pushed to the chosen adjacent site
    where: (ctx, c, sq) => {
      const u = ctx.state.units[c.unitId as string]
      if (u && sq && isOrthAdjacent({ x: sq.x, y: sq.y }, { x: u.x, y: u.y })) ctx.teleport(u.id, sq.x, sq.y, u.region, { push: true }) // a scatter/push, not a Teleport (Cage of Sidrak)
      scatterNext(ctx, locOf(c), [...(c.done as string[]), c.unitId as string])
    },
    // a ground ARTIFACT pushed to the chosen adjacent site, staying in its region
    artWhere: (ctx, c, sq) => {
      const a = ctx.state.artifacts[c.artId as string]
      if (a && sq && siteAt(ctx.state, sq.x, sq.y) && isOrthAdjacent({ x: sq.x, y: sq.y }, { x: a.x, y: a.y })) { a.x = sq.x; a.y = sq.y }
      scatterNext(ctx, locOf(c), [...(c.done as string[]), c.artId as string])
    },
    // a single-site AURA (Wildfire…) pushed to the chosen adjacent site
    auraWhere: (ctx, c, sq) => {
      const r = ctx.state.auras[c.auraId as string]
      if (r && sq && siteAt(ctx.state, sq.x, sq.y)) r.squares = [{ x: sq.x, y: sq.y }]
      scatterNext(ctx, locOf(c), [...(c.done as string[]), c.auraId as string])
    },
    // a 2×2 AURA shifted one orthogonal step (new anchor)
    aura2Where: (ctx, c, anchor: any) => {
      const r = ctx.state.auras[c.auraId as string]
      if (r && anchor && typeof anchor.x === 'number') { r.squares = aura2x2Squares({ x: anchor.x, y: anchor.y }, edgesConnected(ctx.state)); r.anchor = { x: anchor.x, y: anchor.y } }
      scatterNext(ctx, locOf(c), [...(c.done as string[]), c.auraId as string])
    },
  },
})

type Loc = { x: number; y: number; region: Region }
const locOf = (c: Record<string, unknown>): Loc => ({ x: c.x as number, y: c.y as number, region: c.region as Region })

/** Everything at the target location still to be pushed that has somewhere to go, each with the question
 *  that pushes it: units, then ground artifacts (carried ones ride their bearer; immovable
 *  Monuments/Automatons stay), then auras (single-site / 2×2). A push can't shove anything into the void —
 *  its "one step" must reach a real adjacent LOCATION (a sited square) — so a thing with nowhere legal to
 *  go is left. */
function pushables(ctx: EffectAPI, loc: Loc, done: string[]): { id: string; ask: () => void }[] {
  const { x, y, region } = loc
  const out: { id: string; ask: () => void }[] = []
  const sitedNeighbours = (px: number, py: number) => orthAdjacentWrapped(ctx.state, px, py).filter((s) => siteAt(ctx.state, s.x, s.y))
  for (const unit of unitsAt(ctx.state, x, y, region)) {
    if (done.includes(unit.id)) continue
    const squares = sitedNeighbours(unit.x, unit.y)
    if (squares.length) out.push({ id: unit.id, ask: () => ctx.ask({ kind: 'chooseSquare', title: `Scatter: where is ${unit.name} pushed?`, data: { squares } }, 'where', { unitId: unit.id, ...loc, done }) })
  }
  for (const a of Object.values(ctx.state.artifacts)) {
    if (a.carriedBy || a.x !== x || a.y !== y || a.region !== region || done.includes(a.id) || !isCarriableArtifact(a.name)) continue
    const squares = sitedNeighbours(a.x, a.y)
    if (squares.length) out.push({ id: a.id, ask: () => ctx.ask({ kind: 'chooseSquare', title: `Scatter: where is ${a.name} pushed?`, data: { squares } }, 'artWhere', { artId: a.id, ...loc, done }) })
  }
  if (auraRegionAt(ctx.state, x, y) !== region) return out // no aura shares this location
  for (const r of Object.values(ctx.state.auras)) {
    if (done.includes(r.id) || r.edge) continue // a wall stands on a border, at no location
    if (!r.squares.some((s) => s.x === x && s.y === y)) continue // not at the target location
    if (r.squares.length <= 1) {
      // single-site aura → an adjacent site
      const squares = sitedNeighbours(x, y)
      if (squares.length) out.push({ id: r.id, ask: () => ctx.ask({ kind: 'chooseSquare', title: `Scatter: where is ${r.name} pushed?`, data: { squares } }, 'auraWhere', { auraId: r.id, ...loc, done }) })
      continue
    }
    // 2×2 aura → shift its top-left anchor one orthogonal step (Magellan-aware, in-bounds)
    const ax = r.anchor?.x ?? Math.min(...r.squares.map((s) => s.x))
    const ay = r.anchor?.y ?? Math.min(...r.squares.map((s) => s.y))
    const wrap = edgesConnected(ctx.state)
    const anchors = orthAdjacentWrapped(ctx.state, ax, ay).filter((na) => {
      const sq = aura2x2Squares({ x: na.x, y: na.y }, wrap)
      return sq.length === 4 && sq.every((s) => inBounds(s.x, s.y))
    })
    if (anchors.length) out.push({ id: r.id, ask: () => ctx.ask({ kind: 'chooseSquare', title: `Scatter: where is ${r.name} pushed?`, data: { area2x2: true, squares: anchors } }, 'aura2Where', { auraId: r.id, ...loc, done }) })
  }
  return out
}

/** "one at a time", in the caster's order: with several things left, they click the next one on the
 *  board, then choose where it goes. */
function scatterNext(ctx: EffectAPI, loc: Loc, done: string[]): void {
  const left = pushables(ctx, loc, done)
  if (!left.length) return // nothing left to scatter
  if (left.length === 1) return left[0].ask()
  ctx.ask(
    { kind: 'chooseTargets', title: 'Scatter: which is pushed next?', data: { candidates: left.map((p) => p.id), count: 1, upTo: false, kind: 'unitOrAura', label: 'unit, artifact or aura' } },
    'next',
    { ...loc, done },
  )
}
