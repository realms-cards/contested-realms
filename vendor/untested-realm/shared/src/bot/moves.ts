// ─────────────────────────────────────────────────────────────────────────────
// LEGAL-MOVE GENERATOR  —  the bot's "at any moment, what can I legally do?"
//
// `expandActions(state, player)` returns EVERY action the engine will accept from
// the current position, paired with the resulting state. Correctness is guaranteed
// by construction: every candidate is trial-applied on a clone and kept only if the
// engine returns ok. So the list can never contain an illegal move — and, because
// casts / abilities open prompts, those prompts are themselves decision points that
// the NEXT expandActions call enumerates, the search explores targets/squares/defends
// as real engine branches rather than guessing them.
//
// This is the foundation of the search bot (bot_search.ts). It is intentionally the
// single source of truth for "what moves exist" — no ad-hoc candidate lists elsewhere.
// ─────────────────────────────────────────────────────────────────────────────
import type { Action, GameState, PlayerId, Region, UnitState } from '../engine/types'
import { applyAction, canActivate, actingSeatFor } from '../engine/game'
import { reachableWithPaths } from '../engine/movement'
import { canCast, canHandArtifactTo, legalSiteSquares, validateSummonAt, legalTargetsFor, targetRefId, type TargetPick } from '../engine/casting'
import { grantedAbilities, effAttack, effDefence, effKeywords, isCarriableArtifact, artifactController } from '../engine/statics'
import { GRID_H, GRID_W, occupiedSquares, orthAdjacentWrapped, siteAt } from '../engine/grid'
import { getCard } from '../cards/db'
import { getScript, type CardScript, type TargetRef } from '../cards/scripts/registry'
import { underEnemySiteEater } from './eval'
import { cloneState } from '../engine/clone'

// the fast state clone lives in the engine now (it dry-runs triggers too); re-exported for existing callers
export { cloneState } from '../engine/clone'

const REGIONS: Region[] = ['surface', 'underground', 'underwater']

export interface Expansion {
  action: Action
  next: GameState
}

/** apply `a` on a clone; return the resulting state iff the engine accepts it, else null. */
function tryAction(state: GameState, player: PlayerId, a: Action): GameState | null {
  const next = cloneState(state)
  try {
    if (applyAction(next, player, a).ok) return next
  } catch {
    /* an action that throws is not legal */
  }
  return null
}

/** the candidate CHOICE payloads for an open prompt — explicit for the common kinds, plus a generic
 *  data-driven fallback. The trial-apply filter in expandActions keeps only the ones the engine
 *  actually accepts, so over-generating here is safe (it can miss options, never invent illegal ones). */
