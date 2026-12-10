// ─────────────────────────────────────────────────────────────────────────────
// TURN-STATE EVALUATION  —  evaluate(state, me) → number  (higher = better for me)
//
// A pure, deterministic heuristic over a CONCRETE visible position. It judges the
// board as it stands; it does NOT search (that's the planner's job) and it never
// peeks at hidden information — only the opponent's public counts (hand size, sites,
// board units). Every term is a weight from eval.weights.ts × a cheap board feature,
// grouped so `explainEval` can show exactly where the number comes from.
//
// Speed matters: this is called thousands of times inside the search, so it uses
// cheap reads and a stepDistance-based threat approximation rather than full
// pathfinding (the search itself resolves exact reachability by applying moves).
// ─────────────────────────────────────────────────────────────────────────────
import type { GameState, PlayerId, UnitState } from '../engine/types'
import { avatarOf, siteAt, orthAdjacentWrapped } from '../engine/grid'
import { opponent } from '../engine/effects'
import { effAttack, effDefence, effKeywords, siteSilenced, siteDisabledByArtifact, cemeteryActivations, isBlanked, isDisabled, withFrozenState } from '../engine/statics'
import { affinity, baseSiteSquares } from '../engine/casting'
import { stepDistance } from '../engine/movement'
import { getCard } from '../cards/db'
import { getScript } from '../cards/scripts/registry'
import { DEFAULT_WEIGHTS, type EvalWeights } from './eval.weights'

const ELEMENTS = ['air', 'earth', 'fire', 'water'] as const

// Per-evaluation memo. explainEval asks for each unit's reach/attack and each side's board units many times
// (per site, per avatar check), and each answer is a board-wide keyword/disable scan — yet all of them are
// fixed for the position being scored. Active only inside one explainEval call (memoState === state);
// callers only read the returned arrays.
let memoState: GameState | null = null
const reachMemo = new Map<string, number>()
const attackMemo = new Map<string, number>()
const unitsMemo: [UnitState[] | null, UnitState[] | null] = [null, null]

/** non-avatar units a player controls that are actually on the board (not carried). */
function boardUnits(state: GameState, player: PlayerId): UnitState[] {
  if (memoState === state) return (unitsMemo[player] ??= boardUnitsRaw(state, player))
  return boardUnitsRaw(state, player)
}
function boardUnitsRaw(state: GameState, player: PlayerId): UnitState[] {
  return Object.values(state.units).filter((u) => u.controller === player && !u.isAvatar && !u.carriedBy)
}

/** effAttack, memoized for the position being scored */
function unitAttack(state: GameState, u: UnitState): number {
  if (memoState !== state) return effAttack(state, u)
  let v = attackMemo.get(u.id)
  if (v === undefined) { v = effAttack(state, u); attackMemo.set(u.id, v) }
  return v
}

/** true if this minion has a real ability/trigger (so a low-stat "support" body still has worth). */
function hasSupportAbility(name: string): boolean {
  const s = getScript(name) as any
  if (!s) return false
  return !!(s.abilities?.length || s.genesis || s.deathrite || s.onCast || s.cemeteryAbilities || s.grantsAbilities ||
    s.grantsPower || s.grantsKeywords || s.onSitePlayed || s.onAnyDeath || s.startOfTurn || s.endOfTurn || s.onWouldDie)
}

/** how far a unit can strike this turn (approx): move range + ranged reach. Immobile can't move
 *  (only strikes adjacent, or shoots if Ranged). Manhattan distance, Magellan-agnostic — good
 *  enough for a static threat estimate; the search confirms real reachability. */
function attackReach(state: GameState, u: UnitState): number {
  if (memoState !== state) return attackReachRaw(state, u)
  let v = reachMemo.get(u.id)
  if (v === undefined) { v = attackReachRaw(state, u); reachMemo.set(u.id, v) }
  return v
}
function attackReachRaw(state: GameState, u: UnitState): number {
  if (isDisabled(state, u)) return -1 // can neither move nor strike: threatens nothing
  const kw = effKeywords(state, u)
  if (kw.immobile) return kw.ranged ?? 1
  return 1 + (kw.movement ?? 0) + (kw.ranged ?? 0)
}