function promptChoices(prompt: any, state: GameState): any[] {
  const d = prompt.data ?? {}
  const out: any[] = []
  const seen = new Set<string>()
  const add = (c: any) => { const k = JSON.stringify(c); if (!seen.has(k)) { seen.add(k); out.push(c) } }

  switch (prompt.kind) {
    case 'allocateDamage': {
      // Splitting a striker's damage among several defenders has a huge partition space — enumerating it
      // blows up the search (and the OLD default case produced only junk answers like [] / null, none of
      // which the engine accepts, so it just re-pushed the same prompt → the bot froze). Instead emit a
      // FEW valid, fully-spent allocations. Rule: never pour more into a single minion than kills it (cap
      // each target at its remaining life); if the striker can kill EVERY defender, that's not a real
      // choice — emit ONE canonical "kill all" split. Any damage still unspent after every target is
      // lethal is dumped onto one card (the avatar if present) so the total is always a legal answer.
      const strikerId: string | undefined = d.strikerId
      const power: number = Math.max(0, d.power ?? 0)
      const cands: string[] = (d.candidates ?? []).filter((id: string) => state.units[id])
      if (!strikerId || !cands.length) { add({ strikerId, allocation: {} }); break }
      const need = (id: string) => Math.max(1, effDefence(state, state.units[id]) - state.units[id].damage)
      const totalNeed = cands.reduce((s, id) => s + need(id), 0)
      // walk `order`, giving each target exactly enough to kill it until `power` runs out; dump any
      // remainder on the avatar (else the first candidate) — the sanctioned overflow to stay legal.
      const spread = (order: string[]): Record<string, number> => {
        const alloc: Record<string, number> = {}
        let left = power
        for (const id of order) {
          if (left <= 0) break
          const give = Math.min(need(id), left)
          if (give > 0) { alloc[id] = give; left -= give }
        }
        if (left > 0) {
          const dump = cands.find((id) => state.units[id].isAvatar) ?? order[0] ?? cands[0]
          alloc[dump] = (alloc[dump] ?? 0) + left
        }
        return alloc
      }
      // cheapest-to-kill first → secures the most kills for the damage available
      const cheapest = [...cands].sort((a, b) => need(a) - need(b))
      add({ strikerId, allocation: spread(cheapest) })
      // when it CAN'T kill everyone, the split is a genuine tactical choice — also offer all-in on the
      // avatar (race the face). When it CAN kill everyone, the cheapest spread already kills all, so we
      // stop there (one option → no branching).
      if (power < totalNeed) {
        const avatar = cands.find((id) => state.units[id].isAvatar)
        if (avatar) add({ strikerId, allocation: spread([avatar]) })
      }
      break
    }
    case 'yesNo':
    case 'stayInFight':
      add(true); add(false); break
    case 'chooseOption':
      for (const o of d.options ?? []) add(o)
      break
    case 'chooseSquare':
      for (const sq of d.squares ?? []) add({ x: sq.x, y: sq.y })
      for (const e of d.edges ?? []) add(e.key) // a wall-border pick (Displace, Scatter) answers with the edge key
      break
    case 'nameCard':
      for (const n of d.names ?? []) add(n)
      break
    case 'firstSite':
      for (const id of d.ids ?? []) add(id) // choose one card id (which site to establish)
      break
    case 'drawDeck':
      // 'spellbook' | 'atlas' — without these no rollout got past a turn-start draw
      for (const o of d.options ?? []) add(o)
      break
    case 'chooseCards': {
      const pick = d.pick ?? 1
      // only the selectable cards (the rest are shown greyed out — Forgotten Tomb's non-minions)
      const idx: number[] = Array.isArray(d.selectable) ? d.selectable : (d.cards ?? []).map((_: unknown, i: number) => i)
      if (d.upTo !== false) add([])
      for (const i of idx) add([i]) // singletons
      if (pick > 1 && idx.length) add(idx.slice(0, pick)) // the full pick
      break
    }
    case 'chooseTargets':
    case 'defend': {
      const cands: string[] = d.candidates ?? []
      const count = d.count ?? 1
      if (d.upTo !== false || prompt.kind === 'defend') add([])
      for (const id of cands) add([id]) // each single target
      if (count > 1 && cands.length) add(cands.slice(0, count)) // a full pick
      break
    }
    default:
      // generic: whatever the prompt data offers, plus the usual scalar answers
      for (const o of d.options ?? []) add(o)
      for (const n of d.names ?? []) add(n)
      for (const id of d.ids ?? []) add(id)
      for (const sq of d.squares ?? []) add({ x: sq.x, y: sq.y })
      for (const id of d.candidates ?? []) add([id])
      add(true); add(false); add([]); add(null)
      break
  }
  return out
}

/** squares where `player` might legally place a Minion/Artifact/Aura: on or beside their controlled
 *  sites (covers "atop your sites" + nearby-summon grants). Over-generated; trial-apply confirms. */
function placementSquares(state: GameState): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = []
  const seen = new Set<string>()
  const add = (x: number, y: number) => { const k = `${x},${y}`; if (!seen.has(k)) { seen.add(k); out.push({ x, y }) } }
  for (const s of Object.values(state.sites)) {
    if (s.isRubble) continue
    add(s.x, s.y)
    for (const n of orthAdjacentWrapped(state, s.x, s.y)) add(n.x, n.y)
  }
  return out
}

/** Every valid target-id COMBINATION for a spell's target specs. A targeted spell (Grapple Shot, Bolt…)
 *  needs its targets IN the cast action — casting it target-less fails "Missing targets.", so without
 *  this the search never generates any targeted spell at all. Each pick's candidates come from the
 *  engine's shared `legalTargetsFor` — the list the client and effect casts offer, judged by the same test
 *  castSpell applies — so the bot never drifts from the rules; combos are capped so a multi-target spell
 *  can't blow up the branching. */
// Targets are built IN ORDER and each pick is judged with the picks before it, so a range anchored to an
// earlier target (`whereOf` — Blink's "a location it's nearby" is nearby the ALLY) is measured from that
// target, not from the caster. A dependent pick multiplies per earlier choice (ally × its own squares), so
// those casts get a larger cap, or later allies' destinations are cut off.
/** at most this many Genesis target picks are tried for one summon square (the search's time is shared). */
const GENESIS_COMBOS_PER_SQUARE = 6

// `genesis` fills a minion's genesisTargets instead of a spell's targets, measured from where it lands.
function castTargetCombos(state: GameState, me: PlayerId, script: CardScript, caster: UnitState, source?: string, genesis = false): string[][] {
  const specs = (genesis ? script.genesisTargets : script.targets) ?? []
  const pick: TargetPick = { script, specs, caster, player: me, magic: !genesis, source }
  const CAP = specs.some((s) => s.whereOf != null) ? 160 : 48
  type Cand = { id: string; ref: TargetRef }
  // squares are offered in every region (the cast's region can matter); the cast itself re-judges each combo
  const candsFor = (si: number, picked: TargetRef[]): Cand[] =>
    legalTargetsFor(state, pick, picked, { squareRegions: REGIONS, specIndex: si }).map((ref) => ({ id: targetRefId(ref), ref }))
  let combos: Cand[][] = [[]]
  for (let si = 0; si < specs.length; si++) {
    const spec = specs[si]
    // an independent pick has the same candidates whatever came before; a dependent one (an earlier
    // target anchors it, or the card's targetOptions read the picks) is re-derived per combo
    const shared = spec.whereOf == null && !script.targetOptions ? candsFor(si, []) : null
    const n = spec.count ?? 1
    const next: Cand[][] = []
    for (const base of combos) {
      const ids = shared ?? candsFor(si, base.map((c) => c.ref))
      const picks: Cand[][] = []
      if (spec.upTo) picks.push([]) // may take none of this spec
      if (n <= 1) { for (const id of ids) picks.push([id]) }
      else { // combinations of size n, capped
        const pick = (start: number, acc: Cand[]): void => {
          if (picks.length >= CAP) return
          if (acc.length === n) { picks.push([...acc]); return }
          for (let i = start; i < ids.length; i++) pick(i + 1, [...acc, ids[i]])
        }
        pick(0, [])
      }
      for (const p of picks) { next.push([...base, ...p]); if (next.length >= CAP) break }
      if (next.length >= CAP) break
    }
    combos = next.length ? next : [[]]
  }
  return combos.map((combo) => combo.map((c) => c.id))
}

/**
 * Every legal action for `player` right now, with the resulting state.
 * Handles the three decision contexts: an open prompt, the mulligan, and the main phase.
 */