/** Manhattan distance from `player`'s NEAREST board unit to `point` (a big constant if they have
 *  none) — the pull toward (or push from) a death's-door avatar. */
function nearestUnitDistance(state: GameState, player: PlayerId, point: { x: number; y: number }): number {
  let d = 99
  for (const u of boardUnits(state, player)) d = Math.min(d, stepDistance(u, point))
  return d
}

/** total enemy attack-power that can reach the square `at` (avatar-threat / defence estimate). */
function reachingPower(state: GameState, attackers: PlayerId, at: { x: number; y: number }): number {
  let power = 0
  for (const u of boardUnits(state, attackers)) {
    if (u.tapped) continue
    if (stepDistance(u, at) <= attackReach(state, u)) power += unitAttack(state, u)
  }
  return power
}

/** a single site's per-turn mana contribution (base 1 + siteExtraMana + aura boosts). */
function siteManaOf(state: GameState, site: { id: string; name: string; x: number; y: number }): number {
  const sc = getScript(site.name)
  if (sc?.noMana) return 0
  let m = 1 + (sc?.siteExtraMana ?? 0)
  for (const r of Object.values(state.auras)) {
    const extra = getScript(r.name)?.auraSiteExtraMana
    if (extra && r.squares.some((s) => s.x === site.x && s.y === site.y)) m += extra
  }
  return m
}

/** PREDICTED site damage: for each of `owner`'s undefended sites an enemy can reach & raze, the life
 *  they'll lose (razing deals the strongest reaching attacker's power) PLUS the mana income that site
 *  will stop providing. This lets the eval "see" the obvious opponent play (raze my exposed sites)
 *  without simulating their turn — treating that value as already lost. */
function predictedSiteLoss(state: GameState, owner: PlayerId): number {
  const foe = opponent(owner)
  let loss = 0
  for (const site of Object.values(state.sites)) {
    if (site.controller !== owner || site.isRubble) continue
    if (boardUnits(state, owner).some((u) => u.x === site.x && u.y === site.y)) continue // defended
    let maxPower = 0
    for (const u of boardUnits(state, foe)) {
      // a TAPPED attacker still counts: it untaps at end of turn, so it's a standing threat to this site
      // next turn. (Also: this stops a unit that just RAZED a site — now tapped on it — from "losing" the
      // threat it still poses, which otherwise made attacking a site look worse than merely threatening it.)
      if (stepDistance(u, site) <= attackReach(state, u)) maxPower = Math.max(maxPower, unitAttack(state, u))
    }
    if (maxPower > 0) loss += maxPower + siteManaOf(state, site) // life razed + mana denied
  }
  return loss
}

/** read-only estimate of a player's per-turn mana income from sites (mirrors turn.ts's core:
 *  1 per active controlled site + siteExtraMana + aura boosts + enemy providesForEveryone). */
/** Is (x,y) where an ENEMY Realm-Eater stands? It destroys sites it successfully attacks, so a site played
 *  under it is just a meal for its next turn: the bot never plants there (moves.ts, the fast bot, the
 *  opening), and the home-territory penalty doesn't count that void as one it should be filling. */
export function underEnemySiteEater(state: GameState, me: PlayerId, x: number, y: number): boolean {
  for (const u of Object.values(state.units))
    if (u.controller !== me && u.name === 'Realm-Eater' && u.x === x && u.y === y && u.region === 'surface' && !u.silenced) return true
  return false
}

export function siteManaIncome(state: GameState, player: PlayerId): number {
  let m = 0
  for (const site of Object.values(state.sites)) {
    if (site.isRubble || siteDisabledByArtifact(state, site)) continue
    const sc = getScript(site.name)
    if (site.controller === player) {
      if (sc?.noMana) continue
      const silenced = siteSilenced(state, site)
      let gain = 1 + (silenced ? 0 : sc?.siteExtraMana ?? 0)
      for (const r of Object.values(state.auras)) {
        const extra = getScript(r.name)?.auraSiteExtraMana
        if (extra && r.squares.some((s) => s.x === site.x && s.y === site.y)) gain += extra
      }
      m += gain
    } else if (site.controller !== null && sc?.providesForEveryone) {
      m += 1 // Avalon-style: enemy site feeds everyone
    }
  }
  return m
}

/** worth of controlling `n` sites, with diminishing returns and a soft cap at 6: sites 1–4 count full,
 *  5–6 count half, a 7th+ counts nothing. Stops the bot over-extending on sites once it has enough mana. */
function siteWorth(n: number, w: EvalWeights): number {
  let v = 0
  for (let i = 1; i <= n; i++) v += i <= 4 ? w.siteMana : i <= 6 ? w.siteMana * 0.5 : 0
  return v
}

/** how well a player's affinity meets the threshold DEMAND of the cards in their deck+hand. */
export function thresholdFit(state: GameState, player: PlayerId): number {
  const aff = affinity(state, player)
  const demand = [0, 0, 0, 0]
  const p = state.players[player]
  for (const zone of [p.hand, p.spellbook, p.atlas]) {
    for (const id of zone) {
      const t = thresholdVec(state.cards[id].name)
      for (let i = 0; i < 4; i++) if (t[i] > demand[i]) demand[i] = t[i]
    }
  }
  let fit = 0
  for (let i = 0; i < 4; i++) fit += Math.min(aff[ELEMENTS[i]], demand[i])
  return fit
}

/** a card's thresholds in ELEMENTS order — card data is static, so cache it per name */
const thresholdVecCache = new Map<string, number[]>()
function thresholdVec(name: string): number[] {
  let v = thresholdVecCache.get(name)
  if (!v) {
    const t = getCard(name).thresholds
    v = ELEMENTS.map((e) => t[e] ?? 0)
    thresholdVecCache.set(name, v)
  }
  return v
}

/** the worth of a single non-avatar unit (from the controller's perspective, always positive). */
export function unitValue(state: GameState, u: UnitState, w: EvalWeights): number {
  if (isBlanked(u)) return w.unitCost // a blanked body is just a spent card
  const kw = effKeywords(state, u)
  // FULL defence, not remaining: non-lethal damage heals every turn, so a damaged-but-alive minion is
  // worth its full stats. (A dead minion is already off the board — this only sees survivors.)
  let v = w.unitStat * (effAttack(state, u) + effDefence(state, u))
  v += w.unitCost * (getCard(u.name).cost ?? 0)
  if (hasSupportAbility(u.name)) v += w.supportAbility
  if (kw.airborne) v += w.kwAirborne
  if (kw.ranged) v += w.kwRanged
  if (kw.lethal) v += w.kwLethal
  if (kw.stealth) v += w.kwStealth
  if (kw.ward || u.ward) v += w.kwWard
  if (kw.spellcaster) v += w.kwSpellcaster
  if (kw.immobile) v += w.kwImmobile // negative
  if (u.tapped) v -= w.tappedPenalty
  // derived disables count too (Bound Spirit away from an allied Spellcaster, [X]bound off its
  // terrain, Basilisk-style neighbours) — not just the raw flag a few effects set
  if (u.silenced || isDisabled(state, u)) v -= w.disabledPenalty
  // summoning-sick: entered this turn and can't attack yet
  if (u.enteredTurn === state.turn) v -= w.summonSickPenalty
  return v
}

/** Convex life utility: linear at high life, quadratically penalised below `lowLifeThreshold`, so the
 *  marginal value of an HP RISES as life falls (life matters more when low — for both avatars). */
function lifeUtility(hp: number, w: EvalWeights): number {
  const below = Math.max(0, w.lowLifeThreshold - hp)
  return w.avatarLifePerHp * hp - w.lowLifeQuadratic * below * below
}

/** true if a friendly non-avatar unit shares the avatar's square (can defend a strike on it). */
function avatarDefended(state: GameState, player: PlayerId, avatar: UnitState): boolean {
  return boardUnits(state, player).some((u) => u.x === avatar.x && u.y === avatar.y && u.region === avatar.region)
}

const isInterrogator = (av: UnitState): boolean => av.name === 'Interrogator'
/** "caster" Avatars → the key of the threshold-gated ability their Tap should be saved for (see casterEarlyTap) */
const CASTER_AVATARS: Record<string, string> = { 'Frost Mage': 'encase', 'Lavamancer': 'rift' }