export function expandActions(state: GameState, player: PlayerId, opts?: { deadline?: number; boardOnly?: boolean; noSpellCasts?: boolean; minionCasters?: boolean }): Expansion[] {
  const out: Expansion[] = []
  const push = (a: Action) => { const next = tryAction(state, player, a); if (next) out.push({ action: a, next }) }
  // anytime generation: with a deadline set, stop between phases once time is up and return what we
  // have (endTurn is emitted FIRST so it's always an option). Each candidate still applies fully, so
  // a single heavy apply can overshoot slightly — but a full board no longer runs for many seconds.
  const timeUp = () => opts?.deadline !== undefined && Date.now() > opts.deadline

  if (state.winner !== null || state.phase === 'over') return out

  // ── an open prompt this player must answer ──
  const prompt = state.prompts[0]
  if (prompt && actingSeatFor(state, prompt.player) === player) {
    for (const choice of promptChoices(prompt, state)) push({ t: 'prompt', promptId: prompt.id, choice })
    return out
  }

  // ── mulligan ──
  if (state.phase === 'mulligan') {
    push({ t: 'keepHand' })
    const hand = state.players[player].hand
    for (const id of hand) push({ t: 'mulligan', back: [id] }) // singles; the search can chain more
    push({ t: 'mulligan', back: [] })
    return out
  }

  // ── not our main phase → nothing to do (opponent's turn / wrong phase) ──
  if (state.phase !== 'main' || actingSeatFor(state, state.activePlayer) !== player) return out

  const me = player
  const avatarId = state.players[me].avatarUnitId
  const myUnits = Object.values(state.units).filter((u) => u.controller === me && !u.carriedBy && !u.tapped)
  push({ t: 'endTurn' }) // always available, even if the phases below are cut short by the deadline

  // A developing avatar's ONE Tap each turn belongs on site development — a non-site Tap ability
  // (Sorcerer's "Draw a spell", …) can be really strong but taps the avatar so it can't play/draw a
  // site. Below 4 sites we BAN it outright for the bot (it should never even consider it); the eval
  // penalises the 4+ range on a gradient (see eval.ts avatarTapWaste). Pathfinders (noStandardSiteAction)
  // develop via their own ability — they keep all their taps.
  const myAvatarUnit = state.units[avatarId]
  const myLiveSites = Object.values(state.sites).filter((s) => s.controller === me && !s.isRubble).length
  const banAvatarTapAbility = myLiveSites < 4 && !!myAvatarUnit && getScript(myAvatarUnit.name)?.noStandardSiteAction !== true

  // ── moves & attacks ── one 0-1 BFS per unit yields every reachable square AND its route (fused, so
  //     we don't re-run the BFS per destination). "Stay here and attack" is the empty-path option.
  for (const u of myUnits) {
    if (timeUp()) return out
    const here: { x: number; y: number; region: Region } = { x: u.x, y: u.y, region: u.region }
    const options: { dest: { x: number; y: number; region: Region }; path: { x: number; y: number; region: Region }[] }[] = [
      { dest: here, path: [] },
      ...reachableWithPaths(state, u),
    ]
    for (const { dest, path } of options) {
      if (path.length) push({ t: 'moveAttack', unitId: u.id, path }) // pure move (empty path = stay put)
      // attacks: any enemy unit at this square, or the site here — on EVERY square an oversized
      // unit stands on there (an animated 2x2 aura, a Mountain Giant), not just its anchor square
      const squares = u.size === '2x2' || u.extraSquares?.length
        ? (path.length ? occupiedSquares({ ...u, x: dest.x, y: dest.y, extraSquares: undefined }) : occupiedSquares(u))
        : [dest]
      for (const e of Object.values(state.units)) {
        if (e.controller === me || e.carriedBy) continue
        if (e.region === dest.region && squares.some((sq) => e.x === sq.x && e.y === sq.y)) push({ t: 'moveAttack', unitId: u.id, path, attack: { unit: e.id } })
      }
      for (const sq of squares) {
        const site = siteAt(state, sq.x, sq.y)
        if (site && site.controller !== null && site.controller !== me && !site.isRubble && dest.region === 'surface') {
          push({ t: 'moveAttack', unitId: u.id, path, attack: { site: site.id } })
        }
      }
    }
  }

  // ── casts & site plays (skipped in board-only mode: the opponent-reply rollout only uses units
  //     already on the board, never new cards from hand — see bot_search.opponentBoardReply) ──
  if (!opts?.boardOnly) for (const cardId of state.players[me].hand) {
    if (timeUp()) return out
    const def = getCard(state.cards[cardId].name)
    if (def.type === 'Avatar') continue
    if (def.type === 'Site') {
      const squares = legalSiteSquares(state, me, def.name).filter((sq) => !underEnemySiteEater(state, me, sq.x, sq.y))
      // Cornerstone is played for its corner, so it goes to an open corner when there is one
      const corners = def.name === 'Cornerstone' ? squares.filter((sq) => (sq.x === 0 || sq.x === GRID_W - 1) && (sq.y === 0 || sq.y === GRID_H - 1)) : []
      for (const sq of corners.length ? corners : squares) push({ t: 'avatarSite', mode: 'play', cardId, x: sq.x, y: sq.y })
      continue
    }
    if (opts?.noSpellCasts) continue // model development (sites) but not (unknown) spell casts — opponent rollout
    // a MAGIC whose reach depends on WHERE it's cast from (a target nearby/adjacent/here the caster, or a
    // projectile fired from the caster) may also be cast by any of my Spellcaster minions; a magic that
    // can reach anywhere gains nothing from another caster, so it stays avatar-only (no duplicate casts)
    const minionCasters = opts?.minionCasters && def.type === 'Magic' && casterPositionMatters(def.name)
      ? spellcasterMinions(state, me).filter((id) => canCast(state, me, cardId, id).ok)
      : []
    if (!canCast(state, me, cardId, avatarId).ok && !minionCasters.length) continue // affordability / threshold / timing pre-filter
    if (def.type === 'Magic') {
      // enumerate valid target COMBINATIONS (Grapple Shot's ally, Bolt's victim…) — a targeted spell
      // cast without its targets fails "Missing targets." Projectile spells also need a direction.
      const script = getScript(def.name)
      const dirs: (string | undefined)[] = script?.shootsProjectile ? ['n', 's', 'e', 'w'] : [undefined]
      const casters = minionCasters.length ? [...(canCast(state, me, cardId, avatarId).ok ? [avatarId] : []), ...minionCasters] : [avatarId]
      for (const casterId of casters) {
        const combos = script?.targets?.length ? castTargetCombos(state, me, script, state.units[casterId], def.name) : [[]]
        for (const targets of combos) for (const dir of dirs) {
          push(dir ? { t: 'castSpell', cardId, casterId, targets, extra: { direction: dir } } : { t: 'castSpell', cardId, casterId, targets })
        }
      }
    } else if (!canCast(state, me, cardId, avatarId).ok) {
      continue // a non-magic (minion / artifact / aura) is cast by the avatar only
    } else if (def.type === 'Minion') {
      // pre-filter with the SAME validator castSpell uses (pure, no clone) so we don't clone-and-fail
      // on the many illegal squares — the surviving set is byte-identical to trial-applying them all
      for (const sq of placementSquares(state)) {
        for (const region of REGIONS) {
          if (validateSummonAt(state, me, def.name, { x: sq.x, y: sq.y, region }) === null) {
            // a Genesis that targets (Vile Imp's "may deal 2 to an adjacent unit") is aimed from where the
            // minion lands; an optional one may also be left unused. Without its targets a summon skips it.
            const script = getScript(def.name)
            const combos = script?.genesisTargets?.length ? castTargetCombos(state, me, script, { ...state.units[avatarId], x: sq.x, y: sq.y, region }, def.name, true).slice(0, GENESIS_COMBOS_PER_SQUARE) : [[]]
            for (const targets of combos) push(targets.length ? { t: 'castSpell', cardId, casterId: avatarId, at: { x: sq.x, y: sq.y, region }, targets } : { t: 'castSpell', cardId, casterId: avatarId, at: { x: sq.x, y: sq.y, region } })
          }
        }
      }
      // the void: a Voidwalk minion may be cast to any siteless square (The Ninth Legion's void corners)
      for (let x = 0; x < GRID_W; x++) for (let y = 0; y < GRID_H; y++) {
        if (!siteAt(state, x, y) && validateSummonAt(state, me, def.name, { x, y, region: 'void' }) === null) {
          push({ t: 'castSpell', cardId, casterId: avatarId, at: { x, y, region: 'void' } })
        }
      }
    } else {
      // an artifact a unit can carry goes into a unit's hands (a bearer's book, a weapon, a curse
      // conjured onto an enemy), as a player conjures one; one dropped on a bare site of ours far from
      // anyone does nothing there. Laid on the ground only when no unit can take it.
      const holders = def.type === 'Artifact'
        ? Object.values(state.units).filter((u) => !u.carriedBy && canHandArtifactTo(state, me, def.name, u))
        : []
      for (const holder of holders) push({ t: 'castSpell', cardId, casterId: avatarId, extra: { giveTo: holder.id } })
      // Artifact / Aura: trial-apply confirms placement (fewer of these; no cheap shared validator)
      if (!holders.length) for (const sq of placementSquares(state)) push({ t: 'castSpell', cardId, casterId: avatarId, at: { x: sq.x, y: sq.y, region: 'surface' } })
    }
  }
  // draw a site off the atlas
  if (!opts?.boardOnly) push({ t: 'avatarSite', mode: 'draw' })

  // ── activated abilities (unit / site / artifact, incl. granted) ──
  const sources: { id: string; name: string }[] = [
    ...Object.values(state.units).filter((u) => u.controller === me).map((u) => ({ id: u.id, name: u.name })),
    ...Object.values(state.sites).filter((s) => s.controller === me && !s.isRubble).map((s) => ({ id: s.id, name: s.name })),
    ...Object.values(state.artifacts)
      .filter((a) => artifactController(state, a) === me)
      .map((a) => ({ id: a.id, name: a.name })),
  ]
  for (const src of sources) {
    if (timeUp()) return out
    const abilities = getScript(src.name)?.abilities ?? []
    const unit = state.units[src.id]
    const granted = unit ? grantedAbilities(state, unit) : []
    for (const ab of [...abilities, ...granted]) {
      if (canActivate(state, me, src.id, ab.key) !== null) continue // engine says not usable → skip
      if (banAvatarTapAbility && src.id === avatarId && ab.cost.tap) continue // develop instead (< 4 sites)
      push({ t: 'activate', sourceId: src.id, ability: ab.key }) // ability targets come via the follow-up prompt
    }
    // a face-down trap of mine (the bot only ever sees its OWN traps' real names) can be sprung
    if (state.sites[src.id]?.trap?.realName && canActivate(state, me, src.id, 'trap:spring') === null) {
      push({ t: 'activate', sourceId: src.id, ability: 'trap:spring' })
    }
  }

  // ── pick up / drop artifacts & carried units (skipped in board-only mode) ──
  if (!opts?.boardOnly) for (const u of Object.values(state.units)) {
    if (u.controller !== me || u.carriedBy) continue
    const arts = Object.values(state.artifacts).filter((a) => !a.carriedBy && isCarriableArtifact(a.name) && a.x === u.x && a.y === u.y && a.region === u.region)
    for (const a of arts) push({ t: 'pickUp', unitId: u.id, artifactIds: [a.id] })
    if (u.carrying.length) push({ t: 'drop', unitId: u.id, artifactIds: [...u.carrying] })
  }
  return out
}