/** Can a Pathfinder-style avatar fire its blaze ability right now? — untapped, a site left in its atlas,
 *  and an orthogonally-adjacent square (Magellan-wrapped, as the ability itself computes) that is a bare
 *  void or a rubble it can build over. Mirrors pathfinder.ts's own spot-finding, so the eval's "you could
 *  have blazed" matches exactly when the move generator actually offers the blaze. */
function canPathfinderBlaze(state: GameState, me: PlayerId, avatar: UnitState): boolean {
  if (getScript(avatar.name)?.noStandardSiteAction !== true) return false
  if (avatar.tapped || state.players[me].atlas.length === 0) return false
  return orthAdjacentWrapped(state, avatar.x, avatar.y).some((s) => {
    const site = siteAt(state, s.x, s.y)
    return !site || site.isRubble
  })
}

/** true if the player holds at least one Site in hand (a site the avatar could establish this turn). */
function hasSiteInHand(state: GameState, player: PlayerId): boolean {
  return state.players[player].hand.some((id) => getCard(state.cards[id].name).type === 'Site')
}

/** Auras that damage / destroy whatever occupies the SITES they cover (as opposed to buffs, or walls
 *  that only harm crossers). You want these over the OPPONENT's sites, never your own — so they're
 *  valued by coverage (enemy things under them − mine), not by who controls them. */
const HARMFUL_AREA_AURAS = new Set([
  'Wildfire', 'Thunderstorm', 'The Black Plague', 'The Great Famine', 'The Great Drowning of Men',
  'Year of the Blaze', "Castle's Ablaze!", "Hamlet's Ablaze!", 'Salt the Earth', 'Cursed Iron',
])

/** net "enemy − mine" things (sites + units) sitting under a harmful area aura's squares. Positive →
 *  it's hurting the foe (good for me); negative → it's parked on my own terrain (bad). */
function harmfulAuraCoverage(state: GameState, r: { squares: { x: number; y: number }[] }, me: PlayerId, foe: PlayerId): number {
  let net = 0
  for (const sq of r.squares) {
    for (const s of Object.values(state.sites)) {
      if (s.x === sq.x && s.y === sq.y && !s.isRubble) net += s.controller === me ? -1 : s.controller === foe ? 1 : 0
    }
    for (const u of Object.values(state.units)) {
      if (u.carriedBy || u.x !== sq.x || u.y !== sq.y) continue
      net += u.controller === me ? -1 : u.controller === foe ? 1 : 0
    }
  }
  return net
}

/** net "mine − foe's" mana-providing sites under a mana aura's squares (the boost goes to each site's
 *  controller, mirroring turn.ts: rubble, noMana and artifact-disabled sites provide nothing). */
function auraManaCoverage(state: GameState, r: { squares: { x: number; y: number }[] }, me: PlayerId, foe: PlayerId): number {
  let net = 0
  for (const s of Object.values(state.sites)) {
    if (s.isRubble || getScript(s.name)?.noMana || siteDisabledByArtifact(state, s)) continue
    if (!r.squares.some((sq) => sq.x === s.x && sq.y === s.y)) continue
    net += s.controller === me ? 1 : s.controller === foe ? -1 : 0
  }
  return net
}

/** The Avatar's conduct on MY turn `turn` (my latest turn — see lastOwnTurn): its one Tap each turn belongs on developing — a site played or drawn — while developing.
 *
 *  - `avatarIdle` (< 6 sites): the Tap went unused (still untapped), OR it was spent on Move & Attack
 *    (flow.avatarRoamed) while there was a site to play or draw — a site play lost either way.
 *  - `avatarWander` (< 6 sites, something to develop): on top, it ROAMED — moved or attacked (tapped), or
 *    cast/used an ability and still hasn't developed (untapped). Scaled by how badly it should be
 *    developing instead: a WEAK Avatar (power ≤ 1, or a caster Avatar) 2×; a strong one 1× under 4
 *    sites, 0.5× at 4–5.
 *  - `avatarTapWaste` (≤ 6 sites): the Tap spent on a non-site ability (Sorcerer's "Draw a spell", …):
 *    heavy under 5 sites, moderate at 5, slight at 6. Below 4 the move generator bans it outright.
 *  - `casterEarlyTap` (caster Avatars, any site count): any non-site Tap before the ability's threshold.
 *  - Pathfinders (noStandardSiteAction) develop by blazing instead: `pathfinderIdle` while it could blaze
 *    but hasn't, or when it roamed instead; `pathfinderWander` on top when it roamed or acted. */
function avatarDisciplineTerms(state: GameState, me: PlayerId, turn: number, w: EvalWeights, terms: Record<string, number>): void {
  const myAv = avatarOf(state, me)
  if (!myAv) return
  const mySites = Object.values(state.sites).filter((s) => s.controller === me && !s.isRubble).length
  const roamed = state.flow?.avatarRoamed?.[me] === turn // spent its Tap on Move & Attack
  const acted = myAv.interactedTurn === turn // attacked, cast, or used an ability
  const tapAbility = state.flow?.avatarTapAbility?.[me] === turn
  const script = getScript(myAv.name)

  if (script?.noStandardSiteAction === true) {
    const blazeable = state.players[me].atlas.length > 0
    if (canPathfinderBlaze(state, me, myAv) || (roamed && blazeable)) terms.pathfinderIdle = -w.pathfinderIdle
    if ((roamed && blazeable) || (canPathfinderBlaze(state, me, myAv) && acted)) terms.pathfinderWander = -w.avatarWander
    return
  }

  if (mySites < 6) {
    const canDevelop = state.players[me].atlas.length > 0 || hasSiteInHand(state, me)
    if (!myAv.tapped || (roamed && canDevelop)) terms.avatarIdle = -w.avatarIdle
    if (canDevelop && (roamed || (!myAv.tapped && acted))) {
      const weak = effAttack(state, myAv) <= 1 || !!CASTER_AVATARS[myAv.name]
      const mult = weak ? 2 : mySites < 4 ? 1 : 0.5
      terms.avatarWander = -w.avatarWander * mult
    }
  }

  if (mySites <= 6 && tapAbility) {
    const mult = mySites < 5 ? 1 : mySites < 6 ? 0.5 : 0.2 // heavy < 5, moderate at 5, slight at 6
    terms.avatarTapWaste = -w.avatarTapWaste * mult
  }

  // "caster" Avatars (Frost Mage, Lavamancer): power 1, their strength a non-Tap ability behind an
  // elemental threshold — until that's met, any non-site Tap (move, attack, Tap ability) costs extra
  const casterKey = CASTER_AVATARS[myAv.name]
  const need = casterKey ? script?.abilities?.find((a) => a.key === casterKey)?.threshold : undefined
  if (need && (roamed || tapAbility)) {
    const have = affinity(state, me)
    if ((['air', 'earth', 'fire', 'water'] as const).some((el) => (need[el] ?? 0) > have[el])) terms.casterEarlyTap = -w.casterEarlyTap
  }
}

/** my latest turn: the current one, or — while the opponent plays — the one just before it */
export function lastOwnTurn(state: GameState, me: PlayerId): number {
  return state.activePlayer === me ? state.turn : state.turn - 1
}

/** My Avatar's conduct on my latest turn, as evaluate scores it. The search adds it at a leaf whose
 *  rolled-forward state has moved past the turn being decided (early game: several turns ahead), where
 *  evaluate itself would judge a later, played-out turn instead. */
export function avatarConduct(state: GameState, me: PlayerId, w: EvalWeights = DEFAULT_WEIGHTS): number {
  const terms: Record<string, number> = {}
  avatarDisciplineTerms(state, me, lastOwnTurn(state, me), w, terms)
  let total = 0
  for (const k in terms) total += terms[k]
  return total
}

export interface EvalBreakdown {
  total: number
  terms: Record<string, number>
}

/** the same computation as `evaluate`, but returns a per-feature breakdown for tuning/inspection. */
export function explainEval(state: GameState, me: PlayerId, w: EvalWeights = DEFAULT_WEIGHTS): EvalBreakdown {
  memoState = state
  try {
    return withFrozenState(state, () => explainEvalRaw(state, me, w))
  } finally {
    memoState = null
    reachMemo.clear(); attackMemo.clear(); unitsMemo[0] = null; unitsMemo[1] = null
  }
}