/** does where this magic is cast FROM change what it can reach? — a target bounded nearby/adjacent/here the
 *  CASTER (not anchored to another target via whereOf), a projectile (it flies from the caster), or rules
 *  text that measures from the caster's location (an area "nearby", "steps away", a direction…). The text
 *  test can over-include a spell whose "adjacent" relates two targets; that only widens the search a little
 *  (the engine validates every cast). Card data is static → cached per name. */
const casterPositionCache = new Map<string, boolean>()
const CASTER_RELATIVE_TEXT = /\b(nearby|adjacent|here|steps? away|projectiles?|shoots?|in a line|direction)\b/i
function casterPositionMatters(name: string): boolean {
  let v = casterPositionCache.get(name)
  if (v === undefined) {
    const script = getScript(name)
    const specs = (script?.targets ?? []) as { where?: string; whereOf?: number }[]
    v = !!script?.shootsProjectile
      || specs.some((s) => s.where !== undefined && s.where !== 'anywhere' && s.whereOf === undefined)
      || CASTER_RELATIVE_TEXT.test(getCard(name).text ?? '')
    casterPositionCache.set(name, v)
  }
  return v
}

/** my non-avatar units that can cast spells right now (Spellcaster keyword, not carried). */
function spellcasterMinions(state: GameState, me: PlayerId): string[] {
  return Object.values(state.units).filter((u) => u.controller === me && !u.isAvatar && !u.carriedBy && effKeywords(state, u).spellcaster).map((u) => u.id)
}

/** Just the legal actions (no resulting states) — thin wrapper over expandActions. */
export function legalActions(state: GameState, player: PlayerId): Action[] {
  return expandActions(state, player).map((e) => e.action)
}