function explainEvalRaw(state: GameState, me: PlayerId, w: EvalWeights): EvalBreakdown {
  const foe = opponent(me)
  const terms: Record<string, number> = {}

  if (state.winner !== null) {
    terms.terminal = state.winner === me ? w.win : -w.win
    return { total: terms.terminal, terms }
  }

  const myAv = avatarOf(state, me)
  const foeAv = avatarOf(state, foe)
  const foeIsInterrogator = isInterrogator(foeAv)
  const iAmInterrogator = isInterrogator(myAv)

  // ── life / win-proximity (NONLINEAR: an HP is worth more when low, for both avatars) ──
  terms.avatarLife = lifeUtility(myAv.life ?? 0, w) - lifeUtility(foeAv.life ?? 0, w)
  // DEALING DAMAGE is the driver — reward every point the foe is below its starting life (on top of the
  // differential). This is what pushes the bot to the face and to raze sites (razing = foe life loss).
  terms.foeLifePressure = w.foeLifePressure * Math.max(0, (getCard(foeAv.name).life ?? 20) - (foeAv.life ?? 0))
  terms.myAvatarExposed = -w.myAvatarExposed * reachingPower(state, foe, myAv)
  terms.foeAvatarThreatened = w.foeAvatarThreatened * reachingPower(state, me, foeAv)
  // Interrogator: striking the enemy avatar taxes them 3 life OR draws me a spell — so avatar
  // aggression is a genuine goal for this pilot (the search also sees it via the mechanic).
  if (iAmInterrogator) {
    terms.interrogatorAggression = w.interrogatorAggression * reachingPower(state, me, foeAv) // in-range reward
    // approach gradient — pull my nearest unit toward the foe avatar so it MARCHES into strike range,
    // unless the foe is already at death's door (then chaseDeathsDoor below owns the pull).
    if (!foeAv.deathsDoor) terms.interrogatorChase = -w.interrogatorChase * nearestUnitDistance(state, me, foeAv)
  }
  // NOTE: for other pilots, closing on the enemy avatar is NOT a general goal — dealing damage is,
  // and razing an undefended site (which drains the foe's life) is often the better route.

  // ── avatar undefended (no co-located defender) — always a small penalty, larger vs an Interrogator
  //    (an unblocked strike taxes you) and at death's door (a single strike ends it). ──
  if (!avatarDefended(state, me, myAv)) {
    terms.avatarUndefended = -(w.avatarUndefended + (foeIsInterrogator ? w.avatarUndefendedVsInterrogator : 0) + (myAv.deathsDoor ? w.avatarUndefendedDeathsDoor : 0))
  }

  // ── death's door: an avatar at 0 life dies only to real DAMAGE on a later turn. Life is floored
  // at 0, so without an explicit pull the bot never hunts the finisher (nor flees its own). ──
  if (foeAv.deathsDoor) {
    terms.foeDeathsDoor = w.foeDeathsDoor // a near-won position
    terms.chaseDeathsDoor = -w.chaseDeathsDoor * nearestUnitDistance(state, me, foeAv) // close in for the kill
  }
  if (myAv.deathsDoor) {
    terms.myDeathsDoor = -w.myDeathsDoor
    terms.fleeDeathsDoor = w.fleeDeathsDoor * nearestUnitDistance(state, foe, myAv) // keep enemies at bay
  }

  // ── material ── enemy minions count `foeUnitFactor`× (killing them is worth more; they threaten more)
  let mat = 0
  for (const u of boardUnits(state, me)) mat += unitValue(state, u, w)
  for (const u of boardUnits(state, foe)) mat -= w.foeUnitFactor * unitValue(state, u, w)
  terms.material = mat

  // ── auras in play, valued by mana cost (permanents, like units). A harmful AREA aura is valued by
  //    whose sites/units it covers (you want it on the opponent's terrain, never your own); every other
  //    aura (buffs, defensive walls) is the controller's asset. A MANA aura (Abundance, Sow the Earth)
  //    boosts whoever controls each covered site, so it's valued by that extra income (mine − foe's),
  //    not by who cast it — Abundance over the opponent's sites is a gift to them. ──
  let aura = 0
  for (const r of Object.values(state.auras)) {
    const cost = getCard(r.name).cost ?? 0
    const extraMana = getScript(r.name)?.auraSiteExtraMana
    if (extraMana) {
      aura += w.siteMana * extraMana * auraManaCoverage(state, r, me, foe)
    } else if (HARMFUL_AREA_AURAS.has(r.name)) {
      aura += w.auraCost * cost * harmfulAuraCoverage(state, r, me, foe)
    } else {
      aura += (r.controller === me ? 1 : r.controller === foe ? -1 : 0) * w.auraCost * cost
    }
  }
  terms.auraValue = aura

  // ── artifacts: a MONUMENT (stationary) scores to its controller; a CARRIABLE artifact scores only
  //    while CARRIED — positive if MY unit holds it (even a foe's), negative if an ENEMY unit holds it
  //    (even mine); uncarried carriables are inert (0). ──
  let art = 0
  for (const a of Object.values(state.artifacts)) {
    const def = getCard(a.name)
    const cost = def.cost ?? 0
    if (def.subtypes?.includes('Monument')) {
      art += (a.conjuredBy === me ? 1 : a.conjuredBy === foe ? -1 : 0) * w.artifactMonument * cost
    } else if (a.carriedBy) {
      const carrier = state.units[a.carriedBy]
      if (carrier) art += (carrier.controller === me ? 1 : -1) * w.artifactCarried * cost
    }
  }
  terms.artifactValue = art

  // ── sites / board ── diminishing returns + soft cap: playing a 7th site is not prized, the 5th–6th
  //    are worth half. Keeps the bot from over-extending on sites instead of dealing damage.
  const mySites = Object.values(state.sites).filter((s) => s.controller === me && !s.isRubble).length
  const foeSites = Object.values(state.sites).filter((s) => s.controller === foe && !s.isRubble).length
  terms.siteMana = siteWorth(mySites, w) - siteWorth(foeSites, w)
  terms.thresholdFit = w.thresholdFit * thresholdFit(state, me)

  // the avatar's conduct on my latest turn (this one, or the one just ended while the opponent plays)
  avatarDisciplineTerms(state, me, lastOwnTurn(state, me), w, terms)
  terms.exposedSite = -w.exposedSite * predictedSiteLoss(state, me) // my sites the foe can raze (life + mana)
  terms.foeExposedSite = w.foeExposedSite * predictedSiteLoss(state, foe) // enemy sites I can raze

  // ── HOME TERRITORY: the 6 squares nearest your avatar — columns b–d (x 1–3), your two back rows.
  //    Fill your home before expanding; keep the enemy out of it; and around a Harbinger, respect the
  //    portent slots (plant on YOURS, never on the enemy's). ──
  const homeRows = me === 0 ? [0, 1] : [2, 3]
  const inHome = (x: number, y: number) => x >= 1 && x <= 3 && homeRows.includes(y)
  const enemyHarb = (state.flow?.harbinger?.[foe] ?? []) as { x: number; y: number }[]
  const myHarb = (state.flow?.harbinger?.[me] ?? []) as { x: number; y: number }[]
  const isEnemyHarbSlot = (x: number, y: number) => enemyHarb.some((s) => s.x === x && s.y === y)
  const isMyHarbSlot = (x: number, y: number) => myHarb.some((s) => s.x === x && s.y === y)

  let homeIntruders = 0, myOnEnemyHarb = 0, myOnMyHarb = 0, mySitesOutsideHome = 0
  for (const s of Object.values(state.sites)) {
    if (s.isRubble) continue
    if (s.controller === foe && inHome(s.x, s.y)) homeIntruders++ // enemy squatting in my home
    if (s.controller === me) {
      if (isEnemyHarbSlot(s.x, s.y)) myOnEnemyHarb++ // I planted on the enemy's portent (blocks nothing useful)
      if (isMyHarbSlot(s.x, s.y)) myOnMyHarb++        // I planted on my OWN portent — good
      if (!inHome(s.x, s.y)) mySitesOutsideHome++
    }
  }
  terms.homeIntruded = -w.homeIntruded * homeIntruders            // SEVERE — an enemy site inside my home
  terms.harbingerEnemySlot = -w.harbingerEnemySlot * myOnEnemyHarb // HEAVY — wasting a site on the enemy's slot
  terms.harbingerOwnSlot = w.harbingerOwnSlot * myOnMyHarb         // prized — developing onto my own portents

  // ── my face-down traps, still unsprung: a threat kept in reserve. A small bonus each, so a spring has to
  //    win more than that — the bot no longer springs a trap for a trivial gain. ──
  const myTraps = Object.values(state.sites).filter((s) => s.trap && s.owner === me && s.controller === me).length
  if (myTraps) terms.trapUnsprung = w.trapUnsprung * myTraps

  // ── warded sites: a Ward on my site shields it from the foe's next targeted spell/ability; one on an
  //    enemy site shields it from mine. Modest, and worth more on a BORDER site (orthogonally next to a
  //    site of the other player) — the front line is where targeted site removal lands. ──
  let wards = 0
  for (const s of Object.values(state.sites)) {
    if (!s.ward || s.isRubble || s.controller === null) continue
    const other = s.controller === me ? foe : me
    const border = orthAdjacentWrapped(state, s.x, s.y).some((q) => siteAt(state, q.x, q.y)?.controller === other)
    wards += (s.controller === me ? 1 : -1) * (w.siteWard + (border ? w.siteWardBorder : 0))
  }
  if (wards) terms.siteWard = wards

  // premature expansion: a NON-Pathfinder holding sites OUTSIDE home while its home still has fillable
  // voids. A home square holding ANY site (mine, the foe's, rubble) is full. A void counts only if I could
  // actually play a site there now (borders a site I control): one I can't reach doesn't make building
  // elsewhere "premature". Nor does an ENEMY harbinger slot (I shouldn't plant there anyway).
  if (mySitesOutsideHome > 0 && getScript(myAv.name)?.noStandardSiteAction !== true) {
    let fillableHomeVoids = 0
    let legal: { x: number; y: number }[] | undefined
    // a void under an enemy Realm-Eater isn't fillable either (the site would just be eaten) — when that's
    // the only one left, building outside home is the right call, not "premature"
    for (const x of [1, 2, 3]) for (const y of homeRows) {
      if (siteAt(state, x, y) || isEnemyHarbSlot(x, y) || underEnemySiteEater(state, me, x, y)) continue
      legal = legal ?? baseSiteSquares(state, me)
      if (legal.some((s) => s.x === x && s.y === y)) fillableHomeVoids++
    }
    if (fillableHomeVoids > 0) terms.homePremature = -w.homePremature * mySitesOutsideHome
  }

  // ── economy / cards ──
  // A SITE in hand is an inert mana source, not a flexible 3-HP resource — its worth is realised by
  // PLAYING it (siteMana/siteControl), not by holding it. Counting it as a full card creates a hoarding
  // trap: holding a site (30) beats playing it (+45 board − 30 lost hand = +15 net), so the bot never
  // develops its mana, never casts, never defends. Count only SPELLS in my (known) hand.
  // Each spell: a small flat worth plus a little per point of mana cost and threshold, so a big card
  // isn't thrown away like a cheap one — kept far below what casting it is worth.
  let myHand = 0
  for (const id of state.players[me].hand) {
    const name = state.cards[id].name
    const card = getCard(name)
    if (card.type === 'Site') continue
    myHand += card.cost === null || card.cost === undefined ? w.myHandXCost // an X spell: a flat worth
      : w.myHand + w.myHandPerPoint * (card.cost + thresholdVec(name).reduce((a, b) => a + b, 0))
  }
  terms.myHand = myHand
  terms.foeHand = w.foeHand * state.players[foe].hand.length // foe's hand is hidden → all cards unknown
  terms.cemeteryPlayable = w.cemeteryPlayable * cemeteryActivations(state, me).length
  // my collection (the foe's is hidden): a small worth per copy left, so a fetch has to pay for itself
  const myCollection = Object.values(state.players[me].collection ?? {}).reduce((a, b) => a + b, 0)
  if (myCollection) terms.myCollection = w.myCollection * myCollection
  const draws = state.players[me].spellbook.length + state.players[me].atlas.length
  terms.deckoutRisk = -w.deckoutRisk * Math.max(0, 5 - draws)

  let total = 0
  for (const k in terms) total += terms[k]
  return { total, terms }
}

/** Static evaluation of `state` from `me`'s perspective. Higher is better for `me`. */
export function evaluate(state: GameState, me: PlayerId, w: EvalWeights = DEFAULT_WEIGHTS): number {
  return explainEval(state, me, w).total
}
