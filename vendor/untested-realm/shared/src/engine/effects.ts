// Effect primitives shared by engine flows and card scripts, plus the
// prompt/continuation machinery that lets effects pause for player decisions.

import { getCard, getKeywords, findCard } from '../cards/db'
import { tokenArtFor } from '../cards/tokenArt'
import { getScript, type DamageSource, type EffectAPI, type TargetRef, type TargetSpec, type TeleportOpts } from '../cards/scripts/registry'
import { cloneState } from './clone'
import type { GameState, PlayerId, Region, UnitState, SiteState, AuraState, Prompt, DeckName } from './types'
import { isLocation } from './action-shape'
import { avatarOf, siteAt, unitsAt, edgesConnected, aura2x2Squares, occupiedSquares, inBounds, GRID_W, GRID_H, squareLabel, nearbySquaresW, orthAdjacentWrapped } from './grid'
import { abilitiesOff, affinity, effAttack, effDefence, effKeywords, canExistIn, hasRegionKeyword, siteSilenced, siteDisabled, artifactSilenced, artScript, isEvilUnit, isEvilUnitIntrinsic, isDisabled, isUnmodifiable, summonRegion, auraCanOccupy, cantHaveMark, silenceImmune, footprintAllTerrain, terrainAt, buildStaticGrantIndex, isVoidAt, protectedFromSites, artifactController, artifactActor, protectedFromNonUnits, notePermafrostHolds, notePermafrostHold, pruneHibernalFreezes } from './statics'
import { siteEntryAllowed, multiSquareDestSquares, oversizedTeleportPlacements } from './movement' // runtime-only use (teleport closure); import cycle is safe
import { awardAchievement } from './achievements.catalog' // types-only module → no cycle
import { noteAddedToEnd, noteSeenAtEnd, carryKnownTopIntoHand } from './knowledge'

export function newId(state: GameState, prefix: string): string {
  return `${prefix}${state.nextId++}`
}

export function pushLog(state: GameState, player: PlayerId | null, msg: string): void {
  state.log.push({ turn: state.turn, player, msg })
}

export function opponent(p: PlayerId): PlayerId {
  return (1 - p) as PlayerId
}

// ---- area-damage reveal (a numbered grid shown to BOTH players after a multi-location
//      damage spell resolves, then fades). Accumulated in state.flow.areaReveal so it syncs
//      to both seats via the view; the client animates it when `seq` changes. ----
/** Start a fresh capture for the current cast/ability (clears cells, keeps element). Called
 *  at the top of castSpell / activateAbility so cross-action damage never leaks in. */
export function beginAreaReveal(state: GameState, element?: string, name?: string, casterId?: string, spell?: boolean): void {
  state.flow = state.flow ?? {}
  const prev = state.flow.areaReveal
  state.flow.areaReveal = {
    cells: [], redSites: [], element: element ?? 'none',
    name: name ?? '', casterId: casterId ?? '', spell: !!spell, ability: false, shoots: false, seq: prev?.seq ?? 0, open: true,
    // for the client's cast panel: the card behind the reveal (`name` may later become a caption such
    // as "<card> shoots!") and the log lines written while it resolved ("what happened")
    card: name ?? '', logStart: state.log.length, lines: [],
    // which capture this is (settleUnitDamage only writes into one opened by the action it settles); a flow
    // counter, never derived from `prev`, so an idle trigger restoring an older reveal can't move it backwards
    opened: (state.flow.revOpenedSeq = (state.flow.revOpenedSeq ?? 0) + 1),
  }
}
/** copy the log lines written since the reveal opened into it (called whenever its seq is bumped) */
function syncRevealLines(state: GameState, rev: any): void {
  if (typeof rev.logStart !== 'number') return
  rev.lines = state.log.slice(rev.logStart, rev.logStart + 8).map((e) => e.msg)
}
/** Mark the open reveal as a projectile "shot" (fired by fireVolley/firePerSquare/firstProjectileImpact
 *  or the built-in Ranged). Only changes the ABILITY caption ("<card> shoots!"); ignored for spells. */
export function markRevealShoots(state: GameState): void {
  const rev = state.flow?.areaReveal
  if (rev && rev.open) rev.shoots = true
}
/** Record damaged squares for the reveal (printed cells from applyGrid, or projectile hits).
 *  Bumps `seq` so the client detects a new reveal once damage actually lands. */
export function recordAreaReveal(state: GameState, cells: { x: number; y: number; dmg: number }[], element?: string): void {
  const rev = state.flow?.areaReveal
  if (!rev || !rev.open || !cells.length) return
  dropPlaceholderSite(rev)
  for (const c of cells) rev.cells.push({ x: c.x, y: c.y, dmg: c.dmg })
  if (element && rev.element === 'none') rev.element = element
  syncRevealLines(state, rev)
  rev.seq++
}
/** Record the sites a single-target spell AFFECTS (a targeted unit's/artifact's site, or a
 *  targeted site). The client glows them red and captions them with the spell name. Bumps
 *  `seq` so the reveal fires. (Area-damage spells target squares, not units, so they never
 *  populate this — the two reveal styles stay mutually exclusive.) */
export function recordAffectedSites(state: GameState, sites: { x: number; y: number }[]): void {
  const rev = state.flow?.areaReveal
  if (!rev || !rev.open || !sites.length) return
  dropPlaceholderSite(rev)
  for (const s of sites) if (!rev.redSites.some((r: { x: number; y: number }) => r.x === s.x && r.y === s.y)) rev.redSites.push({ x: s.x, y: s.y })
  syncRevealLines(state, rev)
  rev.seq++
}
/** A unit's/artifact's mutable "was I affected?" signature: position, region, tapped, damage,
 *  life, controller, name (transforms), silence/ward/stealth/death's-door, carrier, and modifier
 *  count (buffs/debuffs). Any change means a spell touched it. */
function realmSig(e: any): string {
  return [
    e.x, e.y, e.region ?? '', e.tapped ? 1 : 0, e.damage ?? 0, e.life ?? '', e.controller,
    e.name, e.silenced ? 1 : 0, e.ward ? 1 : 0, e.stealth ? 1 : 0, e.deathsDoor ? 1 : 0,
    e.flipped ? 1 : 0, e.carriedBy ?? '', e.conjuredBy ?? '', (e.modifiers?.length ?? 0),
    (e.carrying?.length ?? 0), (e.carryingUnits?.length ?? 0),
  ].join('|')
}
export interface RealmSnapshot { sigs: Map<string, string>; pos: Map<string, { x: number; y: number }> }
/** Snapshot every unit + artifact before a spell resolves, for the "what did it touch" diff. */
export function snapshotRealm(state: GameState): RealmSnapshot {
  const sigs = new Map<string, string>()
  const pos = new Map<string, { x: number; y: number }>()
  for (const u of Object.values(state.units)) { sigs.set(u.id, realmSig(u)); pos.set(u.id, { x: u.x, y: u.y }) }
  for (const a of Object.values(state.artifacts)) { sigs.set(a.id, realmSig(a)); pos.set(a.id, { x: a.x, y: a.y }) }
  return { sigs, pos }
}
/** Glow the site of every unit/artifact that a spell CHANGED (buffs, taps, transforms, moves…)
 *  REMOVED (killed / banished / bounced), or NEWLY CREATED (a summoned token / conjured artifact —
 *  Border Militia's Foot Soldiers glow at the sites they appear). Covers effects with no explicit
 *  target and no damage (Witching Hour buffs, summons). */
export function recordTouchedSites(state: GameState, snap: RealmSnapshot): void {
  const affected: { x: number; y: number }[] = []
  for (const [id, sig] of snap.sigs) {
    const ent = state.units[id] ?? state.artifacts[id]
    if (!ent) { const p = snap.pos.get(id); if (p) affected.push(p) } // removed → its last site
    else if (realmSig(ent) !== sig) affected.push({ x: ent.x, y: ent.y }) // changed → current site
  }
  // NEW entities the spell created (summons / conjures) — glow where they landed
  for (const u of Object.values(state.units)) if (!u.isAvatar && !snap.sigs.has(u.id)) affected.push({ x: u.x, y: u.y })
  for (const a of Object.values(state.artifacts)) if (!snap.sigs.has(a.id)) affected.push({ x: a.x, y: a.y })
  if (affected.length) recordAffectedSites(state, affected)
}
/** A whole-realm signature used to decide whether a triggered ability (e.g. an end-of-turn trigger)
 *  ACTUALLY did anything — so an idle trigger doesn't flash an animation every turn. Covers every
 *  observable change: units + artifacts (via realmSig), site control/state, aura control/footprint,
 *  each player's mana + zone sizes, and the log/prompt lengths (a logged or interactive effect). */
export function turnFingerprint(state: GameState): string {
  const parts: string[] = [`L${state.log.length}`, `P${state.prompts.length}`]
  for (const u of Object.values(state.units)) parts.push(`u${u.id}:${realmSig(u)}`)
  for (const a of Object.values(state.artifacts)) parts.push(`a${a.id}:${realmSig(a)}`)
  for (const s of Object.values(state.sites)) parts.push(`s${s.id}:${s.controller}/${s.isRubble ? 1 : 0}/${s.flooded ? 1 : 0}/${s.ward ? 1 : 0}/${s.tapped ? 1 : 0}/${s.name}`)
  for (const r of Object.values(state.auras)) parts.push(`r${r.id}:${r.controller}/${r.squares?.length ?? 0}/${r.name}`)
  for (const p of state.players) parts.push(`p${p.id}:${p.mana}/${p.hand.length}/${p.spellbook.length}/${p.atlas.length}/${p.cemetery.length}/${p.banished.length}/${p.established ? 1 : 0}`)
  return parts.join('|')
}
/** Always fire the cast reveal for a magic — bump seq once at the end so the golden caster + spell
 *  name show even when the spell touched no unit/site/artifact (a card draw, a mana spell…). */
export function sealSpellReveal(state: GameState): void {
  const rev = state.flow?.areaReveal
  if (rev && rev.open && rev.spell) { syncRevealLines(state, rev); rev.seq++ }
}
/** Seal the already-open reveal for an ACTIVATED ability so it animates like a spell cast: golden
 *  caster + the given writing + a site glow. Preserves any damage grid / affected sites the effect
 *  recorded; if it touched nothing, the caster's OWN site is lit so there's always a site animation. */
export function sealAbilityReveal(state: GameState, name?: string): void {
  const rev = state.flow?.areaReveal
  if (!rev || !rev.open) return
  rev.ability = true
  if (name) rev.name = name
  if (!rev.cells.length && !rev.redSites.length) {
    const src = state.units[rev.casterId] ?? state.artifacts[rev.casterId] ?? state.sites[rev.casterId]
    if (src && typeof src.x === 'number') { rev.redSites.push({ x: src.x, y: src.y }); rev.placeholder = true }
  }
  syncRevealLines(state, rev)
  rev.seq++
}
/** An ability sealed before it touched anything (Balor's gaze waits on a direction prompt) lit its own
 *  site as a stand-in; once its effect really lands, that stand-in glow goes — it wasn't hit. */
function dropPlaceholderSite(rev: any): void {
  if (!rev.placeholder) return
  rev.redSites = []
  rev.placeholder = false
}
/** Open + seal a one-shot ability reveal in a single call (for actions with no pre-opened capture,
 *  e.g. the avatar playing/drawing a site). Lights `site` (or the caster's own square) and writes `text`. */
export function revealAbility(state: GameState, casterId: string, text: string, site?: { x: number; y: number }): void {
  beginAreaReveal(state, undefined, text, casterId, false)
  const rev = state.flow?.areaReveal
  if (!rev) return
  rev.ability = true
  const src = state.units[casterId] ?? state.artifacts[casterId] ?? state.sites[casterId]
  const at = site ?? (src && typeof src.x === 'number' ? { x: src.x, y: src.y } : null)
  if (at) recordAffectedSites(state, [at])
  else { syncRevealLines(state, rev); rev.seq++ }
}

// ---- battle reveal (a two-sided panel shown to BOTH players after a battle resolves, then
//      fades). Battles are ASYNC (defend / allocate-damage prompts), so we stash a snapshot in
//      flow.pendingBattle at declare-time and finalise it at fireAfterAttack. ----
/** Snapshot the realm + battle site + log position when an attack is declared. Serializable
 *  (plain object) so it survives the defend/allocate prompts. */
export function beginBattleCapture(state: GameState, attacker: UnitState, loc: { x: number; y: number }, targetId?: string): void {
  state.flow = state.flow ?? {}
  const site = Object.values(state.sites).find((s) => s.x === loc.x && s.y === loc.y && !s.isRubble)
  const before: Record<string, { sig: string; damage: number; life: number; controller: PlayerId; name: string }> = {}
  for (const u of Object.values(state.units)) {
    before[u.id] = { sig: realmSig(u), damage: u.damage ?? 0, life: u.life ?? 0, controller: u.controller, name: u.name }
  }
  state.flow.pendingBattle = { attackerId: attacker.id, attackerPlayer: attacker.controller, targetId, site: site?.name ?? '', logMark: state.log.length, before }
}
/** Finalise the battle reveal: every unit that took damage / died / was otherwise affected,
 *  split into the attacker side and the defender side, plus every log line the battle emitted.
 *  The attacker is always shown. Clears pendingBattle. */
export function finishBattleCapture(state: GameState): void {
  const pb = state.flow?.pendingBattle
  if (!pb) return
  // The battle isn't over while a mid-battle prompt is still open (a damage-prevention ordering prompt,
  // a Royal Bodyguard redirect, a Stitched Abomination part pick…). DEFER the reveal — leave pendingBattle
  // intact and let the applyAction boundary finalise it once the prompt queue drains, so the "Battle of X"
  // panel appears only after the battle truly ends and its snapshot reflects the final board.
  if (state.prompts.length > 0) return
  state.flow.pendingBattle = undefined
  type Entry = { name: string; died: boolean; dmg: number }
  const attackers: Entry[] = []
  const defenders: Entry[] = []
  for (const id of Object.keys(pb.before)) {
    const b = pb.before[id]
    const side = b.controller === pb.attackerPlayer ? attackers : defenders
    const u = state.units[id]
    if (!u) { side.push({ name: b.name, died: true, dmg: 0 }); continue } // died / left
    if (realmSig(u) === b.sig && id !== pb.attackerId && id !== pb.targetId) continue // untouched — but always show the attacker AND the attacked target (even if fully prevented)
    const dmg = u.isAvatar ? Math.max(0, b.life - (u.life ?? 0)) : Math.max(0, (u.damage ?? 0) - b.damage)
    side.push({ name: u.name, died: false, dmg })
  }
  const prev = state.flow.battleReveal
  state.flow.battleReveal = {
    seq: (prev?.seq ?? 0) + 1,
    site: pb.site,
    attackers, defenders,
    logs: state.log.slice(pb.logMark).map((e) => e.msg),
  }
}

// ---- kill credit (rulebook): who gets credit for a kill, priority 1 (strike / ability damage)
//      > 2 (a Magic the unit cast) > 3 (an activated/triggered ability). Priority 1 is tracked
//      per-victim in flow.damageCredit (see dealDamageToUnit); priorities 2 & 3 are an AMBIENT
//      context set around a magic's / ability's resolution. Only UNITS get credit. ----
export interface ActionCredit { priority: number; unitIds: string[] }
/** Set the ambient action-credit (priority 2 for a magic, 3 for an ability) for the duration of
 *  that action; returns the previous value to restore afterwards. Empty unit set → keep the outer
 *  context (a spell cast by an artifact, a site ability… no unit to credit at this level). */
export function setActionCredit(state: GameState, priority: number, unitIds: string[]): ActionCredit | null {
  state.flow = state.flow ?? {}
  const prev: ActionCredit | null = state.flow.actionCredit ?? null
  const ids = unitIds.filter((id) => state.units[id])
  if (ids.length) state.flow.actionCredit = { priority, unitIds: ids }
  return prev
}
export function restoreActionCredit(state: GameState, prev: ActionCredit | null): void {
  state.flow = state.flow ?? {}
  state.flow.actionCredit = prev ?? undefined
}
/** "X" | "X and Y" | "X, Y and Z" */
export function joinNames(names: string[]): string {
  const u = [...new Set(names.filter(Boolean))]
  if (u.length <= 1) return u[0] ?? ''
  if (u.length === 2) return `${u[0]} and ${u[1]}`
  return `${u.slice(0, -1).join(', ')} and ${u[u.length - 1]}`
}

/** Record mana a player spends this turn, so the UI can show remaining/total mana
 *  (total = remaining + spent). Reset each turn in finishBeginTurn. */
export function bumpManaSpent(state: GameState, player: PlayerId, n: number): void {
  if (n <= 0) return
  state.flow = state.flow ?? {}
  state.flow.manaSpent = state.flow.manaSpent ?? { 0: 0, 1: 0 }
  state.flow.manaSpent[player] = (state.flow.manaSpent[player] ?? 0) + n
}

/** Record that `amount` mana was just PROVIDED by a source at (x,y,region), so the client can
 *  float a "+n 🔮" over it for ~1s. A rolling, seq-stamped list (synced to both seats — mana
 *  sources are public); the client animates every entry whose seq it hasn't shown yet, so a
 *  start-of-turn burst (many sites at once) and a single tap both animate correctly. */
export function recordManaGain(state: GameState, x: number, y: number, region: Region, amount: number): void {
  if (amount <= 0) return
  state.flow = state.flow ?? {}
  const seq = (state.flow.manaGainSeq ?? 0) + 1
  state.flow.manaGainSeq = seq
  state.flow.manaGains = [...(state.flow.manaGains ?? []), { x, y, region, amount, seq }].slice(-24)
}

/** Record that an Avatar just gained `amount` life (what it actually gained, after the cap), so the client
 *  can float a green "+N" above it. Same seq-stamped, both-seats-synced pattern as recordManaGain (life is
 *  public). */
export function recordLifeGain(state: GameState, unitId: string, amount: number): void {
  if (amount <= 0) return
  state.flow = state.flow ?? {}
  const seq = (state.flow.lifeGainSeq ?? 0) + 1
  state.flow.lifeGainSeq = seq
  state.flow.lifeGains = [...(state.flow.lifeGains ?? []), { unitId, amount, seq }].slice(-24)
}

/** Record that a minion just took `amount` damage from a NON-AREA hit (a ranged strike, a single
 *  projectile, a targeted spell or ability), so the client can float the number over that minion's card.
 *  Same seq-stamped, both-seats-synced pattern as recordManaGain. Melee strikes (the battle panel shows
 *  them) and area damage (the big numbers on its sites show it) aren't recorded — see asAreaDamage and
 *  areaFromSpread. */
export function recordUnitDamage(state: GameState, unit: UnitState, amount: number, src: string): void {
  if (amount <= 0) return
  state.flow = state.flow ?? {}
  // provisional until settleUnitDamage decides single hit vs area — so a hit paused on a prompt is never
  // shown over the minion first and then again on its site
  state.flow.dmgPending = [...(state.flow.dmgPending ?? []), { unitId: unit.id, x: unit.x, y: unit.y, amount, src }]
}

/** Note units an effect explicitly TARGETED (a cast/ability's targets, a chooseTargets pick): hits on
 *  them stay per-minion even when the effect hits several ("2 damage to each of two target minions"). */
export function noteDamageTargets(state: GameState, unitIds: string[]): void {
  if (!unitIds.length) return
  state.flow = state.flow ?? {}
  const cur: string[] = state.flow.dmgTargets ?? []
  state.flow.dmgTargets = [...cur, ...unitIds.filter((id) => !cur.includes(id))]
}

/** Run once an action has FULLY resolved (no prompt left — applyAction's boundary). A source whose hits
 *  spread over 2+ units it didn't target (Rain of Arrows, a Genesis "1 damage to each nearby unit", an
 *  end-of-turn "each unit here"…) was an AREA effect: its hits become big numbers on their sites — in the
 *  reveal this action opened; with none (a start-of-turn trigger), they simply don't show. Every other hit
 *  is published to flow.unitDamage, for the client to float over its minion. Hits are grouped by source,
 *  so a deathrite set off by a targeted spell stays apart. Given `from`, it's a PARTIAL settle of the pending
 *  hits from that index on (an end-of-turn trigger settling its own hits inside the end-turn action): the
 *  earlier hits, the noted targets and the reveal base are kept for the action's full settle. */
export function settleUnitDamage(state: GameState, from?: number): void {
  const flow = state.flow
  if (!flow) return
  const all = (flow.dmgPending ?? []) as { unitId: string; x: number; y: number; amount: number; src: string }[]
  const pending = all.slice(from ?? 0)
  const targeted = new Set<string>(flow.dmgTargets ?? [])
  const rev = flow.areaReveal
  const revBase = flow.dmgRevBase ?? 0
  if (from !== undefined) flow.dmgPending = all.slice(0, from)
  else {
    // the whole action is settled: start the next one afresh
    delete flow.dmgPending
    delete flow.dmgTargets
    flow.dmgRevBase = flow.revOpenedSeq ?? 0
  }
  if (!pending.length) return
  const bySrc = new Map<string, typeof pending>()
  for (const h of pending) bySrc.set(h.src, [...(bySrc.get(h.src) ?? []), h])
  const cells: { x: number; y: number; dmg: number }[] = []
  for (const hits of bySrc.values()) {
    const units = new Set(hits.map((h) => h.unitId))
    const area = units.size >= 2 && ![...units].every((id) => targeted.has(id))
    if (area) { for (const h of hits) cells.push({ x: h.x, y: h.y, dmg: h.amount }); continue }
    for (const h of hits) {
      const seq = (flow.unitDamageSeq ?? 0) + 1
      flow.unitDamageSeq = seq
      flow.unitDamage = [...(flow.unitDamage ?? []), { unitId: h.unitId, amount: h.amount, seq }].slice(-24)
    }
  }
  // only into a reveal THIS action opened — never append to an older action's lingering capture
  if (cells.length && rev?.open && (rev.opened ?? 0) > revBase) recordAreaReveal(state, cells)
}

/** Run `fn` as AREA damage (a printed area, Balor's gaze, a line or volley of projectiles): its hits show
 *  as big numbers on their sites, not over the minions. */
export function asAreaDamage(state: GameState, fn: () => void): void {
  state.flow = state.flow ?? {}
  const prev = state.flow.areaDamaging
  state.flow.areaDamaging = true
  try { fn() } finally { state.flow.areaDamaging = prev }
}

/** Record that a source at (x,y) just reached `level`, so the client can float a green
 *  "level N" over it for ~3s. Same seq-stamped, both-seats-synced pattern as recordManaGain
 *  (levels are public). The client animates every entry whose seq it hasn't shown yet. */
export function recordLevelUp(state: GameState, x: number, y: number, level: number): void {
  state.flow = state.flow ?? {}
  const seq = (state.flow.levelUpSeq ?? 0) + 1
  state.flow.levelUpSeq = seq
  state.flow.levelUps = [...(state.flow.levelUps ?? []), { x, y, level, seq }].slice(-24)
}

/** Record a "ticker" trigger at (x,y) so the client can flash `text` (solid black, white-bordered)
 *  over the source each time it fires — the Doomsday Device counting down. Seq-stamped + both-seats
 *  synced like recordLevelUp (a public event). */
export function recordTick(state: GameState, x: number, y: number, text: string): void {
  state.flow = state.flow ?? {}
  const seq = (state.flow.tickSeq ?? 0) + 1
  state.flow.tickSeq = seq
  state.flow.ticks = [...(state.flow.ticks ?? []), { x, y, text, seq }].slice(-24)
}

/** Record a multi-step walk so the client can animate the unit stepping square-by-square (dwelling in
 *  each visited square). Seq-stamped + synced to both seats — movement is public info. `squares` is the
 *  ordered list of locations the unit occupied (start … destination). */
export function recordMoveAnim(state: GameState, unitId: string, name: string, squares: { x: number; y: number; region: Region }[]): void {
  if (squares.length < 2) return
  state.flow = state.flow ?? {}
  const seq = (state.flow.moveSeq ?? 0) + 1
  state.flow.moveSeq = seq
  state.flow.moveAnim = [...(state.flow.moveAnim ?? []), { unitId, name, squares, seq }].slice(-8)
}

/** Record a genuine teleport (Blink, Swap, …) so the client can zap the card out of its old square and
 *  glow the destination. Seq-stamped + synced — teleports are public. Push/pull one-steppers don't call
 *  this (they read as a shove, not a blink). */
export function recordTeleport(state: GameState, unitId: string, name: string, from: { x: number; y: number }, to: { x: number; y: number }): void {
  state.flow = state.flow ?? {}
  const seq = (state.flow.teleSeq ?? 0) + 1
  state.flow.teleSeq = seq
  state.flow.teleportAnim = [...(state.flow.teleportAnim ?? []), { unitId, name, from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y }, seq }].slice(-8)
}

/** Record a card being ripped/torn to pieces, so BOTH clients play a big centre-screen tear
 *  animation (Erik's Curiosa). Public event (the ripped card is revealed), seq-stamped like the
 *  other reveals; the client fires it once per new seq. */
export function recordRip(state: GameState, name: string, by: PlayerId): void {
  state.flow = state.flow ?? {}
  const seq = (state.flow.ripSeq ?? 0) + 1
  state.flow.ripSeq = seq
  state.flow.rip = { name, by, seq }
}

/** where a card sits, for floating its mana-gain indicator (carried artifact → its bearer). */
function sourceSquare(state: GameState, sourceId: string): { x: number; y: number; region: Region } | null {
  const u = state.units[sourceId]
  if (u) return { x: u.x, y: u.y, region: u.region }
  const s = state.sites[sourceId]
  if (s) return { x: s.x, y: s.y, region: 'surface' }
  const a = state.artifacts[sourceId]
  if (a) {
    const bearer = a.carriedBy ? state.units[a.carriedBy] : null
    if (bearer) return { x: bearer.x, y: bearer.y, region: bearer.region }
    return { x: a.x, y: a.y, region: a.region }
  }
  return null
}

/** Add mana to a player AND (if a source location is known) float a "+n" over it. */
export function gainMana(state: GameState, player: PlayerId, amount: number, at?: { x: number; y: number; region: Region }): void {
  state.players[player].mana += amount
  if (at) recordManaGain(state, at.x, at.y, at.region, amount)
}

/** is this unit protected from Magic damage/targeting? (own script or carried artifact) */
export function isMagicProtected(state: GameState, unit: UnitState): boolean {
  if (protectedFromNonUnits(state, unit)) return true // Humming Hummocks: Magic is among "all but units"
  const check = (name: string, id: string): boolean => {
    const p = getScript(name)?.magicProtected
    if (p === true) return true
    if (typeof p === 'function') return p(state, id, unit)
    return false
  }
  if (getScript(unit.name)?.magicProtected && !abilitiesOff(state, unit) && check(unit.name, unit.id)) return true
  for (const artId of unit.carrying) {
    const art = state.artifacts[artId]
    if (art && !artifactSilenced(state, art) && check(art.name, art.id)) return true
  }
  // ground artifacts in the realm can protect other units by position (Arcade of Bones: Undead in
  // its row). The hook decides who it covers; we just need to consult every non-silenced artifact.
  for (const art of Object.values(state.artifacts)) {
    if (art.carriedBy) continue // carried ones are covered by the loop above (their bearer's carrying)
    if (!artifactSilenced(state, art) && check(art.name, art.id)) return true
  }
  return false
}

/** did a UNIT deal this damage — a strike, or a minion's/Avatar's own ability? Magic never; a carried
 *  artifact's ability is the artifact's (its name is on the source, its bearer only the actor). */
function damageSourceKind(state: GameState, source: DamageSource): EffectSourceKind {
  if (source.kind === 'magic') return 'magic'
  if (source.kind === 'strike' || source.attackerId) return 'unit'
  if (!source.name) return source.sourceUnitId ? 'unit' : 'other'
  const actor = source.sourceUnitId ? state.units[source.sourceUnitId] : undefined
  return actor && actor.name === source.name ? 'unit' : sourceKindOfName(source.name)
}

/** what kind of card an effect comes from, by the card's name ('other': unknown — an engine effect) */
export type EffectSourceKind = 'unit' | 'magic' | 'site' | 'artifact' | 'aura' | 'other'
export function sourceKindOfName(name?: string): EffectSourceKind {
  const def = name ? findCard(name) : undefined
  switch (def?.type) {
    case 'Minion': case 'Avatar': return 'unit' // automatons are loaded as Minions (db.ts)
    case 'Magic': return 'magic'
    case 'Site': return 'site'
    case 'Artifact': return 'artifact'
    case 'Aura': return 'aura'
    default: return 'other'
  }
}

/** THE protection predicate: is `unit` Protected from an effect of this kind of source (codex: Protected
 *  from X — X can't target, damage, destroy, banish, modify, move or impede it)? Any non-unit source:
 *  Humming Hummocks' "Protected from all but units". A site source: also "Protected from sites" (Key to
 *  the City's bearer, Yog-Sothoth, a Highgate Guide's allies) — protectedFromSites covers both.
 *  Failed Mutation / Amulet of Niniane / Arcade of Bones are narrower — "can't be targeted or damaged by
 *  magic", not Protected — so the targeting and damage checks consult isMagicProtected for them. */
export function protectedFromSource(state: GameState, unit: UnitState, kind: EffectSourceKind): boolean {
  if (kind === 'unit') return false
  return kind === 'site' ? protectedFromSites(state, unit) : protectedFromNonUnits(state, unit)
}

/** seeded random pick that advances the game seed (deterministic replays) */
export function randPick<T>(state: GameState, arr: T[]): T | null {
  if (arr.length === 0) return null
  const rnd = mulberry32(state.seed)
  const idx = Math.floor(rnd() * arr.length)
  state.seed = Math.floor(rnd() * 0xffffffff)
  return arr[idx]
}

/** seeded random index in [0, n) that advances the game seed */
export function randIndex(state: GameState, n: number): number {
  const rnd = mulberry32(state.seed)
  const idx = Math.floor(rnd() * n)
  state.seed = Math.floor(rnd() * 0xffffffff)
  return idx
}

/** who (if anyone) gets to determine a random outcome that belongs to forPlayer.
 *  Kythera Mechanism: bearer's controller determines ALL random outcomes.
 *  Black Cat: determines the opponent's random outcomes. */
export function randomDeterminer(state: GameState, forPlayer: PlayerId): PlayerId | null {
  for (const art of Object.values(state.artifacts)) {
    if (art.name === 'Kythera Mechanism' && art.carriedBy) {
      const bearer = state.units[art.carriedBy]
      if (bearer) return bearer.controller
    }
  }
  for (const u of Object.values(state.units)) {
    if (u.name === 'Black Cat' && u.controller !== forPlayer && !abilitiesOff(state, u)) return u.controller
  }
  return null
}

/** Lucky Charm: bearer's controller determines their random outcomes an extra time
 *  and picks one. Each charm adds ONE extra determination, so N charms ⇒ choose from
 *  N+1 candidates (no FAQ on stacking; this is the natural reading of the card). */
export function luckCount(state: GameState, forPlayer: PlayerId): number {
  let n = 0
  for (const art of Object.values(state.artifacts)) {
    if (art.name === 'Lucky Charm' && art.carriedBy && state.units[art.carriedBy]?.controller === forPlayer) n++
  }
  return n
}
export function isLucky(state: GameState, forPlayer: PlayerId): boolean {
  return luckCount(state, forPlayer) > 0
}

export type LuckyOption = { label: string; payload: unknown }
export type LuckyResult =
  | { choose: false; payload: unknown }
  | { choose: true; chooser: PlayerId; options: LuckyOption[] }

/**
 * Decide how a single random outcome that belongs to `forPlayer` resolves, honoring
 * both randomness-bending statics at once:
 *  - Kythera Mechanism / Black Cat (`randomDeterminer`): the determiner freely CHOOSES
 *    among ALL options.
 *  - Lucky Charm (`luckCount`): roll count+1 DISTINCT candidates; forPlayer chooses one.
 * PURE (only advances the seed for the plain/roll cases) — no prompt is pushed. The
 * caller either applies `payload` directly (`choose:false`) or presents `options` to
 * `chooser` via its own prompt (`ctx.ask` for cards, `pushPrompt` for engine effects)
 * and applies the chosen payload in the continuation (use `luckyChoiceIndex`).
 */
export function luckyCandidates(state: GameState, forPlayer: PlayerId, options: LuckyOption[]): LuckyResult {
  if (options.length === 0) return { choose: false, payload: undefined }
  if (options.length === 1) return { choose: false, payload: options[0].payload }
  const determiner = randomDeterminer(state, forPlayer)
  if (determiner !== null) return { choose: true, chooser: determiner, options } // pick any
  const k = luckCount(state, forPlayer)
  if (k <= 0) return { choose: false, payload: options[randIndex(state, options.length)].payload } // plain random
  const pool = [...options]
  const picked: LuckyOption[] = []
  const want = Math.min(k + 1, pool.length)
  while (picked.length < want) picked.push(pool.splice(randIndex(state, pool.length), 1)[0])
  if (picked.length <= 1) return { choose: false, payload: picked[0].payload }
  return { choose: true, chooser: forPlayer, options: picked }
}

/** recover the chosen index from a lucky prompt answer (chooseCards → [idx];
 *  chooseOption → the label string, matched against `__labels` stored in the cont ctx) */
export function luckyChoiceIndex(ctx: { __labels?: string[] }, choice: unknown): number {
  if (Array.isArray(choice)) return typeof choice[0] === 'number' ? choice[0] : 0
  if (typeof choice === 'number') return choice
  if (typeof choice === 'string' && Array.isArray(ctx.__labels)) {
    const i = ctx.__labels.indexOf(choice)
    return i >= 0 ? i : 0
  }
  return 0
}

import { mulberry32 } from './rng'
import { syncCarried, detachFromCarrier, dropAllCarriedUnits } from './carrying'

// ---- prompts & continuations ----

type ContFn = (state: GameState, ctx: any, choice: any) => void
const continuations = new Map<string, ContFn>()

export function registerCont(key: string, fn: ContFn): void {
  continuations.set(key, fn)
}

/** invoke a registered continuation directly (no prompt) — used to chain a
 *  follow-up step after an engine-driven cast resolves (Chaoswish's copy chain).
 *  Unknown keys are a no-op so a stale afterKey can never crash a game. */
export function runCont(state: GameState, key: string, ctx: any, choice: any = null): void {
  const fn = continuations.get(key)
  if (fn) fn(state, ctx, choice)
}

/**
 * Deferred turn steps: a continuation that must run only AFTER the current prompt
 * chain has fully drained. The prompt queue is FIFO and conts append to its back,
 * so a naive "fire trigger, then advance the turn" sequence would interleave the
 * turn's next step (e.g. the draw prompt) ahead of a trigger's nested follow-up
 * prompt (e.g. the Seer's keep/bottom choice). Parking that next step here and
 * running it only once `state.prompts` empties preserves the correct order:
 * every start-/end-of-turn decision resolves before the turn moves on.
 */
export function deferTurnStep(state: GameState, cont: string, ctx: any): void {
  state.flow = state.flow ?? {}
  ;(state.flow.turnSteps = state.flow.turnSteps ?? []).push({ cont, ctx })
}

/** Resume the effect that is resolving now once every decision it set off has been made (Codex,
 *  Storyline: a triggered event interrupts the rest of the event that set it off — Hotwheel waits on a
 *  Troll Bridge's toll before it rolls on). Parked AHEAD of any turn step: it is still the current event. */
export function resumeWhenSettled(state: GameState, cont: string, ctx: any): void {
  state.flow = state.flow ?? {}
  ;(state.flow.turnSteps = state.flow.turnSteps ?? []).unshift({ cont, ctx })
}

/** Drain parked turn steps while no prompt is pending. A step may push its own
 *  prompt (e.g. the draw prompt), which stops the drain until that too resolves. */
export function runTurnSteps(state: GameState): void {
  let guard = 0
  while (state.prompts.length === 0 && (state.flow?.pendingTriggers?.length || state.flow?.turnSteps?.length) && guard++ < 64) {
    // an event's remaining triggers come first: the event is still resolving (runTriggers)
    if (state.flow.pendingTriggers?.length) {
      runPendingTriggers(state)
      checkStateBased(state)
      continue
    }
    const step = state.flow.turnSteps.shift()
    const fn = continuations.get(step.cont)
    if (fn) fn(state, step.ctx, null)
    checkStateBased(state)
  }
}

function discardAt(state: GameState, player: PlayerId, idx: number): void {
  const p = state.players[player]
  const [id] = p.hand.splice(idx, 1)
  if (id === undefined) return
  toCemetery(state, id) // honor Mismanaged Mortuary / Kor Crematory
  pushLog(state, player, `${p.name} discards ${state.cards[id].name}.`)
}
function discardCardId(state: GameState, player: PlayerId, id: string): void {
  const idx = state.players[player].hand.indexOf(id)
  if (idx >= 0) discardAt(state, player, idx)
}
/**
 * Hand card ids that are SPELLS — i.e. everything that is not a Site.
 * Rulebook: "Any card in your hand that is not a site is a spell." A player's
 * hand holds both spells and sites (sites are drawn from the atlas). Card texts
 * that say "discard/cast/reveal a spell" must never offer a site; texts that say
 * "a card" (or "a random card") may offer the whole hand. The hand never holds
 * Avatars, so a simple type !== 'Site' filter is sufficient.
 */
export function spellHandIds(state: GameState, player: PlayerId): string[] {
  return state.players[player].hand.filter((id) => getCard(state.cards[id].name).type !== 'Site')
}
/** A card LOCKED to a specific caster (Morgana's own 3 spells, an Omphalos's element spells…): it sits
 *  in the hand but ONLY that caster may cast it — so it is not a free part of your hand. A generic
 *  "discard a card" (Troll Bridge's toll, Legion of Gall, a random discard) must never offer/consume it. */
export function isCasterLocked(state: GameState, cardId: string): boolean {
  return ((state.flow?.lockedCards ?? []) as { cardId: string }[]).some((e) => e.cardId === cardId)
}
/** A player's hand minus caster-locked cards — the pool any discard effect may touch (optionally spells only). */
export function discardableHandIds(state: GameState, player: PlayerId, spellsOnly = false): string[] {
  const base = spellsOnly ? spellHandIds(state, player) : [...state.players[player].hand]
  return base.filter((id) => !isCasterLocked(state, id))
}
// unified random-discard resolution (Kythera/Black Cat determiner OR Lucky Charm choice)
registerCont('random:discardChosen', (state, ctx: { player: PlayerId; __opts: string[]; __labels: string[] }, choice) => {
  const id = ctx.__opts[luckyChoiceIndex(ctx, choice)]
  if (typeof id === 'string') discardCardId(state, ctx.player, id)
})
// id-based resolution for ctx.discardChoose: the prompt's choice is INDICES into
// the candidate list (not the hand), so recover the captured card ids and discard
// them by id — robust even if the hand changed between ask and answer.
registerCont('effect:discardChosen', (state, ctx: { player: PlayerId; __ids: string[] }, choice) => {
  const idxs = (Array.isArray(choice) ? choice : [choice]).filter((i): i is number => typeof i === 'number')
  for (const i of idxs) {
    const id = ctx.__ids[i]
    if (typeof id === 'string') discardCardId(state, ctx.player, id)
  }
})
registerCont('site:redirect', (state, ctx: { siteId: string; n: number; sourcePlayer: PlayerId; controller?: PlayerId | null; name?: string }, choice) => {
  const site = state.sites[ctx.siteId]
  const controller = site ? site.controller : ctx.controller ?? null
  if (!choice) {
    if (controller !== null) {
      loseLife(state, controller, ctx.n, false)
      emitEvent(state, 'onLifeLost', controller, ctx.n, { player: ctx.sourcePlayer, kind: 'effect' })
      pushLog(state, ctx.sourcePlayer, `${site?.name ?? ctx.name} is struck for ${ctx.n}.`)
    }
    return
  }
  pushPrompt(state, {
    player: ctx.sourcePlayer,
    kind: 'chooseTargets',
    title: `Redirect ${ctx.n} damage to which unit?`,
    data: { candidates: Object.values(state.units).map((u) => u.id), count: 1, upTo: false, kind: 'unit' },
    cont: 'site:redirectTo',
    ctx,
  })
})
registerCont('site:redirectTo', (state, ctx: { n: number; sourcePlayer: PlayerId }, choice) => {
  const id = Array.isArray(choice) ? choice[0] : choice
  const u = typeof id === 'string' ? state.units[id] : null
  if (u) {
    dealDamageToUnit(state, u, ctx.n, ctx.sourcePlayer)
    checkStateBased(state)
  }
})
// Royal Bodyguard's "may take that damage instead". DECLINE → the original victim takes the hit. ACCEPT
// → the damage is ACCUMULATED onto the guard and dealt as ONE hit after every redirect choice in this
// (possibly simultaneous) event has been made — so a guard shielding both a King AND the Avatar soaks
// the whole total at once (it dies once, having protected both), instead of dying after the first.
// `noRedirect` stops it re-offering.
registerCont('guard:redirect', (state, ctx: { guardId: string; victimId: string; n: number; sourcePlayer: PlayerId; source: DamageSource; batch: boolean; lethal: boolean; area?: boolean }, choice) => {
  const guard = state.units[ctx.guardId]
  const victim = state.units[ctx.victimId]
  if (!choice || !guard) {
    if (victim) {
      dealDamageToUnit(state, victim, ctx.n, ctx.sourcePlayer, { source: ctx.source, batch: ctx.batch, lethal: ctx.lethal, noRedirect: true, area: ctx.area })
      if (!ctx.batch) checkStateBased(state)
    }
    return
  }
  state.flow = state.flow ?? {}
  const acc = (state.flow.guardRedirect = state.flow.guardRedirect ?? {}) as Record<string, { total: number; sourcePlayer: PlayerId; source: DamageSource; lethal: boolean }>
  const first = !acc[ctx.guardId]
  const cur = acc[ctx.guardId] ?? { total: 0, sourcePlayer: ctx.sourcePlayer, source: ctx.source, lethal: false }
  cur.total += ctx.n
  cur.lethal = cur.lethal || ctx.lethal
  cur.sourcePlayer = ctx.sourcePlayer
  cur.source = ctx.source
  acc[ctx.guardId] = cur
  if (first) deferTurnStep(state, 'guard:applyRedirect', { guardId: ctx.guardId }) // apply the soaked total once, after all choices drain
  pushLog(state, guard.controller, `The Royal Bodyguard shields ${victim?.name ?? 'royalty'}!`)
})
// deal the whole soaked total to the guard in a single hit, once every redirect choice this event has resolved
registerCont('guard:applyRedirect', (state, ctx: { guardId: string }) => {
  const guard = state.units[ctx.guardId]
  const acc = state.flow?.guardRedirect?.[ctx.guardId]
  if (state.flow?.guardRedirect) delete state.flow.guardRedirect[ctx.guardId]
  if (!guard || !acc || acc.total <= 0) return
  dealDamageToUnit(state, guard, acc.total, acc.sourcePlayer, { source: acc.source, lethal: acc.lethal, noRedirect: true })
  checkStateBased(state)
})

/**
 * Ask `player` to arrange `ids` (revealed cards) into an order, then place the whole
 * group onto the `top` or `bottom` of `deck`. The answer is an index permutation, picked
 * starting from the deck's EDGE: for 'top' the first pick becomes the very next draw; for
 * 'bottom' the first pick becomes the absolute bottom of the deck, the next one sits on
 * it, and so on (so it fully controls e.g. Kelp Cavern's bottom-three). 0–1 cards need no prompt.
 */
export function askOrder(
  state: GameState,
  player: PlayerId,
  deck: 'spellbook' | 'atlas',
  ids: string[],
  place: 'top' | 'bottom',
  title: string,
): void {
  const zone = state.players[player][deck]
  if (ids.length === 0) return
  if (ids.length === 1) {
    noteAddedToEnd(state, player, player, deck, place, ids, () => {
      if (place === 'top') zone.unshift(ids[0])
      else zone.push(ids[0])
    })
    return
  }
  pushPrompt(state, {
    player,
    kind: 'orderCards',
    title,
    data: { cards: ids.map((id) => state.cards[id].name), place },
    cont: 'deck:order',
    ctx: { player, deck, ids, place },
  })
}
registerCont('deck:order', (state, ctx: { player: PlayerId; deck: 'spellbook' | 'atlas'; ids: string[]; place: 'top' | 'bottom' }, choice) => {
  const order: number[] = Array.isArray(choice) ? (choice as unknown[]).filter((i): i is number => typeof i === 'number') : []
  const seen = new Set<number>()
  const group: string[] = []
  for (const i of order) if (ctx.ids[i] !== undefined && !seen.has(i)) { seen.add(i); group.push(ctx.ids[i]) }
  for (let i = 0; i < ctx.ids.length; i++) if (!seen.has(i)) group.push(ctx.ids[i]) // any unplaced keep shown order, at the end
  const zone = state.players[ctx.player][ctx.deck]
  const placed = ctx.place === 'top' ? group : [...group].reverse() // in deck order (top first)
  noteAddedToEnd(state, ctx.player, ctx.player, ctx.deck, ctx.place, placed, () => {
    if (ctx.place === 'top') zone.unshift(...placed)
    else zone.push(...placed)
  })
})

export function pushPrompt(state: GameState, prompt: Omit<Prompt, 'id'>): void {
  state.prompts.push({ ...prompt, id: newId(state, 'p') })
}

// "Second Seer" optional rule — the second player's granted start-of-turn peek. This is a
// SELF-CONTAINED engine effect with its own engine-level continuations: it deliberately does
// NOT route through the Seer avatar's card script (that coupled the peek's continuations to
// whatever avatar the player actually fielded, so answering the prompt looked up 'gaze'/'bottom'
// on the wrong script and died with "No continuation"). No card/script dependency now.
export function runSecondSeerPeek(state: GameState, player: PlayerId): void {
  const p = state.players[player]
  const options: string[] = []
  if (p.spellbook.length) options.push('peek at topmost spell')
  if (p.atlas.length) options.push('peek at topmost site')
  if (!options.length) return
  pushPrompt(state, {
    player,
    kind: 'chooseOption',
    title: 'Second Seer: gaze at which deck?',
    data: { options: [...options, '(neither)'] },
    cont: 'secondseer:gaze',
    ctx: { sourceId: '', controller: player, targets: [] },
  })
}

registerCont('secondseer:gaze', (state, ctx: { controller: PlayerId }, choice) => {
  if (typeof choice !== 'string' || choice === '(neither)') return
  const player = ctx.controller
  const deck: 'spellbook' | 'atlas' = choice.includes('spell') ? 'spellbook' : 'atlas'
  const top = state.players[player][deck][0]
  if (top === undefined) return
  noteSeenAtEnd(state, player, player, deck, 'top', [top])
  pushPrompt(state, {
    player,
    kind: 'chooseOption',
    title: `Your topmost ${deck === 'spellbook' ? 'spell' : 'site'} — put it on the bottom?`,
    data: { options: ['keep on top', 'put on bottom'], reveal: state.cards[top].name },
    cont: 'secondseer:bottom',
    ctx: { sourceId: '', controller: player, targets: [], deck },
  })
})

registerCont('secondseer:bottom', (state, ctx: { controller: PlayerId; deck: 'spellbook' | 'atlas' }, choice) => {
  const zone = state.players[ctx.controller][ctx.deck]
  if (choice !== 'put on bottom') {
    if (zone[0] !== undefined) noteSeenAtEnd(state, ctx.controller, ctx.controller, ctx.deck, 'top', [zone[0]])
    return
  }
  const top = zone.shift()
  if (top !== undefined) noteAddedToEnd(state, ctx.controller, ctx.controller, ctx.deck, 'bottom', [top], () => zone.push(top))
  pushLog(state, ctx.controller, 'The Second Seer buries what they saw.')
})

/** For a straight-line directional effect (a roll / projectile / breath), the ordered lane of
 *  SURFACE-SITE squares from (x,y) outward in each cardinal direction — INCLUDING the start — up to
 *  the farthest square the effect can reach: it stops at the first void (siteless square) and stops
 *  BEFORE a site that blocks projectiles from entering (Impenetrable Copse, unless silenced). Powers
 *  both the direction-picker's conveyor preview (client) and Snowball's actual roll, so they always
 *  agree on where it stops. */
export function directionReach(state: GameState, x: number, y: number): Record<'n' | 's' | 'e' | 'w', { x: number; y: number }[]> {
  const deltas: Record<'n' | 's' | 'e' | 'w', [number, number]> = { n: [0, 1], s: [0, -1], e: [1, 0], w: [-1, 0] }
  const out = { n: [], s: [], e: [], w: [] } as Record<'n' | 's' | 'e' | 'w', { x: number; y: number }[]>
  const wrap = edgesConnected(state) // Magellan Globe: the lane continues off one edge onto the other
  for (const dir of ['n', 's', 'e', 'w'] as const) {
    const [dx, dy] = deltas[dir]
    let cx = x
    let cy = y
    const visited = new Set<string>()
    for (let guard = 0; guard < 64; guard++) {
      if (visited.has(`${cx},${cy}`)) break // wrapped all the way around the realm → stop
      const site = siteAt(state, cx, cy)
      if (!site) break // void (or off-board) → the lane ends
      // a projectile can't ENTER a blocking site from outside — stop just before it (the start
      // square is exempt: an effect beginning on/behind the cover isn't "entering" it)
      if ((cx !== x || cy !== y) && getScript(site.name)?.blocksProjectiles && !siteSilenced(state, site)) break
      visited.add(`${cx},${cy}`)
      out[dir].push({ x: cx, y: cy })
      cx += dx
      cy += dy
      if (!inBounds(cx, cy)) {
        if (!wrap) break // off the board and no Globe → the lane ends here
        cx = ((cx % GRID_W) + GRID_W) % GRID_W
        cy = ((cy % GRID_H) + GRID_H) % GRID_H
      }
    }
  }
  return out
}

export function activePrompt(state: GameState): Prompt | null {
  return state.prompts[0] ?? null
}

/** A chooseTargets prompt IS "targeting": an enemy warded pick breaks its ward and is dropped
 *  from the returned choice so the ability's continuation never affects it (rulebook Ward). Any
 *  non-warded or own-controlled pick passes through unchanged. Returns the choice in its original
 *  shape (array in → array out; scalar in → scalar out, or null when the sole pick was warded). */
function breakWardOnChosen(state: GameState, prompt: Prompt, choice: any): any {
  if (prompt.kind !== 'chooseTargets') return choice
  // `notTargeted`: a "choose/push/drag" selection that ISN'T targeting (River Rapids pushes a minion —
  // the rulebook Ward only reacts to actual targeting), so the pick is left untouched.
  if ((prompt.data as any)?.notTargeted) return choice
  const dataKind = (prompt.data as any)?.kind
  if (dataKind !== 'unit' && dataKind !== 'site') return choice
  const wasArray = Array.isArray(choice)
  const ids: any[] = wasArray ? choice : choice != null ? [choice] : []
  if (!ids.length) return choice
  const kept: any[] = []
  for (const id of ids) {
    const target = dataKind === 'unit' ? state.units[id as string] : state.sites[id as string]
    if (target && checkWard(state, target, prompt.player, target.controller, 'target')) {
      pushLog(state, prompt.player, `${target.name}'s ward breaks — the ability cannot touch it.`)
      continue
    }
    kept.push(id)
  }
  return wasArray ? kept : kept[0] ?? null
}

const isObjLike = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The id an offered candidate stands for (most are plain ids; a few prompts offer {id}/{unitId} objects). */
const candidateId = (c: unknown): string | undefined =>
  typeof c === 'string' ? c : (c as { id?: string; unitId?: string } | null)?.id ?? (c as { unitId?: string } | null)?.unitId

/** Is `choice` one of the answers `prompt` offered? The UI and the bot only ever answer from
 *  `prompt.data`, but continuations trust the raw choice — so without this a raw action could
 *  allocate a strike onto any unit on the board, defend with a unit that can never defend, place a
 *  site on any square… Checked only against the lists a prompt actually carries: a prompt without a
 *  `candidates` / `options` / `squares` list is free-form and left to its continuation. */
export function promptAnswerProblem(prompt: Prompt, choice: any): string | null {
  const d = prompt.data ?? {}
  const bad = 'That is not one of the offered choices.'
  const skippable = !!(d.optional || d.upTo)
  if ((choice === null || choice === undefined) && skippable) return null
  const ids = (list: unknown): Set<string> | null => {
    if (!Array.isArray(list)) return null
    const out = new Set<string>()
    for (const c of list) { const id = candidateId(c); if (id === undefined) return null; out.add(id) }
    return out
  }
  const sameJson = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y)
  switch (prompt.kind) {
    case 'yesNo':
    case 'stayInFight':
      return typeof choice === 'boolean' ? null : 'Answer yes or no.'
    case 'chooseOption':
    case 'drawDeck':
      if (Array.isArray(d.options) && !d.options.some((o: unknown) => sameJson(o, choice))) return bad
      return null
    case 'firstSite':
      if (Array.isArray(d.ids) && !d.ids.includes(choice)) return bad
      return null
    case 'chooseSquare': {
      // a wall-border pick (Displace, wall builders) answers with one of the offered edge keys
      if (Array.isArray(d.edges)) return d.edges.some((e: { key?: string }) => e.key === choice) ? null : bad
      if (!choice || !Number.isInteger(choice.x) || !Number.isInteger(choice.y)) return 'Choose a square.'
      if (Array.isArray(d.squares) && !d.squares.some((q: { x: number; y: number }) => q.x === choice.x && q.y === choice.y)) return bad
      return null
    }
    case 'teleportPlace': {
      const idx = Array.isArray(choice) ? choice[0] : choice
      if (Array.isArray(d.placements) && !(Number.isInteger(idx) && idx >= 0 && idx < d.placements.length)) return bad
      return null
    }
    case 'intercept': {
      if (choice === null || choice === undefined) return null // declining is always allowed
      const offered = ids(d.candidates)
      const id = Array.isArray(choice) ? choice[0] : choice
      if (offered && !offered.has(id)) return bad
      return null
    }
    case 'chooseTargets':
    case 'defend': {
      const offered = ids(d.candidates)
      if (!offered) return null
      const picks: unknown[] = Array.isArray(choice) ? choice : choice === null || choice === undefined ? [] : [choice]
      const picked = picks.map(candidateId)
      if (picked.some((id) => id === undefined || !offered.has(id))) return bad
      // a declared defender route ({unitId, path}) must be a list of real locations
      if (picks.some((pk) => isObjLike(pk) && (pk as { path?: unknown }).path !== undefined && !(Array.isArray((pk as { path?: unknown }).path) && ((pk as { path: unknown[] }).path).every(isLocation))))
        return 'Malformed defender route.'
      if (new Set(picked).size !== picked.length) return 'Each choice can only be picked once.'
      if (prompt.kind === 'chooseTargets') {
        if (typeof d.count === 'number' && picked.length > d.count) return `Choose at most ${d.count}.`
        if (d.upTo === false && picked.length === 0 && offered.size > 0) return 'Choose a target.'
      }
      return null
    }
    case 'allocateDamage': {
      if (!choice || typeof choice !== 'object' || !choice.allocation || typeof choice.allocation !== 'object') return 'Allocate the damage.'
      if (d.strikerId !== undefined && choice.strikerId !== d.strikerId) return 'That is not the striking unit.'
      const offered = ids(d.candidates)
      let total = 0
      for (const [id, n] of Object.entries(choice.allocation)) {
        if (offered && !offered.has(id)) return 'Damage can only go to units in the fight.'
        if (!Number.isInteger(n) || (n as number) < 0) return 'Damage must be a whole number.'
        total += n as number
      }
      if (typeof d.power === 'number' && total > d.power) return `Only ${d.power} damage to divide.`
      return null
    }
    case 'chooseCards':
    case 'orderCards': {
      if (!Array.isArray(d.cards)) return null
      if (!Array.isArray(choice) || choice.some((i) => !Number.isInteger(i) || i < 0 || i >= d.cards.length)) return bad
      if (new Set(choice).size !== choice.length) return 'Each card can only be picked once.'
      // `selectable` (indices): the other cards are only shown, greyed out (Forgotten Tomb's non-minions)
      if (prompt.kind === 'chooseCards' && Array.isArray(d.selectable) && choice.some((i) => !d.selectable.includes(i))) return bad
      if (prompt.kind === 'chooseCards' && typeof d.pick === 'number' && choice.length > d.pick) return `Choose at most ${d.pick}.`
      // a forced pick (upTo: false) must take exactly that many — an empty Confirm can't dodge a cost (Craterize)
      const pickable = Array.isArray(d.selectable) ? d.selectable.length : d.cards.length
      if (prompt.kind === 'chooseCards' && d.upTo === false && typeof d.pick === 'number' && choice.length < Math.min(d.pick, pickable)) return `Choose ${d.pick}.`
      return null
    }
    default:
      return null
  }
}

export function resolvePrompt(state: GameState, promptId: string, player: PlayerId, choice: any): string | null {
  const prompt = state.prompts[0]
  if (!prompt || prompt.id !== promptId) return 'That is not the active prompt.'
  if (prompt.player !== player) return 'This prompt is not yours to answer.'
  const answerErr = promptAnswerProblem(prompt, choice)
  if (answerErr) return answerErr
  state.prompts.shift()
  if (prompt.kind === 'chooseTargets' && Array.isArray(choice)) noteDamageTargets(state, choice.filter((c: unknown): c is string => typeof c === 'string' && !!state.units[c]))
  // STORYLINE (Codex "New Events Interrupt The Storyline"): whatever this answer sets off is inserted
  // BEFORE the events still waiting, so it resolves first. Set the older prompts aside while it
  // resolves and put them back behind anything it asked (a follow-up question, a trigger's choice).
  const waiting = state.prompts.splice(0)
  // Codex, Storyline: "If the source of a storyline event was in the realm but then leaves the realm
  // before the event resolves, the event is ignored."
  if (prompt.ctx?.__fromRealm && !inRealm(state, prompt.ctx.sourceId)) {
    pushLog(state, null, `${prompt.ctx.__fromRealm} has left the realm, so its effect is ignored.`)
    state.prompts.push(...waiting)
    checkStateBased(state)
    runTurnSteps(state)
    refreshActivePrompt(state)
    return null
  }
  // A cont is a continuation of the SAME card resolution the prompt interrupted, so its synchronous
  // segment is one simultaneous damage event too — a directional area spell (Lava Flow, Cone of Flame)
  // deals its whole blast in the cont AFTER the direction prompt, and must resolve every victim's
  // reduction/prevention before a single death settles, exactly like a spell that damages inline.
  let err: string | null = null
  try {
  runDamageEvent(state, () => {
    if (prompt.cont.startsWith('script:')) {
      // script:<cardName>:<key> — card names never contain ':', cont keys may
      // ('fc:strike', 'imposter:don'), so split at the FIRST separator
      const rest = prompt.cont.slice('script:'.length)
      const sep = rest.indexOf(':')
      const cardName = rest.slice(0, sep)
      const key = rest.slice(sep + 1)
      const script = getScript(cardName)
      const fn = script?.conts?.[key]
      if (!fn) { err = `No continuation ${prompt.cont}`; return }
      // __meta keeps magic-spell name routing and damage attribution alive
      // across chained prompts (Earthquake's swap loop, Ghostfire...)
      const ctx = makeCtx(state, prompt.ctx.sourceId ?? '', prompt.ctx.controller, prompt.ctx.targets ?? [], prompt.ctx.at, prompt.ctx.extra, prompt.ctx.__meta, cardName, prompt.ctx.__route)
      // Codex: a Ward breaks when its bearer is TARGETED by an opponent's spell or ability. A
      // triggered/activated ability that picks its object through a chooseTargets prompt (Tooth
      // Faeries' start-of-turn tap, and every similar effect) is such targeting: an enemy warded
      // pick breaks its ward and is dropped from the choice, so the effect never touches it. (Own
      // picks and non-warded picks pass through untouched — checkWard's own-target guard sees to
      // that. Spell cast-targets already break ward earlier, on their own path.)
      fn(ctx, prompt.ctx, breakWardOnChosen(state, prompt, choice))
    } else {
      const fn = continuations.get(prompt.cont)
      if (!fn) { err = `No continuation ${prompt.cont}`; return }
      fn(state, prompt.ctx, choice)
    }
  })
  } finally {
    state.prompts.push(...waiting)
  }
  if (err) return err
  checkStateBased(state)
  runTurnSteps(state)
  refreshActivePrompt(state)
  return null
}

/** Is this object in the realm right now? (A razed site is rubble: the site itself has left.) */
function inRealm(state: GameState, id: string | undefined): boolean {
  if (!id) return false
  const site = state.sites[id]
  return !!(state.units[id] || (site && !site.isRubble) || state.artifacts[id] || state.auras[id])
}

/** For a question a card in the realm asks about its OWN ability: its name, so the question can be
 *  ignored if the card leaves before it is answered. A magic's questions (routed by the spell's name)
 *  and those of a card acting from a zone are not tied to a card in the realm; neither is a source that
 *  was already gone when it asked (sacrificed as the cost). */
function askedFromRealm(state: GameState, sourceId: string, meta?: { name?: string }): string | undefined {
  if (meta?.name || !inRealm(state, sourceId)) return undefined
  return (state.units[sourceId] ?? state.sites[sourceId] ?? state.artifacts[sourceId] ?? state.auras[sourceId])?.name
}

/** The prompt now waiting may have been queued before the answers just given (two triggers off one
 *  move): let its script rebuild the choices from the state as it is now (see refreshPrompts). */
function refreshActivePrompt(state: GameState): void {
  const prompt = state.prompts[0]
  if (!prompt?.cont.startsWith('script:')) return
  const rest = prompt.cont.slice('script:'.length)
  const sep = rest.indexOf(':')
  getScript(rest.slice(0, sep))?.refreshPrompts?.[rest.slice(sep + 1)]?.(state, prompt)
}

// ---- zones ----

/** A Magician-style avatar (noAtlasDraw) has no atlas — it can never draw sites.
 *  Any effect that would draw from the atlas simply does nothing for such a player. */
export function noAtlasDraw(state: GameState, player: PlayerId): boolean {
  const av = avatarOf(state, player)
  return !!(av && getScript(av.name)?.noAtlasDraw)
}

/** Avatars that must never be OFFERED a voluntary atlas draw: Magician (no atlas
 *  at all) and Pathfinder-style avatars (noStandardSiteAction — they can't play
 *  sites from hand, so a drawn site would be dead weight). Draw-choice prompts use
 *  this to auto-draw a spell instead of asking. */
export function noAtlasDrawChoice(state: GameState, player: PlayerId): boolean {
  const av = avatarOf(state, player)
  const s = av ? getScript(av.name) : undefined
  return !!(s?.noAtlasDraw || s?.noStandardSiteAction)
}

/**
 * Garden of Eden gate for a single SPELL draw. Call BEFORE pulling a spell into a hand/zone:
 * returns false (and logs) when the draw is blocked, otherwise records the spell-draw and
 * returns true. Shared by the normal draw path (drawCards) and caster-locked draws
 * (Morgana / the Omphaloi / Archangel Gabriel via drawLocked) — FAQ: "they count as being
 * drawn by the player, and will count against the one spell that can be drawn per turn."
 */
export function registerSpellDraw(state: GameState, player: PlayerId): boolean {
  if (state.turn <= 0) return true // setup draws are uncapped
  const eden = Object.values(state.sites).some(
    (s) => !s.isRubble && s.controller !== null && getScript(s.name)?.limitSpellDraws && !siteSilenced(state, s),
  )
  if (eden && (state.flow?.spellDraws?.[player] ?? 0) >= 1) {
    pushLog(state, player, 'The Garden of Eden permits no more spell draws this turn.')
    return false
  }
  state.flow = state.flow ?? {}
  state.flow.spellDraws = state.flow.spellDraws ?? { 0: 0, 1: 0 }
  state.flow.spellDraws[player] = (state.flow.spellDraws[player] ?? 0) + 1
  return true
}

export function drawCards(state: GameState, player: PlayerId, deck: DeckName, n = 1): void {
  const p = state.players[player]
  // drawing nothing is not a draw — Pathfinder's "draw no sites during setup" asks for 0, and the log
  // below would otherwise report "draws a card from their atlas"
  if (n <= 0) return
  // Magician (and any noAtlasDraw avatar) has no atlas: site draws are skipped
  // entirely — never a loss for an "empty" atlas, never a card gained.
  if (deck === 'atlas' && noAtlasDraw(state, player)) return
  for (let i = 0; i < n; i++) {
    // Garden of Eden: at most one spell draw per player per turn
    if (deck === 'spellbook' && !registerSpellDraw(state, player)) return
    carryKnownTopIntoHand(state, player, deck)
    const id = p[deck].shift()
    if (id === undefined) {
      // drawing from an empty deck loses the game immediately
      state.winner = opponent(player)
      state.phase = 'over'
      pushLog(state, player, `${p.name} tried to draw from an empty ${deck} and loses!`)
      return
    }
    p.hand.push(id)
    // count SITE (atlas) draws this game — the bot uses it to guarantee it draws at least one site
    // in its first few turns (mana development)
    if (deck === 'atlas' && state.turn > 0) {
      state.flow = state.flow ?? {}
      state.flow.atlasDraws = state.flow.atlasDraws ?? { 0: 0, 1: 0 }
      state.flow.atlasDraws[player] = (state.flow.atlasDraws[player] ?? 0) + 1
    }
    // per-turn draw tracking + draw triggers (skip during setup)
    if (state.turn > 0) {
      state.flow = state.flow ?? {}
      state.flow.drawsThisTurn = state.flow.drawsThisTurn ?? { 0: 0, 1: 0 }
      state.flow.drawsThisTurn[player] = (state.flow.drawsThisTurn[player] ?? 0) + 1
      emitEvent(state, 'onCardDrawn' as any, player, deck)
    }
  }
  pushLog(state, player, `${p.name} draws ${n > 1 ? n + ' cards' : 'a card'} from their ${deck}.`)
}

/** "Draw a card" (as opposed to "draw a spell"): the drawing player chooses, for EACH card,
 *  whether to take the top spell (spellbook) or the top site (atlas) — exactly like the
 *  start-of-turn draw. Magician/Pathfinder-style avatars are never offered an atlas draw and
 *  just draw spells (noAtlasDrawChoice). Multiple cards are drawn one choice at a time so a
 *  player can, e.g., take one spell and one site. Use this — not drawCards(...,'spellbook') —
 *  wherever a card says "draw a card"/"draw N cards". */
export function askDrawCard(state: GameState, player: PlayerId, n = 1): void {
  if (n <= 0 || (state.phase as string) === 'over') return
  // No atlas choice possible (Magician/Pathfinder): draw all n as spells, no prompt.
  if (noAtlasDrawChoice(state, player)) {
    drawCards(state, player, 'spellbook', n)
    return
  }
  pushPrompt(state, {
    player,
    kind: 'drawDeck',
    title: n > 1 ? `Draw from your spellbook or your atlas? (${n} left)` : 'Draw from your spellbook or your atlas?',
    data: { options: ['spellbook', 'atlas'] },
    cont: 'core:drawCard',
    ctx: { player, remaining: n },
  })
}

registerCont('core:drawCard', (state, ctx: { player: PlayerId; remaining: number }, choice) => {
  drawCards(state, ctx.player, choice === 'atlas' ? 'atlas' : 'spellbook')
  const rem = (ctx.remaining ?? 1) - 1
  if (rem > 0) askDrawCard(state, ctx.player, rem) // chain the next card's choice
})

/** central tap helper so "whenever a unit taps" triggers fire (False Idol) */
export function tapUnit(state: GameState, unit: UnitState): void {
  if (unit.tapped) return
  unit.tapped = true
  emitEvent(state, 'onUnitTapped' as any, unit)
}

/** Untap a unit — the ONE way anything untaps a unit (its untap step and every card effect), so the
 *  rules that stop an untap always apply: "they don't untap the next time they would" (Deep Snow, Sir
 *  Tristan, Waveshaper, Blasphemy — a skipUntap marker, spent by this untap) and Rhitta Gawr's "Other
 *  minions can't untap". Returns whether it untapped. */
export function untapUnit(state: GameState, unit: UnitState): boolean {
  if (!unit.tapped) return false
  if (unit.counters?.skipUntap) {
    delete unit.counters.skipUntap
    return false
  }
  if (!unit.isAvatar && Object.values(state.units).some((r) => r.id !== unit.id && getScript(r.name)?.preventsOtherUntaps && !abilitiesOff(state, r))) return false
  unit.tapped = false
  return true
}

export function toCemetery(state: GameState, cardId: string): void {
  const card = state.cards[cardId]
  if (!card) return
  if (card.isToken) return // tokens cease to exist outside the realm
  // Kor Crematory: with (F)(F)(F)(F), cards headed for a cemetery are banished instead
  for (const site of Object.values(state.sites)) {
    if (site.name !== 'Kor Crematory' || site.isRubble || site.controller === null || siteSilenced(state, site)) continue
    // (F)(F)(F)(F) is a true-affinity gate (counts the Crematory's own Fire plus Elementalist/Cores/blooms), not just printed Fire on sites.
    if (affinity(state, site.controller).fire >= 4) {
      state.players[card.owner].banished.push(cardId)
      pushLog(state, null, `${card.name} is consumed by the Kor Crematory's flames.`)
      return
    }
  }
  // Mismanaged Mortuary: while an ODD number of them stand, the dead file
  // into the wrong drawer (the physical zone stays the owner's — this array
  // shuffle emulates the access swap)
  const morgues = ((state.flow?.mortuaries ?? []) as string[]).filter((id) => state.sites[id])
  if (morgues.length % 2 === 1) {
    state.players[opponent(card.owner)].cemetery.push(cardId)
    return
  }
  state.players[card.owner].cemetery.push(cardId)
}

/** Return a card from a cemetery to a DECK. It ALWAYS goes to the bottom of its OWNER's deck (atlas
 *  for a Site, spellbook otherwise) — never the deck of whoever's cemetery happened to hold it. A
 *  card can never be shuffled into the opponent's deck (rulebook). Mismanaged Mortuary & other
 *  cemetery swaps are irrelevant here: they only reroute cards ENTERING a cemetery, not ones leaving
 *  it for a deck. The caller removes the card from the cemetery first; returns the owner so the
 *  caller can shuffle that owner's decks if the effect calls for it. */
export function returnToDeck(state: GameState, cardId: string): PlayerId {
  const card = state.cards[cardId]
  const owner = card.owner
  const deck = getCard(card.name).type === 'Site' ? 'atlas' : 'spellbook'
  noteAddedToEnd(state, 'both', owner, deck, 'bottom', [cardId], () => state.players[owner][deck].push(cardId)) // it left a public zone
  return owner
}

// ---- ward granting ----

/** The single arbiter for granting Ward to a UNIT. Enforces the two rulebook
 *  clauses that scattered `.ward = true` writes kept violating:
 *   · "Evil minions can't be warded" (Demon/Undead/Monster) — an Evil AVATAR is
 *     NOT a minion (Mephistopheles keeps Demon after replacing the avatar,
 *     faq 1953) and CAN be warded, so the refusal is gated on !isAvatar.
 *   · "A unit can't have multiple Wards" — no stacking; a second attempt is a
 *     no-op (returns false, no log — the ward it already has is the one ward).
 *  Returns true iff this call actually placed a new ward. Sites have no Evil
 *  clause, so site wards stay direct writes (see script comments). */
export function wardUnit(state: GameState, unit: UnitState): boolean {
  if (!unit.isAvatar && isEvilUnitIntrinsic(state, unit)) { // a Persecutor brand is NOT real Evil — it doesn't block warding
    pushLog(state, unit.controller, `${unit.name} is Evil — it cannot be warded.`)
    return false
  }
  if (unit.ward) return false // single-Ward clause: no stacking
  if (cantHaveMark(state, unit, 'ward')) { // Codex, Can't be Modified: no Ward mark
    pushLog(state, unit.controller, `${unit.name} cannot be modified.`)
    return false
  }
  unit.ward = true
  return true
}

/** Ward a SITE (no Evil clause for sites). Gaining Ward is gaining an ability — a modification of the site
 *  (Monks of Kobalsa "can't be modified, except by Wards"), so Vindictive Nation hears it. */
export function wardSite(state: GameState, site: SiteState, by: PlayerId | null): boolean {
  if (site.ward) return false // single-Ward clause: no stacking
  if (siteCantBeModified(state, site)) return false // Bedrock can't have a Ward mark (Codex, Can't be Modified)
  site.ward = true
  notifySiteInterference(state, 'modify', site, by)
  return true
}

// ---- damage & death ----

/** returns true if a ward absorbed the event */
/** codex: a Ward breaks instead when its bearer would be damaged or destroyed
 *  (any source), or targeted by an OPPONENT's spell or special ability */
export function checkWard(
  state: GameState,
  target: { ward?: boolean },
  sourcePlayer: PlayerId | undefined,
  targetController: PlayerId | null,
  kind: 'damage' | 'destroy' | 'target' = 'damage',
): boolean {
  if (!target.ward || targetController === null) return false
  if (kind === 'target' && (sourcePlayer === undefined || sourcePlayer === targetController)) return false
  target.ward = false
  return true
}

// ---- Damage PREVENTION phase (rulebook: after all modification) --------------------------------
// Each prevention SOURCE lowers/negates the current amount and may consume itself (a broken ward, a
// spent Barricade). apply() mutates state and returns the new amount; `done` = a full stop (ward).
// `cardName` is the image shown in the "choose prevention order" prompt; `label` disclaims WHICH
// effect it is, so ONE card that grants several (a warded Tufted Turtles = Ward + shell) reads as two
// clearly-captioned entries. `kind` gates the prompt (all-Ward / all-same-effect sets skip it).
type Preventer = {
  kind: 'reduce' | 'wall' | 'prevent' | 'ward'
  cardName: string
  label: string
  owner: PlayerId
  apply: (n: number) => { amount: number; done?: boolean }
}

/** who "owns" a damage-affecting entity: a unit's controller, or a carried/conjured artifact's. */
function entityOwner(state: GameState, id: string): PlayerId | null {
  const u = state.units[id]
  if (u) return u.controller
  const a = state.artifacts[id]
  if (a) return artifactController(state, a)
  return null
}

/** ALL prevention sources against `unit` for this hit, tagged by their owning player. Order within a
 *  player is the deterministic default (reductions → Shield Wall → prevention effects → Ward). */
function collectPreventers(
  state: GameState, unit: UnitState, sourcePlayer: PlayerId, source: DamageSource, n: number,
): Preventer[] {
  const list: Preventer[] = []
  // 1) static reductions "takes less damage" (Shield Maidens, Shellycoat, Ironclad, Excalibur).
  // damageReduction is a PURE read (returns how much less THIS hit is), so evaluate it now and only
  // list a real reducer: this drops no-op sources from the order prompt — e.g. an Imposter whose worn
  // mask has no reduction (its hook forwards the mask's and returns 0), or an Ironclad that only
  // shields ITSELF when some OTHER unit is the victim.
  for (const o of Object.values(state.units)) {
    // the hook first: isDisabled scans the board's disablers, so pay it only for a real reducer
    const red = getScript(o.name)?.damageReduction
    if (!red) continue
    if (o.silenced || isDisabled(state, o)) continue // a disabled reducer has no abilities to lend
    const r = red(state, o, unit)
    if (r > 0) list.push({ kind: 'reduce', cardName: o.name, label: 'reduces damage', owner: o.controller, apply: (n) => ({ amount: n - r }) })
  }
  // 2) Shield Wall — each nearby ally shaves 1 (owned by the unit's controller)
  if (!unit.isAvatar && (state.flow?.shieldWall ?? []).some((w: any) => w.player === unit.controller)) {
    const buddies = Object.values(state.units).filter(
      (u) => u.id !== unit.id && u.controller === unit.controller &&
        nearbySquaresW(state, unit.x, unit.y).some((s) => s.x === u.x && s.y === u.y),
    ).length
    if (buddies > 0) list.push({ kind: 'wall', cardName: 'Shield Wall', label: 'Shield Wall', owner: unit.controller, apply: (n) => ({ amount: n - buddies }) })
  }
  // 2b) encased in ice (the Frost Mage): it takes no damage until the encasing player's next turn
  if ((state.flow?.encased ?? []).some((e: { unitId: string }) => e.unitId === unit.id)) {
    list.push({ kind: 'reduce', cardName: 'Frost Mage', label: 'encased in ice', owner: unit.controller, apply: () => ({ amount: 0 }) })
  }
  // 3) prevention-tagged damageModifiers (Makeshift Barricade, Goswhit, elemental immunities, Tufted…)
  const addMod = (name: string, id: string, owner: PlayerId | null) => {
    if (owner === null) return
    // Pure immunities (damagePreviewPure): DRY-RUN the modifier to check it would actually reduce THIS
    // hit — an immunity vs the wrong element/subtype, or on a unit it doesn't cover, returns the amount
    // unchanged, so it's a no-op and shouldn't clutter the order prompt. Safe only because the flagged
    // modifiers have no side effects; unflagged (Makeshift/Goswhit/…) are never dry-run.
    if (n > 0 && getScript(name)?.damagePreviewPure) {
      const preview = getScript(name)!.damageModifier!(state, id, unit, n, source)
      if ((typeof preview === 'number' ? preview : preview.amount) >= n) return // no reduction → skip
    }
    list.push({ kind: 'prevent', cardName: name, label: 'prevents damage', owner, apply: (n) => {
      const res = getScript(name)!.damageModifier!(state, id, unit, n, source)
      return { amount: typeof res === 'number' ? res : res.amount }
    } })
  }
  for (const o of Object.values(state.units)) {
    const sc = getScript(o.name) // the hook first, then the (board-scanning) disabled check
    if (!sc?.damageModifier || !sc.damagePreventer) continue
    if (o.silenced || isDisabled(state, o)) continue // a disabled/silenced preventer (Tufted Turtles) can't shell up
    addMod(o.name, o.id, o.controller)
  }
  for (const a of Object.values(state.artifacts)) {
    const sc = artScript(state, a) // a silenced artifact (Acid Rain) prevents nothing
    if (sc?.bearerOnlyPreventer && a.carriedBy !== unit.id) continue // shields its bearer only: not asked about others
    if (sc?.damageModifier && sc.damagePreventer) addMod(a.name, a.id, entityOwner(state, a.id))
  }
  // 4) Ward — a full negation that breaks once (owned by the unit's controller). Its card image is
  // the WARDED unit itself, captioned "Ward" so a warded card with its own prevention reads as two.
  // A DISABLED unit's ward doesn't function — even if checkStateBased hasn't stripped the mark yet. A
  // SILENCED one keeps its Ward mark and it still works (Codex, Silenced: "it will retain the mark!"). But a unit PARTAKING IN A BATTLE is NOT disabled (the Basilisk's gaze
  // doesn't bite a fighter), so its ward works normally: it absorbs an otherwise-unprevented blow and
  // breaks, as usual. isDisabled already exempts battle/acting/entering units. (Avatars: never disabled.)
  if (unit.ward && !isDisabled(state, unit)) {
    list.push({ kind: 'ward', cardName: unit.name, label: 'Ward', owner: unit.controller, apply: (n) => {
      if (state.flow?.wardAbsorbed?.includes(unit.id)) return { amount: 0, done: true }
      if (checkWard(state, unit, sourcePlayer, unit.controller)) {
        pushLog(state, sourcePlayer, `${unit.name}'s ward breaks.`)
        if (state.flow?.wardAbsorbed) state.flow.wardAbsorbed.push(unit.id)
        return { amount: 0, done: true }
      }
      return { amount: n } // ward didn't apply here (e.g. Evil-minion exclusion) — no-op
    } })
  }
  // Prevention only ever protects its OWNER's own units (Makeshift shelters allies, Goswhit its bearer,
  // immunities the unit itself, Ward the warded unit) — a preventer owned by the enemy can never apply
  // to THIS victim, so drop it. (Otherwise a defender's counterstrike would pop a pointless "order your
  // prevention" prompt for the attacker's Barricade/Helmet, which do nothing to the enemy struck.)
  return list.filter((p) => p.owner === unit.controller)
}

/** True if this player's prevention set warrants an ordering prompt: ≥2 sources whose order is
 *  OBSERVABLE — NOT all Wards, and NOT all the same card+effect (two identical Barricades / Wards are
 *  interchangeable: the first zeroes the damage and the rest are skipped, so asking is pointless). */
function preventNeedsPrompt(sources: Preventer[]): boolean {
  if (sources.length < 2) return false
  if (sources.every((s) => s.kind === 'ward')) return false
  // pure static reductions ('reduce', e.g. Shield Maidens + Ironclad) and Shield Wall are commutative
  // and non-consuming — their order is never observable (n − a − b is the same either way), so they
  // must NOT pop an ordering prompt. Only order-observable CONSUMABLES (Makeshift Barricade & other
  // prevention effects, Ward — each spends/breaks once) warrant asking. Keeping reductions out of the
  // prompt also lets an area burst resolve a reduced hit synchronously, so batched deaths stay deferred
  // (an ordering prompt would pause the hit and recompute reductions AFTER the burst's deaths settled).
  const observable = sources.filter((s) => s.kind === 'prevent' || s.kind === 'ward')
  return new Set(observable.map((s) => `${s.cardName}:${s.kind}`)).size >= 2
}

/** normalize an ordering answer (an array of indices) into a full permutation of 0..n-1. */
function normalizeOrder(choice: unknown, n: number): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  if (Array.isArray(choice)) for (const v of choice) { const i = Number(v); if (Number.isInteger(i) && i >= 0 && i < n && !seen.has(i)) { seen.add(i); out.push(i) } }
  for (let i = 0; i < n; i++) if (!seen.has(i)) out.push(i)
  return out
}

/** apply a player's prevention sources in a given index order, stopping the instant damage hits 0 (so
 *  an unspent consumable is left untouched). Returns the residual, or `done` on a full stop (Ward). */
function applyPreventionOrder(sources: Preventer[], order: number[], n: number): { amount: number; done: boolean } {
  for (const i of order) {
    if (n <= 0) break
    const s = sources[i]
    if (!s) continue
    const r = s.apply(n)
    if (r.done) return { amount: 0, done: true }
    n = r.amount
  }
  return { amount: n, done: false }
}

type PreventOutcome = { paused: true } | { done: true } | { amount: number }

/** Drive the prevention phase: the ACTIVE player resolves its sources, then the non-active player.
 *  When a player has ≥2 order-observable sources it is asked to CHOOSE THE ORDER (an `orderCards`
 *  prompt — same UI as ordering end-of-turn triggers — each entry the source's card + an effect
 *  caption, so a warded Tufted Turtles reads as two clearly-labelled entries), then resolves in that
 *  order stopping at 0. Returns `{paused}` when a prompt was pushed (the `damage:prevOrder` cont
 *  finishes the hit). See [[damage-modify-prevent-pipeline]]. */
function drivePrevention(
  state: GameState, unit: UnitState, n: number, sourcePlayer: PlayerId, source: DamageSource,
  opts: { lethal?: boolean; batch?: boolean; noRedirect?: boolean; area?: boolean } | undefined,
  queue: PlayerId[],
): PreventOutcome {
  // a ward that already absorbed this simultaneous pass prevents every later blow too (serializable
  // flow.wardAbsorbed carries it across a paused hit's prompt).
  if (state.flow?.wardAbsorbed?.includes(unit.id)) return { done: true }
  while (queue.length) {
    if (n <= 0) break
    const player = queue[0]
    const mine = collectPreventers(state, unit, sourcePlayer, source, n).filter((s) => s.owner === player)
    if (mine.length === 0) { queue = queue.slice(1); continue }
    if (!preventNeedsPrompt(mine)) {
      const r = applyPreventionOrder(mine, mine.map((_, i) => i), n)
      if (r.done) return { done: true }
      n = r.amount
      queue = queue.slice(1)
      continue
    }
    // ≥2 order-observable → let this player choose the order (same prompt as end-of-turn triggers)
    pushPrompt(state, {
      player,
      kind: 'orderCards',
      title: `Choose your damage prevention order — ${unit.name} would take ${n}`,
      data: { cards: mine.map((s) => s.cardName), labels: mine.map((s) => s.label), place: 'resolve' },
      cont: 'damage:prevOrder',
      // the fight it was struck in may be over by the time this is answered: keep who was fighting, so a
      // fighter isn't "at rest" (and disabled by a Basilisk) when its prevention resolves
      ctx: { unitId: unit.id, n, sourcePlayer, source, opts, queue, battleUnits: state.flow?.battleUnits },
    })
    return { paused: true }
  }
  return { amount: n }
}

registerCont('damage:prevOrder', (state, ctx: any, choice) => {
  const unit = state.units[ctx.unitId]
  if (!unit) return
  const fighting = state.flow?.battleUnits
  if (ctx.battleUnits) state.flow.battleUnits = ctx.battleUnits
  try { resumePrevention(state, ctx, choice, unit) } finally { if (ctx.battleUnits) state.flow.battleUnits = fighting }
})

function resumePrevention(state: GameState, ctx: any, choice: unknown, unit: UnitState): void {
  const player = ctx.queue[0] as PlayerId
  const mine = collectPreventers(state, unit, ctx.sourcePlayer, ctx.source, ctx.n as number).filter((s) => s.owner === player)
  const r = applyPreventionOrder(mine, normalizeOrder(choice, mine.length), ctx.n as number)
  if (r.done) return // fully prevented — the hit ends here
  const res = drivePrevention(state, unit, r.amount, ctx.sourcePlayer, ctx.source, ctx.opts, (ctx.queue as PlayerId[]).slice(1))
  if ('paused' in res) return
  if ('done' in res) return
  if (res.amount <= 0) return
  applyResolvedDamage(state, unit, res.amount, ctx.sourcePlayer, ctx.source, ctx.opts)
}

// ---- damage events (simultaneous-damage scope) ----
// A single card effect (a spell's onCast, an activated/triggered ability, a Genesis) is ONE damage
// event: all the damage it deals is simultaneous, so state-based DEATH is resolved only ONCE, after
// the whole effect finishes — never between two of its hits. This is why a reducer caught in its own
// blast (Shield Maidens hit by the same explosion that hits the avatar it shields) still shields for
// that blast: no unit is removed from the board until every hit's reduction/prevention has resolved.
// The engine opens this scope around each effect boundary (castSpell/ability/genesis); while it is
// open dealDamageToUnit defers death exactly like a batched combat strike. Depth-counted so nested
// effects (an ability that casts a spell) collapse to a single settle at the outermost close.
export function beginDamageEvent(state: GameState): void {
  state.flow = state.flow ?? {}
  state.flow.damageEventDepth = (state.flow.damageEventDepth ?? 0) + 1
}
export function endDamageEvent(state: GameState): void {
  if (!state.flow) return
  const depth = (state.flow.damageEventDepth ?? 0) - 1
  state.flow.damageEventDepth = depth > 0 ? depth : undefined
  if (depth <= 0) checkStateBased(state) // the event is over → settle every deferred death at once
}
/** Run `fn` as one simultaneous damage event (see beginDamageEvent). Deaths settle once, at the end. */
export function runDamageEvent<T>(state: GameState, fn: () => T): T {
  beginDamageEvent(state)
  try { return fn() } finally { endDamageEvent(state) }
}
/** True while a damage event is open — dealDamageToUnit then defers death to the event's close. */
export function inDamageEvent(state: GameState): boolean {
  return (state.flow?.damageEventDepth ?? 0) > 0
}

export function dealDamageToUnit(
  state: GameState,
  unit: UnitState,
  n: number,
  sourcePlayer: PlayerId,
  opts?: { lethal?: boolean; source?: DamageSource; batch?: boolean; noRedirect?: boolean; area?: boolean },
): void {
  // AREA damage (asAreaDamage) is decided by the call dealing it and then rides on the hit (opts.area), so a
  // hit paused on a prompt (prevention order, Bodyguard) keeps it, while damage this hit SETS OFF (a reaction,
  // a deathrite) doesn't inherit it.
  if (!state.flow?.areaDamaging) return dealUnitDamage(state, unit, n, sourcePlayer, opts)
  state.flow.areaDamaging = false
  try { dealUnitDamage(state, unit, n, sourcePlayer, { ...opts, area: opts?.area ?? true }) } finally { if (state.flow) state.flow.areaDamaging = true }
}

function dealUnitDamage(
  state: GameState,
  unit: UnitState,
  n: number,
  sourcePlayer: PlayerId,
  opts?: { lethal?: boolean; source?: DamageSource; batch?: boolean; noRedirect?: boolean; area?: boolean },
): void {
  const source: DamageSource = opts?.source ?? { player: sourcePlayer, kind: 'effect' }
  // Royal Bodyguard: a nearby guard MAY take damage aimed at an Avatar / royalty instead — offered as a
  // yes/no prompt at the very moment of damage (works even for simultaneous combat damage). The cont
  // re-deals to the chosen target with `noRedirect`, so it can't loop. Scan only for a royal victim.
  if (n > 0 && !opts?.noRedirect && (unit.isAvatar || /\b(King|Queen|Prince|Princess)\b/.test(unit.name))) {
    const guard = Object.values(state.units).find((g) => !g.silenced && !isDisabled(state, g) && getScript(g.name)?.guardsRoyalty?.(state, g, unit))
    if (guard) {
      pushPrompt(state, {
        player: guard.controller,
        kind: 'yesNo',
        title: `Royal Bodyguard: take the ${n} damage aimed at ${unit.name} instead?`,
        data: {},
        cont: 'guard:redirect',
        ctx: { guardId: guard.id, victimId: unit.id, n, sourcePlayer, source, batch: !!opts?.batch, lethal: !!opts?.lethal, area: !!opts?.area },
      })
      return
    }
  }
  // A 0-power strike still "strikes" (events fire), and damage modifiers may boost it (Panpipes of
  // Pnom). So for strike sources we allow n=0 through to the modifier layer; the post-modifier
  // guard at line ~748 will return if n is still ≤0 after modifiers. All other sources (effects,
  // magic, abilities) with n≤0 are no-ops and exit immediately.
  if (n <= 0 && source.kind !== 'strike') return
  // `lastHitBy` is a single global slot kept for legacy readers (Grim Reaper, onDeathsDoor).
  if (n > 0 && source.attackerId) {
    state.flow = state.flow ?? {}
    state.flow.lastHitBy = { unitId: unit.id, attackerId: source.attackerId }
  }
  // KILL CREDIT, magic-protection, and Enduring Faith only apply when there is actual damage.
  // A 0-power strike (n=0) is allowed through to the modifier layer but skips these sections.
  if (n > 0) {
    // KILL CREDIT (priority 1): record every UNIT that damages this victim this turn — strikes AND
    // ability/effect damage (Vile Imp Genesis), but NOT magic (a spell credits its caster at prio 2).
    // A LIST, so two defenders can share the kill. Resolved into credit + the "dies" log in killUnit.
    {
      const damagerId = source.attackerId ?? source.sourceUnitId
      const dmgr = damagerId ? state.units[damagerId] : undefined
      if (dmgr && source.kind !== 'magic') {
        state.flow = state.flow ?? {}
        state.flow.damageCredit = state.flow.damageCredit ?? {}
        const list = (state.flow.damageCredit[unit.id] = state.flow.damageCredit[unit.id] ?? [])
        // `struck` here means "the damage source's OWN path already fired this unit's onKill/everKilled":
        // true for a combat STRIKE (runFightPass) and a PROJECTILE hit (resolveProjectileHit), both of
        // which fire onKill at their own site (and must, to cover a killer that died simultaneously —
        // killUnit skips dead killers). So killUnit must NOT re-fire onKill for these via onKillHere, or
        // it double-triggers (Stygian Archers' "summon a Skeleton on kill" fired TWICE on a ranged kill).
        // Ability/effect/Magic damage does NOT fire its own onKill → stays false → killUnit fires it.
        const struck = source.kind === 'strike' || source.kind === 'projectile'
        const existing = list.find((d: { id: string }) => d.id === damagerId)
        // SNAPSHOT the killer's position/controller now — so a killer that DIES in the same trade
        // (Redbreast Robin taking the Albatross's retaliation) still curses its allies at killUnit.
        if (existing) existing.struck = existing.struck || struck
        else list.push({ id: damagerId!, name: dmgr.name, x: dmgr.x, y: dmgr.y, region: dmgr.region, controller: dmgr.controller, struck })
      }
    }
    // magic-protection (Failed Mutation, Amulet of Niniane, Arcade of Bones)
    if (source.kind === 'magic' && isMagicProtected(state, unit)) {
      pushLog(state, sourcePlayer, `${unit.name} is untouched by magic.`)
      return
    }
    // Protected from the source (Humming Hummocks, Protected from sites): its damage doesn't land
    if (protectedFromSource(state, unit, damageSourceKind(state, source))) {
      pushLog(state, sourcePlayer, `${unit.name} is protected from ${source.name ?? 'that'}.`)
      return
    }
    // Enduring Faith: the warded champion takes damage for nearby allies instead
    for (const e of (state.flow?.enduringFaith ?? []) as { unitId: string; player: PlayerId; turn: number }[]) {
      const champ = state.units[e.unitId]
      if (!champ || champ.id === unit.id || unit.isAvatar) continue
      if (champ.controller !== unit.controller) continue
      const near = nearbySquaresW(state, champ.x, champ.y).some((s) => s.x === unit.x && s.y === unit.y)
      if (near) {
        pushLog(state, unit.controller, `${champ.name} takes the blow meant for ${unit.name}.`)
        dealDamageToUnit(state, champ, n, sourcePlayer, { ...opts, area: false }) // a redirected single blow: its number shows on the champion
        return
      }
    }
  }
  // ============ MODIFICATION PHASE (rulebook: increases / multipliers / caps / replacements) ============
  // A 0-power strike still reaches here so a booster/replacement may act; other 0 sources returned above.
  // Increases first (Panpipes of Pnom "increased to 2"), then the modify layer ordered add → mul → cap →
  // lethal (each kind commutative — modification is additive, no player choice). PREVENTION comes AFTER.
  for (const other of Object.values(state.units)) {
    const boost = getScript(other.name)?.damageBoost
    if (boost && !abilitiesOff(state, other)) n = boost(state, other.id, unit, n, source)
  }
  for (const art of Object.values(state.artifacts)) {
    const boost = artScript(state, art)?.damageBoost // silenced artifact boosts nothing
    if (boost) n = boost(state, art.id, unit, n, source)
  }
  // "damage dealt to nearby units is increased by 1 this turn" (Smoldering Hollow's Genesis): an effect
  // of the turn, not of the site, so it lasts even if the site is later silenced or destroyed
  if (n > 0) {
    for (const z of (state.flow?.nearbyDamageBoosts ?? []) as { siteId?: string; x: number; y: number; amount: number; turn: number }[]) {
      const at = (z.siteId && state.sites[z.siteId]) || z // where the site is now; its old square once it's gone
      const near = nearbySquaresW(state, at.x, at.y)
      if (z.turn === state.turn && occupiedSquares(unit).some((q) => near.some((s) => s.x === q.x && s.y === q.y))) n += z.amount
    }
  }
  let forceLethal = false
  {
    const KIND = { add: 0, mul: 1, cap: 2, lethal: 3 } as const
    const mods: { name: string; id: string; k: keyof typeof KIND }[] = []
    for (const o of Object.values(state.units)) {
      const sc = getScript(o.name)
      if (sc?.damageModifier && !sc.damagePreventer && !abilitiesOff(state, o)) mods.push({ name: o.name, id: o.id, k: sc.damageModifierKind ?? 'add' })
    }
    for (const a of Object.values(state.artifacts)) {
      const sc = artScript(state, a) // a silenced artifact (Acid Rain) modifies nothing
      if (sc?.damageModifier && !sc.damagePreventer) mods.push({ name: a.name, id: a.id, k: sc.damageModifierKind ?? 'add' })
    }
    mods.sort((x, y) => KIND[x.k] - KIND[y.k])
    let stop = false // a redirect / replacement that fully prevents the original (Bruin, Sir Gawain, Goat)
    for (const m of mods) {
      if (stop) break
      const before = state.flow?.dmgPending?.length ?? 0
      const res = getScript(m.name)!.damageModifier!(state, m.id, unit, n, source)
      if (typeof res === 'number') n = res
      else { n = res.amount; if (res.lethal) forceLethal = true; if (res.prevented) stop = true }
      // a redirect re-dealt the hit elsewhere (Bruin, Sir Gawain, Goat for Azazel): if this victim was
      // targeted, so is whoever took it instead — a targeted spell doesn't turn into an "area"
      if ((state.flow?.dmgPending?.length ?? 0) > before && (state.flow?.dmgTargets ?? []).includes(unit.id))
        noteDamageTargets(state, ((state.flow?.dmgPending ?? []) as { unitId: string }[]).slice(before).map((h) => h.unitId))
    }
  }
  if (forceLethal) opts = opts ? { ...opts, lethal: true } : { lethal: true }
  if (n <= 0) return // fully modified away, a redirect handled the new target, or a 0-strike stayed 0
  // ============ PREVENTION PHASE (rulebook: reductions / immunities / Ward — AFTER all modification) ============
  // The active player resolves its prevention sources (its chosen order), then the non-active player; the
  // moment damage reaches 0 the rest are left untouched (two Makeshift Barricades → only one breaks).
  {
    const pv = drivePrevention(state, unit, n, sourcePlayer, source, opts, [state.activePlayer, opponent(state.activePlayer)])
    if ('paused' in pv) return // an ordering prompt is pending; the damage:prevPick cont finishes the hit
    if ('done' in pv) return
    n = pv.amount
    if (n <= 0) return
  }
  applyResolvedDamage(state, unit, n, sourcePlayer, source, opts)
}

/** Apply the FINAL (post-modification, post-prevention) damage `n` to the target: spell-reveal glow,
 *  avatar life-loss / death's-door / Koschei / Altar save, Free City bleed, Stitched Abomination part
 *  allocation, sleeper wake, minion accumulation + onSelfDamaged, lethal kill. Extracted so the
 *  prevention-ordering prompt's continuation (Phase 4) can finish a paused hit. */
function applyResolvedDamage(
  state: GameState, unit: UnitState, n: number, sourcePlayer: PlayerId,
  source: DamageSource, opts?: { lethal?: boolean; batch?: boolean; noRedirect?: boolean; area?: boolean },
): void {
  // spell-cast reveal: a MAGIC that damages a unit glows that unit's site red — even when the
  // spell picks no explicit target (Rain of Arrows hits every surface minion). Gated on the
  // magic source kind so combat / ability / effect damage never leaks into the reveal.
  if (source.kind === 'magic') recordAffectedSites(state, [{ x: unit.x, y: unit.y }])
  if (unit.isAvatar) {
    if (unit.deathsDoor) {
      if (unit.doorTurn === state.turn) {
        pushLog(state, sourcePlayer, `${unit.name} is immune to damage this turn.`)
        return
      }
      // Koschei's Egg: the avatar's soul is elsewhere — death blows can't land
      if (state.flow?.koschei?.player === unit.controller) {
        pushLog(state, sourcePlayer, `${unit.name}'s soul is hidden in Koschei's Egg — the blow means nothing.`)
        return
      }
      // Altar of Malachai: the controller may sacrifice a minion atop the Altar
      // instead of dying. Opens a prompt (the game-end is deferred until answered);
      // returning true means the death blow is on hold pending that choice.
      if (offerAvatarDeathSave(state, unit, sourcePlayer)) return
      finalizeAvatarDeath(state, unit.id, sourcePlayer)
      return
    }
    if (state.flow?.lifeLost) state.flow.lifeLost[unit.controller] = (state.flow.lifeLost[unit.controller] ?? 0) + n
    unit.life = Math.max(0, (unit.life ?? 0) - n)
    pushLog(state, sourcePlayer, `${unit.name} takes ${n} damage (life ${unit.life}).`)
    if (unit.life === 0) {
      unit.deathsDoor = true
      unit.doorTurn = state.turn
      pushLog(state, null, `${unit.name} is at death's door!`)
      emitEvent(state, 'onDeathsDoor', unit)
    }
    // ANY damage to an avatar fires its own "when I take damage" hook. Avatars return
    // early here (never reaching the non-avatar onSelfDamaged path below), so the
    // Imposter's mask only ever cracked on combat — now it breaks on ANY damage (Heat Ray,
    // Redbreast Robin, any spell/ability/strike), per the card.
    const avScript = getScript(unit.name)
    if (avScript?.onSelfDamaged && !unit.silenced) avScript.onSelfDamaged(makeCtx(state, unit.id, unit.controller, []), n)
    emitEvent(state, 'onLifeLost', unit.controller, n, source)
    return
  }
  // the Free City fights as a unit but bleeds as a site: strikes against it
  // cost its controller life, and it never dies of damage (FAQ)
  if (getScript(unit.name)?.damageBecomesLifeLoss) {
    pushLog(state, sourcePlayer, `${unit.name} is struck for ${n}.`)
    loseLife(state, unit.controller, n, false)
    emitEvent(state, 'onLifeLost', unit.controller, n, source ?? { player: sourcePlayer, kind: 'effect' })
    return
  }
  // the damage number over the minion (ranged shots, Balor, single-target spells & abilities…)
  if (source.kind !== 'strike' && !opts?.area) {
    const src = source.name || source.sourceUnitId || source.attackerId
      ? `${source.sourceUnitId ?? source.attackerId ?? ''}|${source.name ?? ''}`
      : `anon:${state.flow?.dmgPending?.length ?? 0}` // no source given: never grouped with another hit
    recordUnitDamage(state, unit, n, src)
  }
  // Stitched Abomination: damage lands on a chosen part, not the whole
  if (getScript(unit.name)?.takesDamageInParts && !abilitiesOff(state, unit)) {
    const parts = (state.flow?.abomParts?.[unit.id] ?? []) as { name: string; damage: number }[]
    const alive = parts.filter((p) => p.damage < Math.max(1, getCard(p.name).defence ?? getCard(p.name).attack ?? 1))
    // lethal (or outright kill) destroys every part at once — no allocation
    if (alive.length > 0 && opts?.lethal) {
      for (const p2 of alive) p2.damage = 999
      pushLog(state, sourcePlayer, `${unit.name} comes apart at the seams.`)
      killUnit(state, unit.id)
      return
    }
    if (alive.length > 0) {
      pushPrompt(state, {
        player: sourcePlayer,
        kind: 'chooseOption',
        title: `${unit.name} takes ${n} — which part is struck?`,
        data: { options: alive.map((p) => p.name) },
        cont: 'abom:part',
        ctx: { unitId: unit.id, n, sourcePlayer, lethal: !!opts?.lethal },
      })
      return
    }
  }
  // sleepers wake when hurt (Sleep, Slumbering Giantess, Dream-Quest)
  if (unit.counters?.asleep) {
    delete unit.counters.asleep
    unit.disabled = undefined
    pushLog(state, null, `${unit.name} jolts awake!`)
  }
  // the turn's FIRST damage to this minion — a fact of the game, recorded whatever its abilities — and
  // whether it then had no abilities (silenced/disabled) to react with ("the first time they take
  // damage each turn": Gnarled Laborers)
  if (unit.counters?.firstDamagedTurn !== state.turn) {
    unit.counters = { ...unit.counters, firstDamagedTurn: state.turn, firstDamageMuted: abilitiesOff(state, unit) ? 1 : 0 }
  }
  unit.damage += n
  pushLog(state, sourcePlayer, `${unit.name} takes ${n} damage.`)
  emitEvent(state, 'onUnitDamaged', { ...unit }, n, source)
  // "whenever this takes damage" triggers (Flagellant...)
  const script = getScript(unit.name)
  // a disabled minion has no abilities (Codex); an Avatar's damage hooks are durations (Imposter's mask)
  if (script?.onSelfDamaged && !unit.silenced && (unit.isAvatar || !isDisabled(state, unit))) {
    // simultaneous strikes: the active player's "whenever this takes damage" trigger goes on the storyline
    // with the non-active player's (their deathrites — Accursed Albatross), which resolve FIRST (codex
    // Simultaneous Triggers). Parked here and fired by checkStateBased's death sweep, after the non-active side.
    if (opts?.batch && !unit.isAvatar && unit.controller === state.activePlayer) {
      state.flow = state.flow ?? {}
      state.flow.deferredSelfDamaged = [...((state.flow.deferredSelfDamaged ?? []) as { unitId: string; n: number }[]), { unitId: unit.id, n }]
    } else if (!opts?.batch && !unit.isAvatar && inDamageEvent(state)) {
      // one card effect's damage ("each other nearby unit") is a single simultaneous event: the trigger
      // resolves after the WHOLE event (Flayer hits your Avatar too before Flagellant heals you) — and
      // even if this hit killed the unit (a snapshot routes it), since it did take the damage
      state.flow = state.flow ?? {}
      state.flow.deferredSelfDamaged = [...((state.flow.deferredSelfDamaged ?? []) as { unitId: string; n: number }[]),
        { unitId: unit.id, n, name: unit.name, controller: unit.controller }]
    } else script.onSelfDamaged(makeCtx(state, unit.id, unit.controller, []), n)
  }
  if (opts?.lethal && n > 0) {
    // lethal immunity (Sir Priamus shields nearby allies)
    const shielded = Object.values(state.units).some((o) => {
      if (o.controller !== unit.controller) return false
      const f = getScript(o.name)?.protectsAlliesFromLethal
      return !!f && !abilitiesOff(state, o) && f(state, o.id, unit)
    })
    if (!shielded) {
      // strikes are simultaneous (codex Fight): inside a combat batch or an open damage event the Lethal
      // victim dies with the others when it closes, so the rest of the exchange still sees it (its power
      // against Fourberie Knot, Grim Reaper's kill)
      if (opts?.batch || inDamageEvent(state)) {
        state.flow = state.flow ?? {}
        state.flow.lethalDoomed = [...new Set([...((state.flow.lethalDoomed ?? []) as string[]), unit.id])]
        return
      }
      killUnit(state, unit.id)
      return
    }
    pushLog(state, unit.controller, `${unit.name} shrugs off the killing venom.`)
  }
  // In a batched exchange (simultaneous combat strikes) the caller resolves deaths ONCE
  // after every blow lands, so no striker is removed mid-exchange — otherwise a unit that
  // trades a fatal blow would vanish before the enemy's simultaneous strike consults it
  // (e.g. Sirian Templar's "no damage from Undead" couldn't see the Undead that just died).
  // The same holds for a whole card effect: while a damage event is open (a spell / ability /
  // Genesis is mid-resolution) every hit it deals is simultaneous, so death is deferred to the
  // event's close — a reducer (Shield Maidens) killed by the same blast still shields the rest of it.
  if (!opts?.batch && !inDamageEvent(state)) checkStateBased(state)
}

// ---- avatar death blow: Altar-of-Malachai-style save ----

type DeathSaveOffer = { siteId: string; unitId: string; label: string }

/** End the game after a death blow (guarded so it only fires once). */
function finalizeAvatarDeath(state: GameState, avatarId: string, sourcePlayer: PlayerId): void {
  const avatar = state.units[avatarId]
  if ((state.phase as string) === 'over') {
    // A SECOND avatar death blow within the same resolution — a single simultaneous source (a
    // Craterize / explosion hitting both Avatars at death's door) just felled the player who was
    // declared the winner a moment ago. Both Avatars fell at once → the game is a DRAW (rulebook:
    // the win needs to vanquish ALL opposing Avatars, and here both conditions are met together).
    if (avatar && state.winner !== null && state.winner === avatar.controller) {
      state.winner = null
      state.draw = true
      pushLog(state, null, 'Both Avatars fall at once — the game is a draw!')
    }
    return
  }
  if (!avatar) return
  state.winner = opponent(avatar.controller)
  state.phase = 'over'
  pushLog(state, sourcePlayer, `Death blow! ${avatar.name} is defeated.`)
}

/** Collect every "sacrifice instead of dying" offer from sites the dying Avatar's
 *  controller owns (Altar of Malachai). If any exist, prompt the controller and
 *  return true (the death is deferred until they answer). */
function offerAvatarDeathSave(state: GameState, avatar: UnitState, sourcePlayer: PlayerId): boolean {
  const offers: DeathSaveOffer[] = []
  for (const site of Object.values(state.sites)) {
    const hook = getScript(site.name)?.avatarDeathSave
    if (!hook || site.isRubble || site.controller !== avatar.controller || siteSilenced(state, site)) continue
    for (const uid of hook(state, site.id, avatar)) {
      const u = state.units[uid]
      if (u) offers.push({ siteId: site.id, unitId: uid, label: `${u.name} ${squareLabel(u.x, u.y)}` })
    }
  }
  if (!offers.length) return false
  pushPrompt(state, {
    player: avatar.controller,
    kind: 'yesNo',
    title: 'Death blow! Sacrifice a minion on your Altar of Malachai to survive?',
    data: {},
    cont: 'avatar:deathSaveAsk',
    ctx: { avatarId: avatar.id, sourcePlayer, offers },
  })
  return true
}

/** Perform the sacrifice: spend the Altar, kill the chosen minion (a real death →
 *  Deathrites fire), and the Avatar lives on (still at death's door). */
function altarSacrifice(state: GameState, siteId: string, unitId: string, avatarId: string, sourcePlayer: PlayerId): void {
  const site = state.sites[siteId]
  const u = state.units[unitId]
  const avatar = state.units[avatarId]
  if (!site || !u || !avatar) return finalizeAvatarDeath(state, avatarId, sourcePlayer)
  ;(site as any).altarUsed = true
  pushLog(state, avatar.controller, `${u.name} is sacrificed on the ${site.name} — the death blow is averted!`)
  // a sacrifice is a forced self-kill that bypasses "can't be destroyed" (The Doom of Dilmun)
  const prevSac = state.flow?.sacrificing
  state.flow = state.flow ?? {}
  state.flow.sacrificing = u.id
  killUnit(state, u.id)
  state.flow.sacrificing = prevSac
  checkStateBased(state)
}

registerCont('avatar:deathSaveAsk', (state, ctx: { avatarId: string; sourcePlayer: PlayerId; offers: DeathSaveOffer[] }, choice) => {
  if (!choice) return finalizeAvatarDeath(state, ctx.avatarId, ctx.sourcePlayer)
  // re-validate: the minion may have moved off / the Altar may already be spent
  const valid = ctx.offers.filter(
    (o) => state.units[o.unitId] && state.sites[o.siteId] && !(state.sites[o.siteId] as any).altarUsed,
  )
  if (!valid.length) return finalizeAvatarDeath(state, ctx.avatarId, ctx.sourcePlayer)
  if (valid.length === 1) return altarSacrifice(state, valid[0].siteId, valid[0].unitId, ctx.avatarId, ctx.sourcePlayer)
  const avatar = state.units[ctx.avatarId]
  pushPrompt(state, {
    player: avatar?.controller ?? ctx.sourcePlayer,
    kind: 'chooseOption',
    title: 'Sacrifice which minion?',
    data: { options: valid.map((o, i) => `${i + 1}. ${o.label}`) },
    cont: 'avatar:deathSavePick',
    ctx: { avatarId: ctx.avatarId, sourcePlayer: ctx.sourcePlayer, offers: valid },
  })
})

registerCont('avatar:deathSavePick', (state, ctx: { avatarId: string; sourcePlayer: PlayerId; offers: DeathSaveOffer[] }, choice) => {
  const idx = ctx.offers.findIndex((o, i) => `${i + 1}. ${o.label}` === choice)
  const pick = idx >= 0 ? ctx.offers[idx] : undefined
  if (!pick || !state.units[pick.unitId]) return finalizeAvatarDeath(state, ctx.avatarId, ctx.sourcePlayer)
  altarSacrifice(state, pick.siteId, pick.unitId, ctx.avatarId, ctx.sourcePlayer)
})

// Mortal Soil: banish the chosen cemetery minion; the affected site's damage was
// already prevented by the deferral (return true from affectedSiteDamage).
registerCont('mortalSoil:banish', (state, ctx: { auraId: string; minionIds: string[] }, choice) => {
  const idxs = Array.isArray(choice) ? choice : []
  const i = typeof idxs[0] === 'number' ? idxs[0] : 0
  const aura = state.auras[ctx.auraId]
  if (!aura) return
  const id = ctx.minionIds[i] ?? ctx.minionIds[0]
  const p = state.players[aura.controller]
  const ci = id ? p.cemetery.indexOf(id) : -1
  if (ci >= 0) {
    p.cemetery.splice(ci, 1)
    p.banished.push(id)
    pushLog(state, aura.controller, `${state.cards[id].name} is fed to the Mortal Soil — the site is spared.`)
  }
})

export function dealDamage(state: GameState, target: TargetRef, n: number, sourcePlayer: PlayerId, source?: DamageSource): void {
  if ('unit' in target) {
    const unit = state.units[target.unit]
    if (unit) dealDamageToUnit(state, unit, n, sourcePlayer, source ? { source } : undefined)
  } else if ('site' in target) {
    const site = state.sites[target.site]
    if (!site) return
    if (checkWard(state, site, sourcePlayer, site.controller)) {
      pushLog(state, sourcePlayer, `${site.name}'s ward breaks.`)
      return
    }
    // prevention/modification layer (Mortal Soil)
    for (const r of Object.values(state.auras)) {
      const mod = getScript(r.name)?.siteDamageModifier
      if (mod) n = mod(state, r.id, site, n, source)
    }
    for (const a of Object.values(state.artifacts)) {
      const mod = artScript(state, a)?.siteDamageModifier // silenced artifact: no damage modifier
      if (mod) n = mod(state, a.id, site, n, source)
    }
    if (n <= 0) return
    // affected-site prevention that may PROMPT (Mortal Soil): fired only for sites the
    // aura affects. If it handles the damage (prevents now, or defers via a prompt),
    // stop here — the damage is not applied.
    for (const r of Object.values(state.auras)) {
      const prevent = getScript(r.name)?.affectedSiteDamage
      if (prevent && prevent(state, r.id, site, n, sourcePlayer, source)) return
    }
    // City of Souls: the enemy may redirect the site damage to any unit
    const redirect = getScript(site.name)?.siteDamageRedirect
    if (site.controller !== null && sourcePlayer !== site.controller && (redirect === true || (typeof redirect === 'function' && redirect(state, site)))) {
      pushPrompt(state, {
        player: sourcePlayer,
        kind: 'yesNo',
        title: `Redirect the ${n} damage from ${site.name} to a unit?`,
        data: {},
        cont: 'site:redirect',
        // the site's controller and name ride along: the strike already landed even if the site is gone by
        // the time this is answered (Realm-Eater destroys what it successfully attacks)
        ctx: { siteId: site.id, n, sourcePlayer, controller: site.controller, name: site.name },
      })
      return
    }
    // damaging a site causes its controller to LOSE that much life (not damage)
    if (site.controller !== null) {
      loseLife(state, site.controller, n, false)
      emitEvent(state, 'onLifeLost', site.controller, n, source ?? { player: sourcePlayer, kind: 'effect' })
      pushLog(state, sourcePlayer, `${site.name} is struck for ${n}.`)
    }
    // "when this site is damaged" triggers (City of Glass, Wizard's Den)
    if (state.sites[site.id]) emitEvent(state, 'onSiteDamaged', site, n, sourcePlayer, source)
  }
}

/** a carried artifact that pins its bearer against all modification (Tabula Rasa) */
function carriedUnmodifiable(state: GameState, unit: UnitState): boolean {
  return unit.carrying.some((id) => {
    const art = state.artifacts[id]
    return !!art && !!getScript(art.name)?.bearerUnmodifiable
  })
}

export function loseLife(state: GameState, player: PlayerId, n: number, emit = true): void {
  if (n <= 0) return
  const avatar = avatarOf(state, player)
  if (emit) emitEvent(state, 'onLifeLost', player, n, null)
  if (avatar.deathsDoor) return // life loss cannot deliver a death blow
  if (state.flow?.lifeLost) state.flow.lifeLost[player] = (state.flow.lifeLost[player] ?? 0) + n
  avatar.life = Math.max(0, (avatar.life ?? 0) - n)
  pushLog(state, player, `${state.players[player].name} loses ${n} life (now ${avatar.life}).`)
  if (avatar.life === 0) {
    avatar.deathsDoor = true
    avatar.doorTurn = state.turn
    pushLog(state, null, `${avatar.name} is at death's door!`)
    // arriving at death's door fires the trigger whether the 0 came from damage OR life loss
    // (site attacks) — Mount Ussar Sanctuary's "flee here and gain Ward" was missing this.
    emitEvent(state, 'onDeathsDoor', avatar)
    // Friends until the end — Tawny dealt the blow that put the enemy Avatar at death's door
    const hitter = state.flow?.lastHitBy?.unitId === avatar.id ? state.units[state.flow.lastHitBy.attackerId] : null
    if (hitter?.name === 'Tawny' && hitter.controller !== player) awardAchievement(state, 'friends-until-end', hitter.controller)
  }
}

/** Can't player `by` move this unit by force? "Can't be moved by force" (`immovable`: Iron Man Talus,
 *  Talamh Dreig) stops ANY forced movement — its controller's own Blink, push or ride included; a nearby
 *  Old Salt Anchorman ally stops only ENEMY spells and abilities. Neither stops a unit's own step
 *  (takeOwnStep: lures, "take a step"). */
export function moveProtected(state: GameState, unit: UnitState, by: PlayerId): boolean {
  if (getScript(unit.name)?.immovable && !abilitiesOff(state, unit)) return true
  if (by === unit.controller) return false
  for (const o of Object.values(state.units)) {
    if (o.controller !== unit.controller) continue
    const f = getScript(o.name)?.protectsAlliesFromMoves
    if (f && !abilitiesOff(state, o) && f(state, o.id, unit)) return true
  }
  return false
}

/** central submerge: honors submerge-protection (Driftwood Marrows) and drowns
 *  units that can't exist underwater. Returns true if the unit went under. Being forced under is forced
 *  movement (surface to underwater is another location), so `by`'s effect can't submerge a unit it
 *  can't move by force (moveProtected). */
export function trySubmerge(state: GameState, unit: UnitState, by: PlayerId): boolean {
  if (unit.isAvatar || unit.region === 'underwater') return false
  if (moveProtected(state, unit, by)) {
    pushLog(state, unit.controller, `${unit.name} holds its ground — it can't be dragged under.`)
    return false
  }
  // Cage of Sidrak: only a teleport takes a locked minion out — being dragged under is not one
  if ((state.flow?.cagedUnits ?? []).some((c: { unitId: string }) => c.unitId === unit.id)) {
    pushLog(state, unit.controller, `${unit.name} is locked in the Cage of Sidrak — force alone can't free it.`)
    return false
  }
  // A forced submerge fails on a unit occupying any land site (Codex, Submerge) — only a water
  // site has an underwater level to sink into; an oversized unit needs its WHOLE footprint on water.
  // It does NOT drown here — the effect simply fails to move it.
  if (!footprintAllTerrain(state, unit, 'water')) {
    pushLog(state, unit.controller, occupiedSquares(unit).length > 1
      ? `${unit.name} is too large to submerge across mixed terrain.`
      : `${unit.name} stands on land — it can't be submerged.`)
    return false
  }
  for (const o of Object.values(state.units)) {
    if (o.controller !== unit.controller) continue
    const f = getScript(o.name)?.protectsAlliesFromSubmerge
    if (f && !abilitiesOff(state, o) && f(state, o.id, unit)) {
      pushLog(state, unit.controller, `${unit.name} clings on — it can't be submerged.`)
      return false
    }
  }
  for (const artId of unit.carrying) {
    const art = state.artifacts[artId]
    if (art && artScript(state, art)?.protectsAlliesFromSubmerge) {
      pushLog(state, unit.controller, `${unit.name} clings on — it can't be submerged.`)
      return false
    }
  }
  unit.region = 'underwater'
  syncCarried(state, unit) // its carried artifacts (and swallowed cargo) go under with it; riders on top stay
  if (!canExistIn(state, unit, 'underwater', unit.x, unit.y)) {
    pushLog(state, null, `${unit.name} drowns!`)
    const snapshot = { ...unit }
    killUnit(state, unit.id)
    checkStateBased(state)
    emitEvent(state, 'onDrowned', snapshot)
  }
  return true
}

/** A strike is an interaction with the realm (rulebook: a unit interacts "if it strikes, deals damage,
 *  casts a spell, or activates a special ability"), and a stealth mark "is lost AFTER the minion
 *  interacts" — so once an effect's strikes are dealt, the striker loses Stealth (and can't Drop this
 *  turn). An Infiltrated minion thus returns to its owner on the next state-based check. */
function strikerInteracted(state: GameState, striker: UnitState): void {
  if (!state.units[striker.id]) return
  striker.interactedTurn = state.turn
  if (striker.stealth) {
    striker.stealth = false
    pushLog(state, striker.controller, `${striker.name} loses Stealth.`)
  }
}

/** The unbroken Lances a unit carries: each adds +1 to its next strike against units, then breaks. */
function heldLances(state: GameState, unit: UnitState): string[] {
  return unit.carrying.filter((id) => state.artifacts[id]?.name === 'Lance' && !state.artifacts[id].counters?.broken)
}

function breakLances(state: GameState, unit: UnitState, lances: string[]): void {
  if (!lances.length) return
  for (const lanceId of lances) {
    unit.carrying = unit.carrying.filter((id) => id !== lanceId)
    delete state.artifacts[lanceId]
  }
  pushLog(state, unit.controller, `${unit.name}'s lance${lances.length > 1 ? 's' : ''} shatter${lances.length > 1 ? '' : 's'} after the blow.`)
}

/** Strike each of `targetIds` with the striker SIMULTANEOUSLY (rulebook/FAQ: a "strike
 *  each enemy" effect deals all its strikes at once — Whirling Blades, Falling Star, …).
 *  So: fire each "when this strikes" hook, apply ALL the damage, THEN resolve deaths
 *  together, THEN each survived-struck / kill trigger. Never prompts, never picks an order.
 *  De-dupe the caller's list first if the same unit could appear twice (each is struck once). */
export function strikeAllSimultaneous(state: GameState, strikerId: string, targetIds: string[], controller: PlayerId): void {
  const striker = state.units[strikerId]
  // a disabled unit cannot strike, for any effect (Codex) — the same rule as ctx.strike
  if (!striker || isDisabled(state, striker)) return
  const targets = [...new Set(targetIds)].filter((id) => id !== strikerId && state.units[id]).map((id) => state.units[id]!)
  if (!targets.length) return
  const kw = effKeywords(state, striker)
  // a Lance adds +1 to each of these strikes against units, then breaks
  const lances = heldLances(state, striker)
  const power = effAttack(state, striker) + lances.length
  const lethalVs = !striker.silenced ? getScript(striker.name)?.lethalVs : undefined
  const strikeHook = !striker.silenced ? getScript(striker.name)?.onStrike : undefined
  // 1. "whenever this strikes" fires for each target (a strike is an action, even at 0 power)
  for (const tu of targets) if (strikeHook && state.units[tu.id]) strikeHook(makeCtx(state, striker.id, striker.controller, []), tu)
  // 2. apply ALL damage before any death resolves — the strikes are simultaneous
  const snaps = targets.map((t) => ({ ...t }))
  for (const tu of targets) {
    if (!state.units[tu.id]) continue
    if (tu.isAvatar) emitEvent(state, 'onAllyStrikesAvatar', striker, tu)
    if (power > 0) {
      dealDamageToUnit(state, tu, power, controller, {
        lethal: (kw.lethal || !!lethalVs?.(state, striker, tu)) && !tu.isAvatar,
        source: { player: controller, kind: 'strike', attackerId: striker.id, name: striker.name },
      })
    }
  }
  breakLances(state, striker, lances)
  checkStateBased(state) // simultaneous deaths
  // 3. per target: "when struck" (survivors) or kill triggers (the fallen)
  for (const snap of snaps) {
    const survivor = state.units[snap.id]
    if (survivor) {
      const s = getScript(survivor.name)
      if (s?.onSelfStruck && !survivor.silenced && !isDisabled(state, survivor)) s.onSelfStruck(makeCtx(state, survivor.id, survivor.controller, []), striker)
    } else {
      if (state.units[strikerId]) striker.counters = { ...striker.counters, everKilled: 1 }
      const killHook = !striker.silenced ? getScript(striker.name)?.onKill : undefined
      if (killHook) killHook(makeCtx(state, striker.id, striker.controller, [], undefined, undefined, undefined, striker.name), snap as UnitState)
      emitEvent(state, 'onUnitKilled', snap, striker)
    }
  }
  strikerInteracted(state, striker) // after ALL the strikes — they were dealt by a still-stealthed minion
  checkStateBased(state)
}

/** healing multipliers stack per source, floored at each step: one River of
 *  Blood (×0.5) halves, two quarter, and a ×0 source shuts healing off entirely */
export function applyHealingModifier(state: GameState, n: number): number {
  const apply = (mult: number | undefined) => {
    if (mult !== undefined) n = Math.floor(n * mult)
  }
  for (const s of Object.values(state.sites)) {
    const mult = getScript(s.name)?.healingMultiplier
    if (mult !== undefined && !s.isRubble && s.controller !== null && !siteSilenced(state, s)) apply(mult)
  }
  for (const u of Object.values(state.units)) {
    const mult = getScript(u.name)?.healingMultiplier
    if (mult !== undefined && !abilitiesOff(state, u)) apply(mult)
  }
  for (const a of Object.values(state.artifacts)) apply(artScript(state, a)?.healingMultiplier) // silenced → no heal mult
  for (const r of Object.values(state.auras)) apply(getScript(r.name)?.healingMultiplier)
  return n
}

/** Sphere of Animosity & kin: is the square (x,y) inside an aura that traps avatars? A trapped
 *  avatar "can't leave, heal, or be defended" — every one of those code paths funnels through this
 *  single check so no movement route (normal step, forced drag, teleport/blaze) can slip past it. */
export function avatarTrappedAt(state: GameState, x: number, y: number): boolean {
  for (const r of Object.values(state.auras)) {
    if (getScript(r.name)?.auraTrapsAvatars && r.squares.some((s) => s.x === x && s.y === y)) return true
  }
  return false
}

/** Would relocating `unit` to (toX,toY) break a Sphere-of-Animosity trap it currently sits in?
 *  FAQ: a trapped avatar "can't enter locations not occupied by the Sphere — [it] can't move to
 *  those locations, or be moved by force." So a step OR any forced move (pull/push/teleport/swap/
 *  drag) to a square OUTSIDE the trap is illegal, while moving to another trap-occupied square is
 *  fine. Non-avatars, and avatars not under a trap, are never blocked. */
export function avatarTrapBlocksMove(state: GameState, unit: UnitState, toX: number, toY: number): boolean {
  if (!unit.isAvatar) return false
  for (const r of Object.values(state.auras)) {
    if (!getScript(r.name)?.auraTrapsAvatars) continue
    if (!r.squares.some((s) => s.x === unit.x && s.y === unit.y)) continue // not under this trap
    if (!r.squares.some((s) => s.x === toX && s.y === toY)) return true // destination escapes it
  }
  return false
}

export function gainLife(state: GameState, player: PlayerId, n: number): void {
  const avatar = avatarOf(state, player)
  // Sphere of Animosity: trapped avatars can't heal
  if (avatarTrappedAt(state, avatar.x, avatar.y)) {
    pushLog(state, player, `${avatar.name} cannot heal inside the Sphere of Animosity.`)
    return
  }
  n = applyHealingModifier(state, n)
  if (avatar.deathsDoor || n <= 0) return
  // maximum life can be overridden by effects (e.g. Deathwish halves it)
  const max = avatar.counters?.maxLife ?? getCard(avatar.name).life ?? 20
  const before = avatar.life ?? 0
  avatar.life = Math.min(max, before + n)
  recordLifeGain(state, avatar.id, avatar.life - before)
  pushLog(state, player, `${state.players[player].name} gains ${n} life (now ${avatar.life}).`)
}

export function healUnit(state: GameState, unitId: string, n: number): void {
  const unit = state.units[unitId]
  if (!unit) return
  n = applyHealingModifier(state, n)
  unit.damage = Math.max(0, unit.damage - n)
}

// Units currently mid-death. A deathrite runs while its unit still sits in the
// realm with lethal damage (it isn't removed until the deathrite finishes), so a
// deathrite that calls checkStateBased — e.g. Accursed Albatross — would otherwise
// re-detect the same lethal unit and recurse forever, softlocking the game. This
// transient set (cleared as the synchronous kill unwinds) makes killUnit re-entrant
// for the SAME unit a no-op.
const dyingUnits = new Set<string>()
// re-entrancy depth for checkStateBased: kill-credit (flow.damageCredit) is scoped to the
// current damage EVENT, so we wipe it once a settle FULLY completes (survivors weren't killed by
// it). Only at the TOP level — a deathrite's nested settle mustn't clear a co-dying unit's credit.
let sbDepth = 0

export function killUnit(state: GameState, unitId: string): void {
  const unit = state.units[unitId]
  if (!unit || unit.isAvatar) return
  // Blaze of Glory: the champion doesn't die until its fights are done
  if (state.flow?.undying === unitId) return
  // its death is already resolving behind a prompt (an async deathrite still landing) — the unit lingers
  // in the realm until that finishes, so don't re-process it (completeDeferredDeaths will finalize it).
  if ((state.flow?.deathResolving ?? []).includes(unitId)) return
  // already being killed (a deathrite re-entered via checkStateBased) → don't recurse
  if (dyingUnits.has(unitId)) return
  // death-replacement effects (Gilded Aegis, Lady Iseult...) get first say
  for (const u of Object.values(state.units)) {
    const would = getScript(u.name)?.onWouldDie
    if (would && !abilitiesOff(state, u) && would(state, u.id, unit)) return
  }
  for (const a of Object.values(state.artifacts)) {
    const would = artScript(state, a)?.onWouldDie // silenced artifact can't replace a death
    if (would && would(state, a.id, unit)) return
  }
  // a killer that already left the realm in the same simultaneous exchange still replaces its victim's
  // death (Grim Reaper traded with a Lethal minion), found through the kill credit's snapshots
  for (const d of (state.flow?.damageCredit?.[unitId] ?? []) as { id: string; name: string }[]) {
    if (state.units[d.id]) continue // live ones were asked above
    const sc = getScript(d.name)
    if (sc?.killReplacementOutlivesSelf && sc.onWouldDie?.(state, d.id, unit)) return
  }
  dyingUnits.add(unitId)
  try {
    // ---- KILL CREDIT (rulebook priority 1 damage > 2 magic > 3 ability). Priority 1: the units
    // that damaged THIS victim in the fatal event (flow.damageCredit — strikes + ability damage,
    // scoped to the current event by checkStateBased). Else the ambient action-credit (a Magic the
    // caster just resolved = 2, or an activated/triggered ability = 3). Only units; may be several.
    type KillerSnap = { id: string; x: number; y: number; region?: Region; controller: PlayerId }
    const dmg = (state.flow?.damageCredit?.[unitId] ?? []) as { id: string; name: string; x: number; y: number; region?: Region; controller: PlayerId; struck: boolean }[]
    let creditSnaps: KillerSnap[] = [] // {id,x,y,controller} — position SNAPSHOT (killer may have died in a trade)
    let creditNames: string[] = []
    let onKillHere: string[] = [] // killers whose everKilled/onKill we fire HERE (the strike path already did its own)
    if (dmg.length) {
      creditSnaps = dmg.map((d) => ({ id: d.id, x: d.x, y: d.y, region: d.region, controller: d.controller }))
      creditNames = dmg.map((d) => d.name)
      onKillHere = dmg.filter((d) => !d.struck).map((d) => d.id) // strikes/projectiles already fired onKill at their own site
    } else if (state.flow?.actionCredit?.unitIds?.length) {
      for (const id of state.flow.actionCredit.unitIds as string[]) {
        const u = state.units[id]
        if (u) { creditSnaps.push({ id, x: u.x, y: u.y, region: u.region, controller: u.controller }); creditNames.push(u.name) }
      }
      onKillHere = state.flow.actionCredit.unitIds
    }
    const creditIds = creditSnaps.map((s) => s.id)
    state.flow = state.flow ?? {}
    state.flow.killerByVictim = state.flow.killerByVictim ?? {}
    if (creditSnaps.length) state.flow.killerByVictim[unitId] = creditSnaps // read by the deathrite below (Albatross)
    const promptsBefore = state.prompts.length // to detect an ASYNC deathrite/echo (one that raises a prompt)
    // a snapshot taken BEFORE the deathrite: a rite that takes the card elsewhere (Sir Tom Thumb's "Return
    // to hand") doesn't undo the death — "dies nearby" triggers still see it, held artifacts included
    const death: DeathRecord = { creditNames, creditIds, onKillHere, snap: { ...unit, carrying: [...unit.carrying] } }
    // deathrite fires before the unit leaves the realm — but a DISABLED minion "loses all
    // abilities" (rulebook glossary), so a disabled unit's Deathrite does NOT trigger.
    const script = getScript(unit.name)
    if (script?.deathrite && !unit.silenced && !isDisabled(state, unit)) {
      pushLog(state, unit.controller, `${unit.name}'s deathrite triggers.`)
      script.deathrite(makeCtx(state, unit.id, unit.controller, []))
      // the deathrite may have moved the unit out of the realm itself (e.g. a bounce) — it still died
      if (!state.units[unitId]) { afterDeath(state, death.snap!, death); return }
    }
    // The Geistwood: genesis abilities here are also deathrite abilities (a disabled unit
    // loses all abilities, so this death-echo doesn't fire for one either). A site's "here"
    // covers its subsurface too, so this fires for a minion dying burrowed/submerged at the site.
    if (script?.genesis && !unit.silenced && !isDisabled(state, unit)) {
      const haunted = Object.values(state.sites).some(
        (s) =>
          getScript(s.name)?.siteGenesisAlsoDeathrite &&
          !s.isRubble && s.controller !== null &&
          s.x === unit.x && s.y === unit.y && !siteSilenced(state, s),
      )
      if (haunted) {
        pushLog(state, unit.controller, `The Geistwood echoes ${unit.name}'s genesis as it dies.`)
        runCont(state, 'geistwood:echo', { unitId: unit.id, player: unit.controller, picked: [] }) // casting.ts: picks its targets first
        if (!state.units[unitId]) { afterDeath(state, death.snap!, death); return }
      }
    }
    // Async deathrite/echo (it raised a prompt): the unit must stay in the realm until the rite fully
    // resolves — so its strike lands while the striker still exists (rulebook: a deathrite applies
    // BEFORE the unit leaves the realm). Defer the removal; the applyAction boundary finalizes the death
    // (completeDeferredDeaths) once the prompt chain — including the strike's own defend window — clears.
    if (state.prompts.length > promptsBefore) {
      state.flow.deathResolving = [...(state.flow.deathResolving ?? []), unitId]
      state.flow.pendingDeaths = [...(state.flow.pendingDeaths ?? []), { unitId, death }]
      return
    }
    finalizeDeath(state, unitId, death)
  } finally {
    dyingUnits.delete(unitId)
  }
}

type DeathRecord = { creditNames: string[]; creditIds: string[]; onKillHere: string[]; snap?: UnitState }

// Artifacts a dying unit was holding → that unit's controller. Its death drops them (uncontrolled) before
// onAnyDeath fires, but a held "whenever a minion dies nearby" relic (Alabaster Box, Bleeding Skull) sees
// its own bearer's death under the control it had as that death happened.
let droppedByDeath: Map<string, PlayerId> | null = null

/** Remove a dead unit from the realm and run its post-death bookkeeping (cemetery, death tracking,
 *  killer onKill/everKilled, onAnyDeath). Split out of killUnit so it can run synchronously OR — when
 *  the deathrite raised a prompt — deferred until that prompt chain resolves. */
function finalizeDeath(state: GameState, unitId: string, death: DeathRecord): void {
  const unit = state.units[unitId]
  if (!unit) {
    // an async deathrite took the card out of the realm itself (a bounce answered later) — it still died
    if (death.snap) afterDeath(state, death.snap, death)
    return
  }
  const held = [...unit.carrying]
  removeUnitFromRealm(state, unitId)
  // a kill effect already claimed the body while its Deathrite was asking (Blunderbore: banish it)
  const banishIt = ((state.flow?.banishOnDeath ?? []) as string[]).includes(unitId)
  if (banishIt) {
    state.flow.banishOnDeath = (state.flow.banishOnDeath as string[]).filter((id) => id !== unitId)
    if (!state.cards[unit.cardId]?.isToken) state.players[unit.owner].banished.push(unit.cardId)
  } else toCemetery(state, unit.cardId)
  delete state.units[unitId]
  afterDeath(state, { ...unit, carrying: held }, death)
}

/** the bookkeeping of a death once the unit has left the realm: log, death tracking, kill credit,
 *  onAnyDeath. `unit` is a snapshot of the victim (with what it was carrying as it died). */
function afterDeath(state: GameState, unit: UnitState, death: DeathRecord): void {
  pushLog(state, null, `${unit.name} dies.${death.creditNames.length ? ` (killed by ${joinNames(death.creditNames)})` : ''}`)
  // per-turn death tracking with killer attribution (Keening Banshee, Bitter Departed, Megalurker...)
  state.flow = state.flow ?? {}
  const hit = state.flow.lastHitBy?.unitId === unit.id ? state.flow.lastHitBy : null
  state.flow.diedThisTurn = [
    ...(state.flow.diedThisTurn ?? []),
    { name: unit.name, controller: unit.controller, x: unit.x, y: unit.y, killerId: death.creditIds[0] ?? hit?.attackerId ?? null },
  ]
  // credit the combat strike-path didn't (ability/magic kills): everKilled + the killer's onKill hook
  for (const kid of death.onKillHere) {
    const k = state.units[kid]
    if (!k) continue
    k.counters = { ...k.counters, everKilled: 1 }
    const hook = getScript(k.name)?.onKill
    if (hook && !abilitiesOff(state, k)) hook(makeCtx(state, k.id, k.controller, []), unit)
  }
  trackDeathAchievements(state, unit, death)
  const prevDropped = droppedByDeath
  droppedByDeath = new Map(unit.carrying.map((id) => [id, unit.controller]))
  try {
    emitEvent(state, 'onAnyDeath', { ...unit })
  } finally { droppedByDeath = prevDropped }
}

/** Achievements that key off a KILL and its cause — resolved here where the victim + killer credit
 *  are both known. `unit` is the just-removed victim (its snapshot is still valid). */
function trackDeathAchievements(state: GameState, unit: UnitState, death: DeathRecord): void {
  try {
    // I'm the real one — an Evil Twin kills the minion it copied, or that original kills the twin
    for (const pair of (state.flow?.evilTwins ?? []) as { twinId: string; originalId: string }[]) {
      const twinDied = unit.id === pair.twinId && death.creditIds.includes(pair.originalId)
      const origDied = unit.id === pair.originalId && death.creditIds.includes(pair.twinId)
      if (twinDied || origDied) {
        const killerId = twinDied ? pair.originalId : pair.twinId
        awardAchievement(state, 'the-real-one', state.units[killerId]?.controller ?? opponent(unit.controller))
      }
    }
    // All just for this — a subsurface Root Spider killed by an attacker granted (non-printed) Burrowing
    if (unit.name === 'Root Spider' && (unit.region === 'underground' || unit.region === 'underwater')) {
      for (const kid of death.creditIds) {
        const k = state.units[kid]
        const grantedBurrow = (k?.modifiers ?? []).some((m) => m.kind === 'keyword' && !m.remove && m.keyword === 'burrowing')
        if (k && grantedBurrow) awardAchievement(state, 'all-just-for-this', k.controller)
      }
    }
    // Linger that! — in one turn, destroy Those Who Linger, its raised Ghoul, and that Ghoul's Skeleton
    const isTwl = unit.name === 'Those Who Linger'
    const isGhoul = unit.name === 'Ghoul' && !!unit.counters?.lingering
    const isSkel = unit.name === 'Skeleton' && !!unit.counters?.lingerSkel
    if (isTwl || isGhoul || isSkel) {
      const f = (state.flow ??= {})
      let t = f.lingerKill as { turn: number; twl?: boolean; ghoul?: boolean; skel?: boolean; seat: PlayerId } | undefined
      if (!t || t.turn !== state.turn) t = f.lingerKill = { turn: state.turn, seat: opponent(unit.controller) }
      if (isTwl) t.twl = true
      if (isGhoul) t.ghoul = true
      if (isSkel) t.skel = true
      if (t.twl && t.ghoul && t.skel) awardAchievement(state, 'linger-that', t.seat)
    }
  } catch { /* cosmetic */ }
}

/** Finalize deaths deferred because their deathrite raised a prompt — the striker stayed in the realm
 *  until the rite fully resolved. Call at the applyAction boundary once the prompt queue is clear. */
/** True if `unit` is still on the board but already DOOMED — it will be removed at the next
 *  state-based check and must never be offered as the (only) candidate of a MANDATORY "choose a unit"
 *  prompt, or answering it soft-locks once it vanishes. Two deferral routes leave a doomed unit in
 *  `state.units`: (1) its death is parked behind a prompt/async-deathrite (`flow.pendingDeaths` /
 *  `deathResolving`), or (2) it has accrued LETHAL damage inside an open damage event or combat batch
 *  (deaths deferred to the event/batch close — see [[simultaneous-damage-events]]) and so isn't in
 *  pendingDeaths yet. Uses the same lethal test as checkStateBased (damage ≥ effDefence). */
export function isDyingUnit(state: GameState, unit: UnitState): boolean {
  if (unit.isAvatar) return false // avatars go to death's door, never removed here
  if (((state.flow?.pendingDeaths ?? []) as { unitId: string }[]).some((d) => d.unitId === unit.id)) return true
  if (((state.flow?.deathResolving ?? []) as string[]).includes(unit.id)) return true
  if (((state.flow?.lethalDoomed ?? []) as string[]).includes(unit.id)) return true
  const def = effDefence(state, unit)
  return unit.damage > 0 && def >= 0 && unit.damage >= def
}

export function completeDeferredDeaths(state: GameState): void {
  if (state.prompts.length > 0) return
  const pending = state.flow?.pendingDeaths as { unitId: string; death: DeathRecord }[] | undefined
  if (!pending?.length) return
  state.flow!.pendingDeaths = []
  state.flow!.deathResolving = []
  for (const p of pending) finalizeDeath(state, p.unitId, p.death)
  checkStateBased(state)
}

/** notify every scripted card in play about a game event */
type EventHook = 'onAnyDeath' | 'onSiteAttackedSuccessfully' | 'onUnitEnters' | 'onSpellCast' | 'onXCostPaid' | 'onUnitEntersSquare' | 'onCardDrawn' | 'onUnitTapped' | 'onAllyStrikesAvatar' | 'onSitePlayed' | 'onUnitAttacked' | 'onUnitKilled' | 'onSiteDamaged' | 'onUnitDamaged' | 'onLifeLost' | 'onDeathsDoor' | 'onAllyDefends' | 'onDrowned'

export function emitEvent(state: GameState, hook: EventHook, ...args: any[]): void {
  emitEventWhere(state, undefined, hook, ...args)
}

// Units that fell in the same simultaneous moment as the event being emitted (a fight's strikes): Codex
// Fight resolves "kill" effects BEFORE dead minions are placed, so their abilities still hear it.
let fallenListeners: UnitState[] = []

/** emitEvent that the given just-fallen units (pre-death snapshots) also hear — see fallenListeners */
export function emitEventWithFallen(state: GameState, fallen: UnitState[], hook: EventHook, ...args: any[]): void {
  const prev = fallenListeners
  fallenListeners = fallen.filter((u) => !state.units[u.id])
  try { emitEventWhere(state, undefined, hook, ...args) } finally { fallenListeners = prev }
}

/** a unit that died but whose removal is parked behind its own Deathrite's question (see killUnit):
 *  it is still on the board, yet it was killed all the same */
export function deathPending(state: GameState, unitId: string): boolean {
  return ((state.flow?.pendingDeaths ?? []) as { unitId: string }[]).some((d) => d.unitId === unitId) ||
    ((state.flow?.deathResolving ?? []) as string[]).includes(unitId)
}

/** emitEvent, keeping only the listeners whose controller `keep` accepts */
export function emitEventWhere(
  state: GameState,
  keep: ((controller: PlayerId) => boolean) | undefined,
  hook: EventHook,
  ...args: any[]
): void {
  const listeners: TriggerListener[] = []
  // hook first: only cards that handle this event can be listeners, so skip the silence/disable
  // scans (board-wide, per entity) for everything else. Those checks are pure, so the snapshot of
  // who listens — taken before any handler runs — is unchanged.
  const handles = (name: string) => !!(getScript(name) as any)?.[hook]
  for (const u of Object.values(state.units)) {
    // a silenced OR disabled unit has no triggered abilities (Codex). isDisabled already exempts a unit
    // that is itself entering/acting/in a battle, so its own on-entry/strike triggers still fire.
    if (handles(u.name) && !u.silenced && (!isDisabled(state, u) || getScript(u.name)?.hearsWhileDisabled?.includes(hook))) listeners.push({ id: u.id, name: u.name, controller: u.controller })
  }
  for (const u of fallenListeners) {
    if (handles(u.name) && !u.silenced && !u.disabled) listeners.push({ id: u.id, name: u.name, controller: u.controller, fallen: true })
  }
  for (const s of Object.values(state.sites)) {
    if (s.controller !== null && handles(s.name) && !siteSilenced(state, s)) listeners.push({ id: s.id, name: s.name, controller: s.controller })
  }
  for (const a of Object.values(state.artifacts)) {
    // an uncontrolled artifact only listens if its effect names no player — or if it was just dropped by
    // the dying bearer this onAnyDeath is about (it was still held as the death happened)
    const controller = artifactActor(state, a) ?? (hook === 'onAnyDeath' ? droppedByDeath?.get(a.id) ?? null : null)
    if (controller !== null && handles(a.name) && !artifactSilenced(state, a)) listeners.push({ id: a.id, name: a.name, controller })
  }
  for (const r of Object.values(state.auras)) if (handles(r.name)) listeners.push({ id: r.id, name: r.name, controller: r.controller })
  // some cards listen from the cemetery (Bone Rabble, Scourge Zombies)
  for (const p of state.players) {
    const seen = new Set<string>()
    for (const cardId of p.cemetery) {
      const name = state.cards[cardId]?.name
      if (!name || seen.has(name)) continue
      seen.add(name)
      if (getScript(name)?.listensFromCemetery) listeners.push({ id: cardId, name, controller: p.id })
    }
  }
  // response spells listen from the HAND (Dodge Roll, Valor)
  for (const p of state.players) {
    const seen = new Set<string>()
    for (const cardId of p.hand) {
      const name = state.cards[cardId]?.name
      if (!name || seen.has(name)) continue
      seen.add(name)
      if (getScript(name)?.listensFromHand) listeners.push({ id: cardId, name, controller: p.id })
    }
  }
  // a unit "Protected from Sites" (Key to the City bearer, Yog-Sothoth) ignores site enter-triggers
  // aimed at it (Bottomless Pit's kill, Dark Alley's stealth, a flipped-Druid site's damage…) — the
  // entering unit is args[0] of onUnitEntersSquare, and these handlers only ever act on that mover.
  const enteringProtected =
    hook === 'onUnitEntersSquare' && args[0] && typeof args[0] === 'object' && 'carrying' in args[0]
      ? protectedFromSites(state, args[0] as UnitState)
      : false
  // Codex, Simultaneous Triggers: the active player adds theirs first, then the non-active player adds
  // theirs on top — so the NON-ACTIVE player's triggers resolve first. (Within one player, board order.)
  const active = state.activePlayer
  listeners.sort((a, b) => (a.controller === active ? 1 : 0) - (b.controller === active ? 1 : 0))
  const run = listeners.filter((l) => !(enteringProtected && state.sites[l.id]) && (!keep || keep(l.controller)))
  if (askTriggerOrder(state, hook, run, args)) return
  runTriggers(state, hook, run, args)
}

let dryRunning = 0

/** Would this trigger actually do something now? Run it on a copy of the game and see whether the copy
 *  changed (the log aside) or a question was asked — exact for every card, with no per-card predicate. */
function triggerActs(state: GameState, hook: string, l: TriggerListener, args: any[], before: string): boolean {
  const fn = (getScript(l.name) as any)?.[hook]
  if (!fn) return false
  const copy = cloneState(state)
  // a unit passed to the event is the copy's own unit
  const copyArgs = args.map((a) => (a && typeof a === 'object' && typeof a.id === 'string' && 'carrying' in a && copy.units[a.id]) || a)
  dryRunning++
  try {
    fn(makeCtx(copy, l.id, l.controller, []), ...copyArgs)
  } catch {
    return true // let the real run deal with it
  } finally {
    dryRunning--
  }
  return copy.prompts.length > state.prompts.length || fingerprint(copy) !== before
}

const fingerprint = (state: GameState): string => JSON.stringify({ ...state, log: undefined })

/** Codex, Simultaneous Triggers: "the active player adds all of their events first, in the order of their
 *  choice." When two or more of the active player's triggers would really act on this event, ask them for
 *  the order before anything resolves (the non-active player's still go first). true when it asked. */
function askTriggerOrder(state: GameState, hook: string, listeners: TriggerListener[], args: any[]): boolean {
  if (dryRunning) return false
  const active = state.activePlayer
  const own = listeners.filter((l) => l.controller === active)
  if (own.length < 2) return false
  const before = fingerprint(state)
  const acting = own.filter((l) => triggerActs(state, hook, l, args, before))
  if (acting.length < 2) return false
  const names = acting.map((l) => l.name)
  pushPrompt(state, {
    player: active,
    kind: 'orderCards',
    title: 'Order your simultaneous effects',
    data: {
      cards: names,
      labels: acting.map((l, i) => (names.filter((n) => n === names[i]).length > 1 ? `#${i + 1}` : '')),
      place: 'resolve',
    },
    cont: 'trigger:order',
    ctx: {
      hook,
      others: listeners.filter((l) => l.controller !== active),
      acting,
      idle: own.filter((l) => !acting.includes(l)),
      args,
    },
  })
  return true
}

registerCont('trigger:order', (state, c: { hook: string; others: TriggerListener[]; acting: TriggerListener[]; idle: TriggerListener[]; args: any[] }, choice) => {
  const order: number[] = []
  if (Array.isArray(choice)) for (const v of choice) if (Number.isInteger(v) && v >= 0 && v < c.acting.length && !order.includes(v)) order.push(v)
  for (let i = 0; i < c.acting.length; i++) if (!order.includes(i)) order.push(i)
  // the non-active player's resolve first, then the active player's in their order (idle ones after)
  const args = c.args.map((a) => (a && typeof a === 'object' && typeof a.id === 'string' && 'carrying' in a && state.units[a.id]) || a)
  runTriggers(state, c.hook, [...c.others, ...order.map((i) => c.acting[i]), ...c.idle], args)
})

type TriggerListener = { id: string; name: string; controller: PlayerId; fallen?: boolean }

/** Run event triggers in order, ONE AT A TIME: a trigger that asks something resolves completely before
 *  the next one runs, so the rest wait in flow.pendingTriggers (drained by runTurnSteps, ahead of any
 *  parked step — they belong to the event still resolving). */
function runTriggers(state: GameState, hook: string, listeners: TriggerListener[], args: any[]): void {
  for (let i = 0; i < listeners.length; i++) {
    const l = listeners[i]
    const fn = (getScript(l.name) as any)?.[hook]
    if (!fn) continue
    // the listener may have left play due to an earlier listener's effect
    const inZone = state.players.some((p) => p.cemetery.includes(l.id) || p.hand.includes(l.id))
    if (!l.fallen && !state.units[l.id] && !state.sites[l.id] && !state.artifacts[l.id] && !state.auras[l.id] && !inZone) continue
    const asked = state.prompts.length
    fn(makeCtx(state, l.id, l.controller, []), ...args)
    if (state.prompts.length > asked && i < listeners.length - 1) {
      state.flow = state.flow ?? {}
      state.flow.pendingTriggers = [{ hook, listeners: listeners.slice(i + 1), args }, ...((state.flow.pendingTriggers as unknown[] | undefined) ?? [])]
      return
    }
  }
}

/** the next parked group of event triggers (see runTriggers). A unit passed to the event is re-read
 *  from the board, in case it changed while the earlier trigger resolved. */
function runPendingTriggers(state: GameState): void {
  const group = (state.flow?.pendingTriggers as { hook: string; listeners: TriggerListener[]; args: any[] }[] | undefined)?.shift()
  if (!group) return
  const args = group.args.map((a) => (a && typeof a === 'object' && typeof a.id === 'string' && 'carrying' in a && state.units[a.id]) || a)
  runTriggers(state, group.hook, group.listeners, args)
}

/** a unit entered the realm by any means */
export function emitUnitEnters(state: GameState, unit: UnitState): void {
  // replacement effects first: the unit may never actually enter the realm
  // (Order of the White Wing — no genesis, no enter-triggers, no Lance)
  for (const u of Object.values(state.units)) {
    const f = getScript(u.name)?.interceptsUnitEnter
    if (f && u.id !== unit.id && !abilitiesOff(state, u) && f(state, u.id, unit)) {
      const card = state.cards[unit.cardId]
      delete state.units[unit.id]
      if (card && !card.isToken) state.players[card.owner].banished.push(card.id)
      pushLog(state, null, `${unit.name} is banished before it can enter the realm.`)
      return
    }
  }
  // "provides ①" cards grant their mana the moment they enter the realm,
  // just like sites (Cores FAQ; Älvalinne Dryads)
  const provides = getScript(unit.name)?.extraManaEachTurn
  if (provides && !abilitiesOff(state, unit)) {
    const n = typeof provides === 'function' ? provides(state, unit.id) : provides
    if (n > 0) {
      state.players[unit.controller].mana += n
      recordManaGain(state, unit.x, unit.y, unit.region, n) // Finwife/Dryad entering next to the avatar
      pushLog(state, unit.controller, `${unit.name} provides ${n} mana.`)
    }
  }
  emitEvent(state, 'onUnitEnters', unit)
  // Entering the realm also means entering its LOCATION: per the rulebook, a unit
  // "enters" a location when summoned/conjured there, not only when it moves in.
  // Fire onUnitEntersSquare with an off-board `from` (a non-real region) so
  // location-entry site effects (Dark Alley, Old Mortimer's Den, ...) trigger,
  // while region-transit triggers that test `from.region` (Ghost Ship's
  // void-emergence, Khamaseen Mummy's unburrow, Planar Gate) correctly do NOT.
  //
  // DEFER it for a SUMMON/conjure entry (the unit is flagged "entering" while its Genesis — and any
  // prompt the Genesis raises — resolves): the location trigger fires at settleEntering, AFTER the
  // Genesis has FULLY resolved. So a site that kills or relocates on entry (Bottomless Pit, Dark
  // Alley) can't pre-empt the entering minion's Genesis or its target selection. Non-entering emits
  // (a vanilla token appearing, a site transforming into a minion) have no Genesis and fire now.
  if (state.units[unit.id]) {
    const isEntering = ((state.flow?.entering as string[] | undefined) ?? []).includes(unit.id)
    if (isEntering) {
      // Codex, Simultaneous Triggers: entering, the minion's Genesis and every "enters here" trigger go
      // on the storyline together. The NON-ACTIVE player's resolve first — now (a Mariner's Curse can
      // drown the minion before its Genesis). Only the active player's own are held for after it.
      const active = state.activePlayer
      emitEventWhere(state, (c) => c !== active, 'onUnitEntersSquare', unit, { x: -1, y: -1, region: 'offboard' as Region })
      if (!state.units[unit.id]) return
      // Remember WHERE it entered. If its Genesis then moves it off this square (Hotwheel rolling
      // forward), each move already fires the square-entry triggers along the way — including the
      // final square — so the deferred summon-entry must NOT re-fire at that final square, or the
      // last site is entered twice (a flipped-Druid site deals its 1 damage one time too many).
      state.flow.pendingSquareEntry = [
        ...(((state.flow.pendingSquareEntry as Array<{ id: string; x: number; y: number; region: Region }> | undefined)) ?? []),
        { id: unit.id, x: unit.x, y: unit.y, region: unit.region, active },
      ]
    } else {
      emitEvent(state, 'onUnitEntersSquare', unit, { x: -1, y: -1, region: 'offboard' as Region })
    }
  }
}

/**
 * Bring a unit into the realm by a NON-CAST means (reanimation, effect-summon,
 * token that has a genesis, steal-into-play, collection-summon, ...). This is the
 * canonical effect-entry path and the counterpart to the CAST path in casting.ts.
 *
 * Rulebook glossary: "Genesis → Triggers when the card enters the realm." The FAQ
 * is explicit that this is NOT cast-specific: Golden Dawn's mass effect-summon
 * says to "resolve any effects of those minions being summoned, e.g. genesis
 * effects" (faq_dump.md:1242), and the Deathspeaker's effect-summon fires the
 * copy's genesis before the banish (faq_dump.md:745,752). So any unit that enters
 * the realm by an effect must fire its genesis, exactly like the cast path.
 *
 * The caller builds the UnitState and passes it here. We:
 *   1) place it in state.units,
 *   2) run emitUnitEnters (which may replace/banish it via interceptsUnitEnter —
 *      e.g. Order of the White Wing — in which case no genesis fires),
 *   3) fire script.genesis ONLY if the unit survived entry and isn't silenced
 *      (mirroring the cast-path guards at casting.ts:903), with a targets-less ctx,
 *   4) checkStateBased.
 *
 * The CAST path deliberately keeps its OWN genesis call — this helper is for
 * NON-cast entries only, so genesis never double-fires. Cast-only riders that are
 * NOT genesis (Mephistopheles' avatar replacement — "Must be cast...", not a
 * Genesis ability; faq_dump.md:1954) live in the separate `castRider` hook and are
 * intentionally NOT fired here.
 *
 * Returns the surviving unit (or null if entry banished/killed it).
 */
/** Mock-Court-style summon taxes: sites with a `summonTax` charge the summoner extra mana for each
 *  unit entering from a NON-cast summon (the cast path taxes via costModifier). We ACCUMULATE the
 *  charge per token into `flow.summonTaxPending` and settle the whole batch in `reconcileSummonTax`
 *  once the action resolves — so a multi-token summon (Plague of Frogs) is reckoned together: if you
 *  can afford ALL you must pay for all (no prompt); if you can't, you're prompted to choose which to
 *  keep. Charging per token here would silently let unpaid tokens through when short. */
/** the summon tax (Mock Court) a unit would owe on entering — also asked BEFORE an ability that summons a
 *  token, since the tax is part of that ability's total cost (Codex, Cost: "Add anything that increases cost") */
export function summonTaxOf(state: GameState, unit: UnitState): number {
  if (unit.isAvatar) return 0
  let tax = 0
  for (const s of Object.values(state.sites)) {
    const f = getScript(s.name)?.summonTax
    if (f && s.controller !== null && !siteSilenced(state, s)) tax += f(state, s, unit)
  }
  return tax
}

export function applySummonTax(state: GameState, unit: UnitState): void {
  const tax = summonTaxOf(state, unit)
  if (tax > 0) {
    state.flow = state.flow ?? {}
    state.flow.summonTaxPending = state.flow.summonTaxPending ?? []
    state.flow.summonTaxPending.push({ unitId: unit.id, player: unit.controller, tax })
  }
}

/** a token that couldn't be paid for never really arrives — pull it back out of the realm without
 *  a cemetery visit (it was a token that failed to enter, not a death). */
function unsummonToken(state: GameState, unitId: string): void {
  const u = state.units[unitId]
  if (!u) return
  if (removeUnitFromRealm(state, unitId)) delete state.units[unitId] // never an avatar (a token), guarded anyway
  if (state.cards[u.cardId]?.isToken) delete state.cards[u.cardId]
}

/** Settle the batch of pending summon taxes (Mock Court) once the summoning action has resolved.
 *  Per summoner: if they can afford EVERY taxed token, pay for all (mandatory, no prompt). If not,
 *  prompt them to choose which of the batch to keep — up to what they can pay — and the rest never
 *  arrive. Call after an action fully settles (game.ts applyAction, when no prompts are pending). */
export function reconcileSummonTax(state: GameState): void {
  const pending = (state.flow?.summonTaxPending ?? []) as { unitId: string; player: PlayerId; tax: number }[]
  if (!pending.length) return
  state.flow!.summonTaxPending = []
  for (const pid of [0, 1] as PlayerId[]) {
    const p = state.players[pid]
    // the tax belongs to the summon itself (owner ruling 2026-09-13): a token that already left the realm
    // (a Skeleton summoned into a Bottomless Pit) was summoned all the same, so it's paid for, while mana lasts
    const gone = pending.filter((it) => it.player === pid && !state.units[it.unitId])
    const owed = Math.min(p.mana, gone.reduce((s, it) => s + it.tax, 0))
    if (owed > 0) {
      p.mana -= owed
      bumpManaSpent(state, pid, owed)
      pushLog(state, pid, `Pays ${owed} to the Court for summoning.`)
    }
    const items = pending.filter((it) => it.player === pid && state.units[it.unitId])
    if (!items.length) continue
    const total = items.reduce((s, it) => s + it.tax, 0)
    if (p.mana >= total) {
      p.mana -= total
      bumpManaSpent(state, pid, total)
      pushLog(state, pid, `Pays ${total} to the Court for summoning.`)
      continue
    }
    // can't cover the whole batch → how many whole tokens can be paid for (taxes are uniform)?
    const each = items[0].tax
    const affordable = Math.max(0, Math.floor(p.mana / each))
    if (affordable === 0) {
      for (const it of items) unsummonToken(state, it.unitId)
      pushLog(state, pid, `Can't pay the Court — the summoned minions never arrive.`)
      continue
    }
    // choose which `affordable` of the batch to keep; the continuation removes the rest
    pushPrompt(state, {
      player: pid,
      kind: 'chooseTargets',
      title: `Mock Court — you can pay (${each}) for ${affordable} of ${items.length} summoned minions. Keep which?`,
      data: { candidates: items.map((it) => it.unitId), count: affordable, kind: 'unit' },
      cont: 'summonTaxChoice',
      ctx: { ids: items.map((it) => it.unitId), each, player: pid },
    })
  }
}

registerCont('summonTaxChoice', (state, c: { ids: string[]; each: number; player: PlayerId }, choice) => {
  const keep = new Set((Array.isArray(choice) ? choice : [choice]).filter((x): x is string => typeof x === 'string'))
  const p = state.players[c.player]
  let paid = 0
  for (const id of c.ids) {
    if (keep.has(id) && state.units[id]) paid += c.each
    else unsummonToken(state, id)
  }
  const afford = Math.min(paid, p.mana)
  p.mana -= afford
  bumpManaSpent(state, c.player, afford)
  pushLog(state, c.player, `Pays ${afford} to the Court; the unpaid minions never arrive.`)
  checkStateBased(state)
})

/** Is this unit hushed by a CONTINUOUS silencing static right now (a Silent Hills / Bower of Bliss
 *  site, a Sisters-of-Silence unit, a silencing aura or carried artifact)? Distinct from the
 *  `unit.silenced` flag, which checkStateBased only sets on its next pass — this reads the statics
 *  LIVE. Used to block the Genesis of a minion entering an already-silenced location (a silenced
 *  minion has no abilities, so no Genesis fires), and by checkStateBased itself to set the flag. */
/** the sites / units / auras whose card has a `silencesUnit` static — found once, so a sweep over every unit
 *  (checkStateBased) doesn't rescan the whole board per unit. Their live conditions (silenced, rubble,
 *  controller) are still checked per query, in board order. */
export function silencerSources(state: GameState): { sites: SiteState[]; units: UnitState[]; auras: AuraState[] } {
  return {
    sites: Object.values(state.sites).filter((s) => !!getScript(s.name)?.silencesUnit),
    units: Object.values(state.units).filter((o) => !!getScript(o.name)?.silencesUnit),
    auras: Object.values(state.auras).filter((r) => !!getScript(r.name)?.silencesUnit),
  }
}

export function hushedByStatic(state: GameState, u: UnitState, src = silencerSources(state), unitSources = true): boolean {
  if (u.isAvatar) return false
  // Protected from all but units (Humming Hummocks): no site, aura or artifact silences it
  const shielded = protectedFromNonUnits(state, u)
  if (!shielded) for (const s of src.sites) {
    const f = getScript(s.name)!.silencesUnit!
    if (s.controller !== null && !s.isRubble && !siteSilenced(state, s) && f(state, s.id, u)) return true
  }
  if (unitSources) for (const o of src.units) {
    if (o.id === u.id || abilitiesOff(state, o)) continue
    // a silencer hushed by a site / aura / artifact (Stefánia on a Bower of Bliss) silences no one, whatever
    // order the sweep reaches the two in (codex Layer System: the removal applies before her ability)
    if (!silenceImmune(state, o) && hushedByStatic(state, o, src, false)) continue
    if (getScript(o.name)!.silencesUnit!(state, o.id, u)) return true
  }
  if (shielded) return false
  for (const r of src.auras) {
    if (getScript(r.name)!.silencesUnit!(state, r.id, u)) return true
  }
  for (const artId of u.carrying) {
    const art = state.artifacts[artId]
    const f = art ? artScript(state, art)?.silencesUnit : undefined // a silenced Muzzle (Acid Rain) hushes no one
    if (f && f(state, art!.id, u)) return true
  }
  return false
}

/** Silencing UNITS that would silence each other (two Sister Stefánias): Codex, Ordering Ongoing Effects —
 *  "if two abilities would try to remove each other, use timestamp order": the one that entered the realm
 *  FIRST applies first, so the newer is silenced and never silences back. Settled together to a fixpoint
 *  (entry order = creation order of the unit id). Returns, per silencing unit, whether statics hush it. */
function settleUnitSilencers(state: GameState, src: ReturnType<typeof silencerSources>): Map<string, boolean> {
  const out = new Map<string, boolean>()
  const units = src.units.filter((u) => !u.isAvatar)
  if (!units.length) return out
  const age = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0)
  // off for another reason than a silencing static: disabled, or silenced by a spell/ability
  const hard = (o: UnitState) => isDisabled(state, o) || (!!o.silenced && !o.counters?.hushed)
  const silences = (t: UnitState, s: UnitState) => !!getScript(t.name)!.silencesUnit!(state, t.id, s)
  // a silencer and a DISABLER that would switch each other off (Sister Stefánia and a Hillock Basilisk on
  // one square): the same timestamp rule. Seed the disabler's hush the way the older one decides — the
  // older silencer hushes it; an older disabler isn't hushed (the silencer is disabled first) — so the
  // disable checks below start from the right side of the cycle.
  for (const s of units) {
    for (const d of Object.values(state.units)) {
      const dis = d.id !== s.id ? getScript(d.name)?.disablesOther : undefined
      if (!dis || !silences(s, d) || !dis(state, d.id, s)) continue
      if (age(s.id) < age(d.id)) {
        if (!d.silenced) { d.silenced = true; d.counters = { ...d.counters, hushed: 1 } }
      } else if (d.silenced && d.counters?.hushed) {
        d.silenced = undefined
        delete d.counters.hushed
      }
    }
  }
  const nonUnit = { ...src, units: [] as UnitState[] }
  let hushed = new Set<string>()
  for (let pass = 0; pass < 8; pass++) {
    const next = new Set<string>()
    for (const s of units) {
      if (silenceImmune(state, s)) continue
      const active = (t: UnitState) => t.id !== s.id && !hushed.has(t.id) && !hard(t)
      const byUnit = units.some((t) => active(t) && silences(t, s) &&
        // a mutual pair: the older wins — a newer silencer doesn't hush an older, active one it is hushed by
        !(age(s.id) < age(t.id) && !hushed.has(s.id) && !hard(s) && silences(s, t)))
      if (byUnit || hushedByStatic(state, s, nonUnit)) next.add(s.id)
    }
    const same = next.size === hushed.size && [...next].every((id) => hushed.has(id))
    hushed = next
    if (same) break
  }
  for (const s of units) out.set(s.id, hushed.has(s.id))
  return out
}

/** Tabula Rasa: "Bearer is silenced, can't be modified OTHERWISE" — the artifact that makes its bearer
 *  unmodifiable still silences it, so its own silence isn't stopped by the immunity it grants. */
function silencedByOwnShield(state: GameState, u: UnitState): boolean {
  return u.carrying.some((id) => {
    const art = state.artifacts[id]
    const s = art ? artScript(state, art) : undefined
    return !!(s?.bearerUnmodifiable && s.silencesUnit?.(state, art!.id, u))
  })
}

/** Does a minion ENTERING the realm fire its Genesis? It doesn't when it has no abilities to fire:
 *  it is silenced, hushed by a static silence (Silent Hills), or already disabled by an OUTSIDE
 *  source (an area-disable, atop a burrowed Root Spider). This is the SINGLE predicate both entry
 *  paths must share — a real cast (castSpell) and an effect-summon (effectSummonUnit) — so a
 *  Slumbering Giantess summoned already-disabled never adds her own sleep on either path. Both callers
 *  set `flow.entering` first, so an "at rest" disabler (Hillock Basilisk) is correctly skipped here. */
export function firesGenesisOnEntry(state: GameState, unit: UnitState): boolean {
  return !unit.silenced && !hushedByStatic(state, unit) && !isDisabled(state, unit)
}

/** Site-level summon bans (No Man's Land): may a minion be summoned to (x,y,region)? A summon is a
 *  summon whether cast by a player or created by an effect (Boulevard of Bones' Skeleton, reanimation,
 *  conjuring…), so effect-summons consult this too — not just the player-cast validation. Given the
 *  summoned `unit`, also its absolute entry bans: being summoned is entering (Codex Enter), and a minion
 *  summoned where it can't enter stays where it was (Codex Summon: Gnome Hollows, Crucifix). */
export function summonBlockedAt(state: GameState, at: { x: number; y: number; region?: Region }, unit?: UnitState): boolean {
  for (const s of Object.values(state.sites)) {
    const block = getScript(s.name)?.blockSummon
    if (block && !siteSilenced(state, s) && block(state, s, at)) return true
  }
  if (unit && !siteEntryAllowed(state, unit, { x: -1, y: -1, region: 'offboard' as Region }, { x: at.x, y: at.y, region: summonRegion(at) }, true)) return true
  return false
}

/** A minion entering already silenced (by its own state or a silencing static: Bower of Bliss, Sisters
 *  of Silence) gets no Stealth, Ward or Lance: since Oct 2026 those are entry triggers like Genesis. */
export function entersSilenced(state: GameState, unit: UnitState): boolean {
  if (unit.isAvatar) return false
  return !!unit.silenced || (hushedByStatic(state, unit) && !silenceImmune(state, unit))
}

/** Clears the Stealth and Ward marks a minion entering silenced would otherwise get. */
export function dropSilencedEntryMarks(state: GameState, unit: UnitState): boolean {
  if (!entersSilenced(state, unit)) return false
  unit.ward = undefined
  unit.stealth = undefined
  return true
}

/** Lance: a minion enters play carrying a Lance artifact token — one per printed Lance (Thankless
 *  Squire's "Lance, Lance, Lance" brings three). Every way of entering gets them, cast or effect-summoned.
 *  A minion entering silenced gets no Lance, and loses the Stealth and Ward marks it would enter with. */
export function giveEntryLances(state: GameState, unit: UnitState): void {
  if (dropSilencedEntryMarks(state, unit)) return
  const kw = getKeywords(unit.name)
  for (let n = kw.lance ? kw.lanceCount ?? 1 : 0; n > 0; n--) {
    const lanceCardId = newId(state, 'c')
    state.cards[lanceCardId] = { id: lanceCardId, name: 'Lance', owner: unit.controller, isToken: true }
    const lanceId = newId(state, 'a')
    state.artifacts[lanceId] = {
      id: lanceId, cardId: lanceCardId, name: 'Lance', conjuredBy: unit.controller,
      x: unit.x, y: unit.y, region: unit.region, carriedBy: unit.id, tapped: false,
    }
    unit.carrying.push(lanceId)
  }
}

export function effectSummonUnit(state: GameState, unit: UnitState, genesisTargets: TargetRef[] = []): UnitState | null {
  if (summonBlockedAt(state, unit, unit)) return null // No Man's Land etc. forbid a summon here — nothing enters
  state.units[unit.id] = unit
  giveEntryLances(state, unit)
  // it is entering — not yet "at rest", so an "at rest" disabler (Hillock Basilisk) doesn't bite it
  // until it settles: its Genesis fires first, THEN it's disabled once it comes to rest.
  state.flow = state.flow ?? {}
  const prevActing = state.flow.actingUnitId
  state.flow.actingUnitId = unit.id
  // mark it ENTERING so an "at rest" disabler (Hillock Basilisk / Stone-Gaze Gorgons) can't bite it
  // until its Genesis — INCLUDING any prompt the Genesis raises — has fully resolved. Removed inline
  // when the Genesis needs no choice; otherwise via a deferred settle step once the prompt chain drains.
  state.flow.entering = [...(((state.flow.entering as string[] | undefined)) ?? []), unit.id]
  emitUnitEnters(state, unit)
  applySummonTax(state, unit) // owed even if its entry killed it (Bottomless Pit): the summon happened
  // the unit may have been banished before it could enter (replacement effect)
  const survived = state.units[unit.id]
  const promptsBefore = state.prompts.length
  // a minion that enters with no abilities fires no Genesis: silenced (Silent Hills / Sister
  // Stefánia) OR disabled by another source (an area-disable, a sleep spell). A disabled Slumbering
  // Giantess must not add her own "fall asleep" — so lifting the outside condition leaves her active.
  // ("at rest" disables are skipped here via `entering`, so a minion summoned into a Basilisk's zone
  // still fires its Genesis.)
  // (killed on entry and only lingering while its Deathrite resolves → it died: its Genesis is ignored too)
  if (survived && !deathPending(state, survived.id) && firesGenesisOnEntry(state, survived)) {
    const genesis = getScript(survived.name)?.genesis
    if (genesis) genesis(makeCtx(state, survived.id, survived.controller, genesisTargets))
  }
  state.flow.actingUnitId = prevActing
  if (state.prompts.length > promptsBefore) {
    deferTurnStep(state, 'summon:settle', { unitId: unit.id }) // stay "entering" until the Genesis prompt(s) drain
  } else {
    settleEntering(state, unit.id) // Genesis done → it comes to rest now (an at-rest disabler bites here)
  }
  checkStateBased(state)
  return state.units[unit.id] ?? null
}
/** A just-summoned unit "comes to rest": it stops being exempt from at-rest disablers. Runs inline once
 *  its Genesis needs no choice, or as a deferred turn-step after the Genesis prompt chain drains. */
export function settleEntering(state: GameState, unitId: string): void {
  if (state.flow?.entering) state.flow.entering = (state.flow.entering as string[]).filter((id) => id !== unitId)
  // the unit's Genesis — including any prompt it raised — is fully resolved now, so fire its DEFERRED
  // location-entry trigger (see emitUnitEnters): a site that kills or relocates on entry (Bottomless
  // Pit, Dark Alley) only acts once the Genesis has completely resolved and chosen its targets.
  const pend = state.flow?.pendingSquareEntry as Array<{ id: string; x: number; y: number; region: Region; active?: PlayerId }> | undefined
  const rec = pend?.find((p) => p.id === unitId)
  if (rec) {
    state.flow.pendingSquareEntry = pend!.filter((p) => p.id !== unitId)
    const u = state.units[unitId]
    // Only fire the deferred summon-entry if the unit is STILL on the square it was summoned onto. If
    // its Genesis moved it (Hotwheel's roll), emitUnitMoved already fired the entry triggers for every
    // square it travelled through, so re-firing here would double the final square.
    if (u && u.x === rec.x && u.y === rec.y && u.region === rec.region) {
      // the active player's (emitUnitEnters already fired the other player's when it entered)
      const keep = rec.active === undefined ? undefined : (c: PlayerId) => c === rec.active
      emitEventWhere(state, keep, 'onUnitEntersSquare', u, { x: -1, y: -1, region: 'offboard' as Region })
    }
  }
  // Deathspeaker's echo: a copy that must be banished once its Genesis resolves (Archangel Michael's
  // "step" prompt etc.). Banishing it inline after effectSummonUnit would cut a prompting Genesis short,
  // so the banish waits for the entry to settle — here, after the Genesis prompt chain has fully drained.
  const bos = state.flow?.banishOnSettle as string[] | undefined
  if (bos?.includes(unitId)) {
    state.flow!.banishOnSettle = bos.filter((id) => id !== unitId)
    const victim = state.units[unitId]
    if (victim) {
      pushLog(state, victim.controller, `${victim.name}'s echo fades back into death.`)
      banishUnit(state, unitId)
    }
  }
}
registerCont('summon:settle', (state, ctx: { unitId: string }) => {
  settleEntering(state, ctx.unitId)
  checkStateBased(state)
})

/** Teleport a unit to a destination, but if it's OVERSIZED/rigid and has MORE THAN ONE legal placement
 *  (anchor corner / rotation) there, first let its controller pick — so an ability whose destination is
 *  chosen by an ENGINE prompt (Avatar of Air's "fly to a nearby site") gets the same placement/rotation
 *  choice the client offers for a target-square teleport spell. One legal placement → teleport directly;
 *  a single-square unit → teleport directly. The chosen index is answered via a `teleportPlace` prompt. */
export function teleportWithPlacement(ctx: EffectAPI, unitId: string, dest: { x: number; y: number }, region?: Region): void {
  const u = ctx.state.units[unitId]
  if (!u) return
  const multi = u.size === '2x2' || (u.extraSquares?.length ?? 0) > 0
  const places = multi ? oversizedTeleportPlacements(ctx.state, u, dest) : []
  if (!multi || places.length <= 1) { ctx.teleport(unitId, dest.x, dest.y, region ?? u.region); return }
  // push the prompt DIRECTLY with the global cont (ctx.ask would namespace the cont to the source
  // script, where 'core:teleportPlace' isn't registered).
  pushPrompt(ctx.state, {
    player: u.controller,
    kind: 'teleportPlace',
    title: `How does ${u.name} land?`,
    data: { placements: places, unitId, region: region ?? u.region },
    cont: 'core:teleportPlace',
    ctx: { unitId, region: region ?? u.region, placements: places },
  })
}
registerCont('core:teleportPlace', (state, ctx: { unitId: string; region?: Region; placements: { x: number; y: number; shape?: { dx: number; dy: number }[] }[] }, choice) => {
  const idx = typeof choice === 'number' ? choice : Array.isArray(choice) ? choice[0] : 0
  const p = ctx.placements[idx] ?? ctx.placements[0]
  const u = state.units[ctx.unitId]
  if (u && p) makeCtx(state, ctx.unitId, u.controller, []).teleport(ctx.unitId, p.x, p.y, ctx.region ?? u.region, p.shape ? { shape: p.shape } : undefined)
  checkStateBased(state)
})

/** Where an oversized (2x2) unit may stand: rulebook Oversized + FAQ. Its four squares must be in the
 *  realm (wrapping across a connected edge under Magellan Globe) and each a site — a square of void is a
 *  void location, where a minion without Voidwalk is banished ("If an oversized minion is now occupying
 *  the void, it will be banished", Cloud City FAQ). One left straddling an edge that is no longer
 *  connected (the Globe left play, Flat Realm Society arrived) "can't balance on the edge of the realm …
 *  falls to one side or the other. Its controller places it in the closest legal position, controller's
 *  choice if tied. If there's no legal position anywhere in the realm for a minion, it dies" (Mountain
 *  Giant / Enchantress FAQ). Returns what happened to it. */
export function settleOversizedFootprint(state: GameState, unit: UnitState): 'ok' | 'moved' | 'gone' {
  const wrap = edgesConnected(state)
  const voidOk = hasRegionKeyword(state, unit, 'voidwalk')
  const squaresAt = (ax: number, ay: number) => ([[0, 0], [1, 0], [0, 1], [1, 1]] as const).map(([dx, dy]) => {
    let x = ax + dx
    let y = ay + dy
    if (wrap) { x = ((x % GRID_W) + GRID_W) % GRID_W; y = ((y % GRID_H) + GRID_H) % GRID_H }
    return { x, y }
  })
  const fits = (ax: number, ay: number) => squaresAt(ax, ay).every((q) => inBounds(q.x, q.y) && (voidOk || !!siteAt(state, q.x, q.y)))
  if (fits(unit.x, unit.y)) return 'ok'
  if (!squaresAt(unit.x, unit.y).some((q) => !inBounds(q.x, q.y))) {
    if (unit.isAvatar) return 'ok' // avatars are never banished (and never enter the void)
    pushLog(state, unit.controller, `${unit.name} is left over the void — banished.`)
    banishUnit(state, unit.id)
    return 'gone'
  }
  const anchors = oversizedFallAnchors(state, unit, fits)
  if (!anchors.length) {
    if (unit.isAvatar) return 'ok' // shrinking an avatar is handled separately
    pushLog(state, unit.controller, `${unit.name} has nowhere to stand in the realm and dies.`)
    killUnit(state, unit.id)
    return 'gone'
  }
  placeFallen(state, unit, anchors[0])
  if (anchors.length > 1) {
    pushPrompt(state, {
      player: unit.controller,
      kind: 'chooseSquare',
      title: `${unit.name} falls off the edge — settle it where? (top-left square of its area)`,
      data: { squares: anchors },
      cont: 'core:oversizedFall',
      ctx: { unitId: unit.id, anchors },
    })
  }
  return 'moved'
}

/** the closest legal anchors for a unit falling off an edge, measured across the edge it straddled */
function oversizedFallAnchors(state: GameState, unit: UnitState, fits: (ax: number, ay: number) => boolean): { x: number; y: number }[] {
  const around = (a: number, b: number, n: number) => { const d = Math.abs(a - b) % n; return Math.min(d, n - d) }
  let best = Infinity
  let out: { x: number; y: number }[] = []
  for (let ay = 0; ay <= GRID_H - 2; ay++) {
    for (let ax = 0; ax <= GRID_W - 2; ax++) {
      if (!fits(ax, ay)) continue
      const d = Math.max(around(ax, unit.x, GRID_W), around(ay, unit.y, GRID_H))
      if (d < best) { best = d; out = [] }
      if (d === best) out.push({ x: ax, y: ay })
    }
  }
  return out
}

function placeFallen(state: GameState, unit: UnitState, at: { x: number; y: number }): void {
  const from = { x: unit.x, y: unit.y, region: unit.region }
  unit.x = at.x
  unit.y = at.y
  syncCarried(state, unit)
  pushLog(state, unit.controller, `${unit.name} can no longer straddle the edge and settles onto solid ground.`)
  emitUnitMoved(state, unit, from) // an animated aura's area follows its creature
}

registerCont('core:oversizedFall', (state, ctx: { unitId: string; anchors: { x: number; y: number }[] }, choice) => {
  const u = state.units[ctx.unitId]
  const sq = choice as { x: number; y: number } | null
  if (!u || !sq || !ctx.anchors.some((a) => a.x === sq.x && a.y === sq.y) || (u.x === sq.x && u.y === sq.y)) return
  placeFallen(state, u, sq)
  checkStateBased(state)
})

/** a unit changed square/region. `via` distinguishes a BASIC move action ('move' — the unit's own
 *  Move / Move-and-Attack) from any other relocation ('forced' — teleport, pull, blown by a site…). */
export function emitUnitMoved(state: GameState, unit: UnitState, from: { x: number; y: number; region: Region }, via: 'move' | 'step' | 'forced' = 'forced', final = true): void {
  if (unit.x === from.x && unit.y === from.y && unit.region === from.region) return
  // an Enchantress "aura minion" drags its aura's AREA along as it moves, so the
  // enchantment's effect follows the creature (its footprint is the aura's area).
  const auraId = unit.counters?.animatedAura ? String(unit.counters.animatedAura) : null
  if (auraId && state.auras[auraId]) {
    const aura = state.auras[auraId]
    if (aura.edge && unit.extraSquares?.[0]) {
      aura.edge = { a: { x: unit.x, y: unit.y }, b: { x: unit.extraSquares[0].x, y: unit.extraSquares[0].y } }
      aura.squares = [{ x: unit.x, y: unit.y }, { x: unit.extraSquares[0].x, y: unit.extraSquares[0].y }] // wall = 2x1
    } else if (unit.size === '2x2') {
      aura.anchor = { x: unit.x, y: unit.y }
      aura.squares = occupiedSquares(unit)
    } else {
      delete aura.anchor
      aura.squares = [{ x: unit.x, y: unit.y }]
    }
    // A SITE-anchored 1x1 aura (Wildfire) tracks the SITE it sits on (`onSiteId`) and the sites it has
    // burned (`counters['s:<id>']`). When its animated creature MOVES, re-anchor to the site now under
    // it and scorch that site — otherwise `onSiteId` stays on the OLD site and the end-of-turn
    // re-derive snaps the fire back off the creature (and the move never marks the new site visited).
    if (aura.onSiteId !== undefined) {
      const under = siteAt(state, unit.x, unit.y)
      if (under) {
        aura.onSiteId = under.id
        aura.counters = { ...(aura.counters ?? {}), [`s:${under.id}`]: 1 }
      }
    }
  }
  // `final` is false ONLY for an intermediate step of a multi-step walk — so triggers that fire
  // when a unit STOPS on a square (Vaults of Zul, Flame of the First Ones) can ignore pass-throughs.
  // Teleports, forced relocations, and summons emit with final=true (the unit comes to rest there).
  emitEvent(state, 'onUnitEntersSquare', unit, from, via, final)
}

export function banishUnit(state: GameState, unitId: string): void {
  const unit = state.units[unitId]
  if (!unit || unit.isAvatar) return
  if (getScript(unit.name)?.unbanishable && !abilitiesOff(state, unit)) {
    pushLog(state, unit.controller, `${unit.name} cannot be banished.`)
    return
  }
  removeUnitFromRealm(state, unitId)
  const card = state.cards[unit.cardId]
  if (card && !card.isToken) state.players[card.owner].banished.push(card.id)
  delete state.units[unitId]
  pushLog(state, null, `${unit.name} is banished.`)
}

export function bounceUnit(state: GameState, unitId: string): void {
  const unit = state.units[unitId]
  if (!unit || unit.isAvatar) return
  removeUnitFromRealm(state, unitId)
  const card = state.cards[unit.cardId]
  if (card && !card.isToken) state.players[card.owner].hand.push(card.id)
  delete state.units[unitId]
  pushLog(state, null, `${unit.name} returns to its owner's hand.`)
}

/** A unit is leaving the realm (banish, exile, bounce, transform, custom removal): drop
 *  everything it carries — artifacts AND carried units — IN PLACE so they REMAIN in the
 *  realm (rulebook FAQ: Cast into Exile / Fey Changeling / Monster Hunter), and detach it
 *  from any carrier. Call this before any `delete state.units[id]` in a card script. */
export function removeUnitFromRealm(state: GameState, unitId: string): boolean {
  const unit = state.units[unitId]
  if (!unit) return false
  // an Avatar never leaves the realm by a card effect (only a death blow at death's door defeats it).
  // Returning false lets callers gate their `delete state.units[id]` so no card can remove an avatar.
  if (unit.isAvatar) return false
  for (const artId of unit.carrying) {
    const art = state.artifacts[artId]
    if (art) {
      art.carriedBy = null
      art.droppedBy = unit.id
      art.x = unit.x
      art.y = unit.y
      art.region = unit.region
    }
  }
  unit.carrying = []
  dropAllCarriedUnits(state, unit)
  detachFromCarrier(state, unit)

  // An animated aura minion (Enchantress) IS its enchantment — the unit and the aura are ONE object.
  // Whenever that minion leaves the realm by ANY means — death, Bury/flood taking it off the surface,
  // banish, exile-to-hand, transform — the aura must die with it. This is intrinsic to removal, never
  // conditional on the animator (Enchantress) still being in play, which is the trap the old
  // Enchantress-only `onAnyDeath` listener fell into: it missed every death where the Enchantress had
  // left, and every NON-death removal (which skips onAnyDeath). The legitimate "animation expires →
  // dissolve back into a plain aura" path deletes the unit DIRECTLY (never calls this), so it keeps
  // the aura as intended.
  const animatedAuraId = unit.counters?.animatedAura ? String(unit.counters.animatedAura) : null
  if (animatedAuraId) delete state.auras[animatedAuraId]

  // Tide Naiads flood the site they occupy ("this site is flooded") — the water EBBS when the Naiads
  // leave the realm by any means. This is a consequence of leaving (not a printed deathrite — the card
  // has none), so it belongs here, firing on every exit and regardless of silence/disable.
  const naiadSite = unit.counters?.naiadSite
  if (naiadSite !== undefined) {
    const site = state.sites[`s${naiadSite}`]
    // don't drain if ANOTHER source still floods it (a second Naiads, a Waveshaper, a Floodplain flood…)
    if (site) site.flooded = siteStillFlooded(state, site.id, { excludeUnit: unit.id })
  }

  // Continuous control effects (King of the Realm / Returned King "you control all X"):
  // when the controlling source LEAVES the realm — dies OR exits (banish/bounce) — the
  // minions it claimed return to their previous controller. Keyed on `by` = the source's
  // unit id, so several such lords coexist and only the departing one's court disbands.
  // Also drop any ledger entry for the leaving unit itself.
  const ledger = state.flow?.kingsCourt as { unitId: string; back: PlayerId; by?: string }[] | undefined
  if (ledger?.length) {
    state.flow!.kingsCourt = ledger.filter((rec) => {
      if (rec.by === unitId) {
        const u = state.units[rec.unitId]
        if (u && u.id !== unitId) { u.controller = rec.back; pushLog(state, rec.back, `${u.name} slips free as its lord leaves the realm.`) }
        return false // court disbands
      }
      return rec.unitId !== unitId // the claimed unit itself left → forget it
    })
  }

  // Pith Imp: a spell "stolen ... until it leaves the realm" returns to its OWNER's hand when the
  // thieving Imp leaves (die/banish/bounce), if still unspent. A cast stolen spell is already gone
  // (filtered out of flow.stolen at cast resolution), so it won't be found in a hand and is skipped.
  const stolen = state.flow?.stolen as { cardId: string; unitId: string }[] | undefined
  if (stolen?.length) {
    state.flow!.stolen = stolen.filter((s) => {
      if (s.unitId !== unitId) return true
      const card = state.cards[s.cardId]
      if (card) {
        for (const p of state.players) { const i = p.hand.indexOf(s.cardId); if (i >= 0) { p.hand.splice(i, 1); break } }
        const owner = state.players[card.owner]
        if (!owner.hand.includes(s.cardId) && !owner.cemetery.includes(s.cardId)) {
          owner.hand.push(s.cardId)
          pushLog(state, card.owner, `${card.name} returns to its owner as the Pith Imp loses its grip.`)
        }
      }
      // release the Imp-bound caster-lock on the returned card
      if (state.flow?.lockedCards?.length) state.flow.lockedCards = state.flow.lockedCards.filter((l: any) => l.cardId !== s.cardId)
      return false
    })
  }
  return true
}

/** Vindictive Nation: sites in play get told when any site is modified, moved
 *  or destroyed, and by whom */
export function notifySiteInterference(
  state: GameState,
  kind: 'modify' | 'move' | 'destroy',
  site: { id: string; x: number; y: number; controller: PlayerId | null },
  by: PlayerId | null,
  /** true: the interfered-with site itself may trigger though this act silenced it; a set: every site
   *  this same act silenced (Leadworks / a silencer entering silences several at once) may trigger */
  bypassOwnSilence: boolean | ReadonlySet<string> = false,
): void {
  for (const s of Object.values(state.sites)) {
    const hook = getScript(s.name)?.onSiteInterference
    if (!hook || s.isRubble || s.controller === null) continue
    // A silenced site has lost its abilities and normally can't trigger. EXCEPTION (Codex — Triggered
    // Ability): if THIS interference is the very act that removed/silenced s, s still triggers. The verbatim
    // FAQ: "as Vindictive Nation becomes silenced, its ability triggers" — being silenced counts as the
    // modification, and fires despite the silence. Only the interfered-with site itself gets this pass.
    const silencedByThisAct = bypassOwnSilence === true ? s.id === site.id : bypassOwnSilence !== false && bypassOwnSilence.has(s.id)
    if (siteSilenced(state, s) && !silencedByThisAct) continue
    hook(makeCtx(state, s.id, s.controller, []), kind, site, by)
  }
}

/** Silencing a site is a "modify" of it (its printed abilities are removed). When a SITE that silences
 *  other sites (Smokestacks of Gnaak, Fields of Phyxis) ENTERS the realm, every site it silences is treated
 *  as modified by that site's controller — so an opponent's Vindictive Nation whose nearby allied site
 *  (INCLUDING the Vindictive itself) is silenced loses the silencer's controller 1 life, even though the act
 *  silences it (Codex — Triggered Ability; verbatim FAQ: "the act of silencing literally triggers Vindictive
 *  Nation's ability. So as Vindictive Nation becomes silenced, its ability triggers"). */
export function notifySilencerEntered(state: GameState, silencer: SiteState): void {
  const sc = getScript(silencer.name)
  if ((!sc?.silencesNearbySites && !sc?.silencesSiteAt) || silencer.controller === null) return
  const silences = (S: SiteState) => {
    if (S.id === silencer.id || S.isRubble) return false
    if (sc.silencesNearbySites && nearbySquaresW(state, silencer.x, silencer.y).some((q) => q.x === S.x && q.y === S.y)) return true
    if (sc.silencesSiteAt && sc.silencesSiteAt(state, silencer, { x: S.x, y: S.y })) return true
    return false
  }
  const silenced = Object.values(state.sites).filter(silences)
  const act = new Set(silenced.map((S) => S.id))
  for (const S of silenced) {
    notifySiteInterference(state, 'modify', { id: S.id, x: S.x, y: S.y, controller: S.controller }, silencer.controller, act)
  }
}

/** can this site be moved/rearranged? Bedrock (immovableSite) and units that IMMOBILIZE a site (Bluecap
 *  Knockers — "can't be moved…") say no. A unit that only protects from DESTRUCTION (Order of the Sacred
 *  Oak) does NOT block moving — its sites stay movable and modifiable. */
export function siteCantBeMoved(state: GameState, site: { id: string; name: string; x: number; y: number }): boolean {
  if (getScript(site.name)?.immovableSite) return true
  for (const u of Object.values(state.units)) {
    const immobilize = getScript(u.name)?.immobilizesSite
    if (immobilize && !u.silenced && !isDisabled(state, u) && immobilize(state, u, site)) return true
  }
  return false
}

// Bedrock: "Can't be ... modified." Its rarity/abilities never change — it can't
// be flooded, silenced, transformed, or granted abilities (FAQ: "Bedrock wins,
// and is not modified in any way"). Looks up the site by name OR by square, so
// callers holding only a location (e.g. siteSilenced) can query it too.
// Show the cards currently in `ownerToReveal`'s hand to `viewer` (Lookout,
// Accusation, The Inquisition). Reveal is per card INSTANCE and persists while
// the card stays in hand — you remember the specific cards you saw; cards drawn
// later aren't revealed. viewFor keys off the current hand, so a played card
// simply stops being shown.
export function revealHand(state: GameState, ownerToReveal: PlayerId, viewer: PlayerId): void {
  state.handReveals = state.handReveals ?? {}
  for (const id of state.players[ownerToReveal].hand) {
    const seen = state.handReveals[id] ?? (state.handReveals[id] = [])
    if (!seen.includes(viewer)) seen.push(viewer)
  }
}

/** A card publicly REVEALS one or more cards by name (Common Sense's tutor, Black Mass's
 *  draws…). Recorded in `flow.reveals` — public info, so every client can pop a "your
 *  opponent revealed…" notice showing the card(s). Keyed by a monotonic `n` for de-dup;
 *  only the last few are kept. viewFor exposes it to everyone. */
export function revealCards(state: GameState, by: PlayerId, names: string[]): void {
  const clean = names.filter(Boolean)
  if (!clean.length) return
  state.flow = state.flow ?? {}
  const n = (state.flow.revealN ?? 0) + 1
  state.flow.revealN = n
  state.flow.reveals = [...(state.flow.reveals ?? []), { by, names: clean, n }].slice(-8)
}

export function siteCantBeModified(state: GameState, site: { name?: string; x: number; y: number }): boolean {
  const name = site.name ?? Object.values(state.sites).find((s) => s.x === site.x && s.y === site.y && !s.isRubble)?.name
  return !!name && !!getScript(name)?.unmodifiableSite
}

/** `site.flooded` is a single flag toggled by SEVERAL independent, overlapping sources, so when one
 *  source stops the site must stay flooded if any OTHER source still applies. This re-derives that from
 *  the tracked continuous sources: The Flood (realm-wide), a Tide Naiads standing on it, a Waveshaper's
 *  standing wave, and any still-active end-of-turn flood (Floodplain, Wave of Eviction). `excludeUnit`
 *  skips a Naiads that is itself leaving; `excludeEndOfTurn` skips the end-of-turn floods that are the
 *  ones currently expiring. (Naturally-water sites read as water via their threshold regardless of this
 *  flag, so draining one is harmless.) */
export function siteStillFlooded(state: GameState, siteId: string, opts?: { excludeUnit?: string; excludeEndOfTurn?: boolean; excludeAura?: string }): boolean {
  if (state.flow?.realmFlooded) return true
  const num = Number(siteId.slice(1))
  if (!Number.isNaN(num) && Object.values(state.units).some((u) => u.counters?.naiadSite === num && u.id !== opts?.excludeUnit)) return true
  const ws = state.flow?.waveshaperFlood as Record<string, string> | undefined
  if (ws && Object.values(ws).includes(siteId)) return true
  if (!opts?.excludeEndOfTurn && ((state.flow?.unfloodAtEnd ?? []) as string[]).includes(siteId)) return true
  // a flooding aura still over it (Flood, Atlantean Fate)
  const site = state.sites[siteId]
  if (site && auraFloodingSite(state, site, { except: opts?.excludeAura })) return true
  return false
}

// Flood a site, honoring "can't be modified" (Bedrock): the wave washes over but
// can't stick — non-submerge surface minions still get knocked over (tapped) per
// FAQ, then the water dissipates. Returns whether the site actually stayed flooded.
export function applyFlood(state: GameState, site: SiteState, by: PlayerId, opts?: { aura?: string }): boolean {
  if (site.isRubble && siteCantBeModified(state, site)) return false
  if (!site.isRubble && siteCantBeModified(state, site)) {
    // nothing else happens here: tapping the minions a failed flood washes over is Waveshaper's own text
    // (its FAQ), which its script applies itself — Tide Naiads, Flood & co. only flood
    pushLog(state, by, `${site.name} can't be flooded.`)
    return false
  }
  const wasFlooded = !!site.flooded
  site.flooded = true
  // An aura's flood lasts only while the aura covers the site (reconcileAuraFloods dries it after). A site
  // flooded by anything else is flooded in its own right: no aura record, so no aura leaving dries it.
  const recs = (state.flow?.auraFloods ?? []) as AuraFlood[]
  if (opts?.aura) {
    if (!wasFlooded) {
      state.flow = state.flow ?? {}
      state.flow.auraFloods = [...recs, { siteId: site.id, auraId: opts.aura }]
    }
  } else if (recs.some((r) => r.siteId === site.id)) {
    state.flow.auraFloods = recs.filter((r) => r.siteId !== site.id)
  }
  return true
}

type AuraFlood = { siteId: string; auraId: string }

/** the flooding aura (Flood, Atlantean Fate) that covers this site and floods it — `only` that one, or
 *  any but `except` */
function auraFloodingSite(state: GameState, site: SiteState, opts?: { only?: string; except?: string }): string | undefined {
  return Object.values(state.auras).find((r) => {
    if (opts?.only !== undefined && r.id !== opts.only) return false
    if (r.id === opts?.except) return false
    const floods = getScript(r.name)?.auraFloodsSite
    return !!floods && r.squares.some((q) => q.x === site.x && q.y === site.y) && floods(state, site)
  })?.id
}

/** The flood `auraId` gave its sites ends (it is leaving, or no longer covers them). Another flooding
 *  aura over the site takes the flood over; otherwise the site dries — unless something else floods it. */
export function endAuraFloods(state: GameState, auraId: string, onlySite?: string): void {
  const recs = state.flow?.auraFloods as AuraFlood[] | undefined
  if (!recs?.length) return
  const next: AuraFlood[] = []
  for (const r of recs) {
    if (r.auraId !== auraId || (onlySite !== undefined && r.siteId !== onlySite)) { next.push(r); continue }
    const site = state.sites[r.siteId]
    if (!site) continue
    const other = auraFloodingSite(state, site, { except: auraId })
    if (other) { next.push({ siteId: r.siteId, auraId: other }); continue }
    if (!siteStillFlooded(state, r.siteId, { excludeAura: auraId })) site.flooded = false
  }
  state.flow.auraFloods = next
}

/** An aura's flood lasts while the aura covers the site. However it stopped — dispelled, destroyed,
 *  returned to hand, moved — its sites dry here (endAuraFloods), unless something else floods them. */
function reconcileAuraFloods(state: GameState): void {
  const recs = state.flow?.auraFloods as AuraFlood[] | undefined
  if (!recs?.length) return
  for (const r of [...recs]) {
    const site = state.sites[r.siteId]
    if (!site || !auraFloodingSite(state, site, { only: r.auraId })) endAuraFloods(state, r.auraId, r.siteId)
  }
}

export function destroySite(state: GameState, siteId: string, sourcePlayer?: PlayerId, sacrifice = false): void {
  const site = state.sites[siteId]
  if (!site) return
  // A SACRIFICE is a willing cost, not destruction (Sinkhole/Vesuvius giving up their own site), so it
  // bypasses "can't be destroyed" (Bedrock) and destruction-protection (Order of the Sacred Oak / Bluecap)
  // — mirroring the unit-sacrifice rule. A normal destroy effect still respects both.
  if (!sacrifice) {
    // indestructible sites (Bedrock) and protected sites (Bluecap Knockers / Order of the Sacred Oak)
    if (getScript(site.name)?.indestructibleSite) {
      pushLog(state, sourcePlayer ?? null, `${site.name} cannot be destroyed.`)
      return
    }
    for (const u of Object.values(state.units)) {
      const protect = getScript(u.name)?.protectsSite
      if (protect && !u.silenced && !isDisabled(state, u) && protect(state, u, site)) {
        pushLog(state, sourcePlayer ?? null, `${site.name} is protected by ${u.name}.`)
        return
      }
    }
  }
  // codex Sacrifice: "the prevention fails and the card is actually sacrificed" — a Ward doesn't save it either
  if (!sacrifice && checkWard(state, site, sourcePlayer, site.controller, 'destroy')) {
    pushLog(state, sourcePlayer ?? null, `${site.name}'s ward breaks.`)
    return
  }
  const { x, y } = site
  // Vindictive Nation hears the walls come down while everything still stands
  notifySiteInterference(state, 'destroy', site, sourcePlayer ?? null)
  toCemetery(state, site.cardId)
  delete state.sites[siteId]
  // destroyed sites leave rubble, not void
  placeRubble(state, x, y, site.owner)
  pushLog(state, null, `${site.name} is destroyed and reduced to rubble.`)
  // "when this site is destroyed" (Roots of Yggdrasil)
  const hook = getScript(site.name)?.onSelfDestroyed
  if (hook) hook(makeCtx(state, siteId, site.controller ?? sourcePlayer ?? 0, []), { x, y })
  checkStateBased(state)
}

/** Put a Rubble (a neutral land site no player controls; no mana, no threshold) at the empty square
 *  (x,y): a destroyed site's ruins, or Rubble an effect fills a void with (Geomancer, Star-seeds of Uhr,
 *  Lavamancer). The Flood drowns the whole realm permanently, rubble included, so Rubble that appears
 *  while the realm is flooded is flooded too. Returns the new site's id. */
export function placeRubble(state: GameState, x: number, y: number, owner: PlayerId, opts?: { flooded?: boolean }): string {
  const rubbleCardId = newId(state, 'c')
  state.cards[rubbleCardId] = { id: rubbleCardId, name: 'Rubble', owner, isToken: true }
  const rubbleId = newId(state, 's')
  state.sites[rubbleId] = {
    id: rubbleId,
    cardId: rubbleCardId,
    name: 'Rubble',
    owner,
    controller: null,
    x,
    y,
    tapped: false,
    isRubble: true,
    flooded: opts?.flooded || state.flow?.realmFlooded ? true : undefined,
  }
  return rubbleId
}

/** A site has been REMOVED from (x,y) leaving the square EMPTY — i.e. a void (NOT destroyed-to-rubble,
 *  NOT replaced by another site). Everything that stood on it falls INTO the void: every non-avatar unit
 *  (any region) and its cargo, plus every loose ground artifact, is set to region 'void'; checkStateBased
 *  then banishes any minion without Voidwalk (rulebook) while a voidwalker safely remains. Setting the
 *  region is essential — canExistIn() treats 'surface' as always legal, so a unit left on the phantom
 *  "surface" of a void would otherwise linger uncorrected. Oversized 2x2 bodies are left to their own
 *  footprint-legality handling in checkStateBased (they fall to solid ground or are banished there). */
export function sinkSquareIntoVoid(state: GameState, x: number, y: number): void {
  for (const u of unitsAt(state, x, y)) {
    if (u.isAvatar || u.size === '2x2') continue
    u.region = 'void'
    for (const artId of u.carrying) { const a = state.artifacts[artId]; if (a) a.region = 'void' }
    for (const uid of u.carryingUnits ?? []) { const cu = state.units[uid]; if (cu) cu.region = 'void' }
  }
  for (const a of Object.values(state.artifacts)) {
    if (!a.carriedBy && a.x === x && a.y === y) a.region = 'void'
  }
  checkStateBased(state)
}

/** Banish a site outright: its card goes to its owner's banished zone, the square is left EMPTY (a void),
 *  and everything standing on it falls into the void (sinkSquareIntoVoid). This is the SHARED path for any
 *  effect that removes a site WITHOUT leaving rubble or a replacement — Lord of the Void's "may banish"
 *  and the editor's "remove completely". It is deliberately NOT used by destroy-to-rubble (destroySite)
 *  or by site replacement (playSite / the editor's replaceSite), where the square keeps a site. */
export function banishSite(state: GameState, siteId: string): void {
  const site = state.sites[siteId]
  if (!site) return
  const { x, y } = site
  const card = state.cards[site.cardId]
  delete state.sites[siteId]
  if (card && !card.isToken) state.players[card.owner].banished.push(card.id)
  sinkSquareIntoVoid(state, x, y)
}

// ---- state-based checks ----

/** A footprint that is a CHARACTERISTIC (Yog-Sothoth: "occupies all locations") follows the card's NAME, not
 *  its Genesis: a minion transformed INTO it (Shapeshift, Monstermorphosis, a Simulacrum copy…) covers the
 *  whole realm at once — even silenced or disabled, size being a characteristic (FAQ) — and one transformed
 *  OUT of it shrinks back to its own square. Its "banished without five voids" is checked here too, so a
 *  transformed one meets it at once rather than at the next turn. */
function settleRealmFootprints(state: GameState): void {
  for (const u of Object.values(state.units)) {
    const script = getScript(u.name)
    const marked = !!u.counters?.occupiesAll
    if (!script?.occupiesAllLocations) {
      if (marked) { u.extraSquares = []; delete u.counters!.occupiesAll }
      continue
    }
    // `outer` (Jormungand): only the squares on the realm's edge — fewer than four adjacent squares (Codex, Outerbound)
    const outer = !!script.occupiesAllLocations.outer
    const wanted: { x: number; y: number }[] = []
    for (let x = 0; x < GRID_W; x++) for (let y = 0; y < GRID_H; y++) {
      if ((x !== u.x || y !== u.y) && (!outer || x === 0 || y === 0 || x === GRID_W - 1 || y === GRID_H - 1)) wanted.push({ x, y })
    }
    if (!marked || (u.extraSquares?.length ?? 0) !== wanted.length || (outer && !wanted.every((w) => u.extraSquares!.some((s) => s.x === w.x && s.y === w.y)))) {
      u.extraSquares = wanted
      u.counters = { ...(u.counters ?? {}), occupiesAll: 1 }
    }
    const min = script.occupiesAllLocations.minVoids
    if (min && !abilitiesOff(state, u)) {
      let voids = 0
      for (let x = 0; x < GRID_W; x++) for (let y = 0; y < GRID_H; y++) if (isVoidAt(state, x, y)) voids++
      if (voids < min) {
        pushLog(state, u.controller, `The realm holds only ${voids} voids — ${u.name} is banished!`)
        banishUnit(state, u.id)
      }
    }
  }
}

export function checkStateBased(state: GameState): void {
  reconcileAuraFloods(state)
  if (state.phase === 'over') return
  sbDepth++
  try {
  // Orphaned cargo safety net: if a carried artifact or unit's CARRIER has left the realm
  // (banish, exile, transform, or any custom removal), it REMAINS in the realm — drop it in
  // place. syncCarried keeps cargo at its carrier's square, so its current x/y is where it
  // lands. Also prune dead ids from any carrier's manifest. Rulebook FAQ: Cast into Exile /
  // Fey Changeling / Monster Hunter. (Removal helpers already drop cleanly; this catches the
  // card scripts that delete a unit directly.)
  for (const art of Object.values(state.artifacts)) {
    if (art.carriedBy && !state.units[art.carriedBy]) art.carriedBy = null
  }
  for (const u of Object.values(state.units)) {
    if (u.carriedBy && !state.units[u.carriedBy]) u.carriedBy = null
    if (u.carrying?.length) u.carrying = u.carrying.filter((id) => state.artifacts[id])
    if (u.carryingUnits?.length) u.carryingUnits = u.carryingUnits.filter((id) => state.units[id])
  }
  settleRealmFootprints(state)
  notePermafrostHolds(state) // minions disabled at a Permafrost stay so until they leave
  pruneHibernalFreezes(state) // a Legion that left the realm thawed what it froze
  // Magellan Globe edge-wrap is dynamic: re-derive each standard 2x2 aura's coverage
  // from its stored anchor so it extends across / retracts from the far edge as the
  // Globe enters or leaves play. Only reconcile auras whose squares still match their
  // anchor's 2x2 (clipped or wrapped) — a self-managed/moved aura is left alone.
  {
    const wrap = edgesConnected(state)
    for (const aura of Object.values(state.auras)) {
      if (!aura.anchor) continue
      const clipped = aura2x2Squares(aura.anchor, false)
      const wrapped = aura2x2Squares(aura.anchor, true)
      const cur = new Set(aura.squares.map((s) => `${s.x},${s.y}`))
      const eq = (arr: { x: number; y: number }[]) => arr.length === cur.size && arr.every((s) => cur.has(`${s.x},${s.y}`))
      if (eq(clipped) || eq(wrapped)) aura.squares = wrap ? wrapped : clipped
    }
  }
  // Index of active disable SOURCES (units/artifacts/auras carrying a disable hook,
  // plus area-disables). disabledByEffect iterates ONLY these — so on the common
  // board with no disablers it's O(1), and otherwise it checks a handful, not every
  // unit. Recomputed here each time the board settles; disabledByEffect falls back to
  // a full scan if the index is somehow absent.
  {
    const u: string[] = []
    const a: string[] = []
    const r: string[] = []
    for (const unit of Object.values(state.units)) if (getScript(unit.name)?.disablesOther) u.push(unit.id)
    for (const art of Object.values(state.artifacts)) if (artScript(state, art)?.disablesOther) a.push(art.id)
    for (const aura of Object.values(state.auras)) if (getScript(aura.name)?.auraDisablesUnit) r.push(aura.id)
    state.flow = state.flow ?? {}
    // stamp with nextId (bumps on every entity creation) so disabledByEffect trusts
    // the index only while no new source has entered since; otherwise it full-scans.
    state.flow.disablerIndex = { gen: state.nextId, u, a, r, area: (state.flow.areaDisables?.length ?? 0) > 0 }
  }
  // Index of static keyword/power GRANT + keyword-REMOVE sources — the entities that own a
  // grantsKeywords/grantsPower/aura|site|artifactGrants*/removesKeywords hook. effKeywords/powerModifiers
  // iterate ONLY these (see statics.ts grantSources/removeSources) instead of the whole board, so the
  // common board (vanilla minions + self-conditional cards) costs O(1). Same gen-stamp + full-scan
  // fallback as disablerIndex; self-only granters are excluded (applied via direct self-eval).
  state.flow.staticGrantIndex = buildStaticGrantIndex(state)
  // continuous silencing statics (Bower of Bliss, Sisters of Silence): units
  // hushed by a silencesUnit hook carry a marker so the hush lifts when the
  // silencer leaves
  const silencers = silencerSources(state)
  const unitSilencerHush = settleUnitSilencers(state, silencers)
  // silencing units first, so the others are judged against their settled state
  const order = [...silencers.units, ...Object.values(state.units).filter((u) => !unitSilencerHush.has(u.id))]
  for (const u of order) {
    if (u.isAvatar) continue
    // a unit that "can't be silenced" (Monks of Kobalsa, Bedrock, an Onslaught'd ally…) — a silencing
    // static (Root Spider, Bower of Bliss, Sisters of Silence) simply doesn't touch it.
    const hush = (unitSilencerHush.get(u.id) ?? (hushedByStatic(state, u, silencers) && !silenceImmune(state, u))) || silencedByOwnShield(state, u)
    if (hush && !u.silenced) {
      u.silenced = true
      u.counters = { ...u.counters, hushed: 1 }
    } else if (!hush && u.counters?.hushed) {
      u.silenced = undefined
      delete u.counters.hushed
    }
  }
  // Land Deed: "Bearer has 'You control this site.'" is an ongoing ability (Codex, Ordering Ongoing
  // Effects: applied in the Control layer) — the bearer's controller holds the site as soon as the
  // bearer is on it, not at the next turn boundary (FAQ: a site gained mid-turn gives mana at once).
  // Rubble included (FAQ: you control the Rubble). Only the site its own square holds (Mountain Giant FAQ).
  // The control lasts only while a bearer holds the Deed there: once none does (it died, walked off, dropped
  // it), the site goes back to whoever controlled it before the claim (flow.deedClaims).
  applyLandDeeds(state)
  // permanent Stealth-stripping statics from sites (Watchtower)
  for (const site of Object.values(state.sites)) {
    const mode = getScript(site.name)?.stripStealth
    if (!mode || site.isRubble || site.controller === null || siteSilenced(state, site)) continue
    for (const u of Object.values(state.units)) {
      if (!u.stealth || u.controller === site.controller || u.region !== 'surface') continue
      const near = nearbySquaresW(state, site.x, site.y).some((s) => s.x === u.x && s.y === u.y)
      if ((mode === 'global' || near) && siteAt(state, u.x, u.y)) {
        u.stealth = false
        pushLog(state, site.controller, `${u.name} is spotted from ${site.name}!`)
      }
    }
  }
  // permanent Stealth-stripping statics (Master Tracker, Hunting Party...)
  for (const stripper of Object.values(state.units)) {
    const mode = getScript(stripper.name)?.stripStealth
    if (mode && !abilitiesOff(state, stripper)) {
      for (const u of Object.values(state.units)) {
        if (!u.stealth || u.controller === stripper.controller) continue
        // "nearby enemies" stay in the stripper's own region (Codex, Nearby)
        const near = u.region === stripper.region && nearbySquaresW(state, stripper.x, stripper.y).some((s) => s.x === u.x && s.y === u.y)
        if (mode === 'global' || near) {
          u.stealth = false
          pushLog(state, stripper.controller, `${u.name} is spotted by ${stripper.name}!`)
        }
      }
    }
    // Ward-stripping statics (Order of the Pale Worm)
    if (getScript(stripper.name)?.stripWard) {
      for (const u of Object.values(state.units)) {
        if (u.ward && nearbySquaresW(state, stripper.x, stripper.y).some((s) => s.x === u.x && s.y === u.y)) {
          u.ward = false
          pushLog(state, stripper.controller, `${u.name}'s ward gutters out.`)
        }
      }
      for (const s of Object.values(state.sites)) {
        if (s.ward && nearbySquaresW(state, stripper.x, stripper.y).some((q) => q.x === s.x && q.y === s.y)) {
          s.ward = false
          pushLog(state, stripper.controller, `${s.name}'s ward gutters out.`)
        }
      }
    }
  }
  // Ward mark (like Stealth): a minion or site that becomes DISABLED loses its Ward mark (Codex,
  // Disabled). A SILENCED one keeps it (Codex, Silenced: a minion that already has a Stealth or Ward
  // mark and then is silenced "will retain the mark!"). Only warded things
  // are checked (cheap), and once lost it stays lost until re-warded. (A minion still
  // ENTERING isn't yet "at rest", so an at-rest disabler doesn't count against it here —
  // that exemption lives in disabledByEffect, so a just-cast Archangel Michael keeps its Ward
  // while its Genesis resolves; it only loses it if it truly comes to rest still disabled.)
  for (const u of Object.values(state.units)) {
    if (!u.ward) continue
    // only a DISABLED minion loses it (a silenced one keeps the mark). A Basilisk's at-rest gaze
    // disables a unit sitting still (→ ward gone), but a unit that is acting / entering / PARTAKING IN
    // A BATTLE is not disabled, so it KEEPS its ward for that fight (isDisabled already exempts those).
    // "Evil minions can't be warded" (rulebook): a minion that BECOMES Evil immediately loses its ward —
    // whether printed-Evil, a Corruptor's subtype rewrite, a transform, or a control change that puts it
    // under a Corruptor. Uses INTRINSIC Evil, so a Persecutor BRAND (not real Evil) does NOT strip it.
    // "Can't be modified" also means it can't have a Ward mark (Codex) — whatever wrote one.
    if (isDisabled(state, u) || (!u.isAvatar && isEvilUnitIntrinsic(state, u)) || cantHaveMark(state, u, 'ward')) {
      u.ward = false
      pushLog(state, u.controller, `${u.name} loses its ward.`)
    }
  }
  for (const s of Object.values(state.sites)) {
    if (!s.ward) continue
    if (s.isRubble || siteDisabled(state, s) || siteCantBeModified(state, s)) {
      s.ward = false
      if (s.controller !== null) pushLog(state, s.controller, `${s.name} loses its ward.`)
    }
  }
  // Stealth likewise (Codex, Disabled: "loses Stealth and Ward marks"): a minion that becomes
  // DISABLED loses its Stealth token. Once removed it stays gone even if the disable later lifts —
  // it does NOT auto-return (FAQ: "permanently lose stealth = remove the token; it can gain stealth
  // later"). A SILENCED minion keeps the mark (Codex, Silenced: "it will retain the mark!").
  for (const u of Object.values(state.units)) {
    if (!u.stealth) continue
    if (isDisabled(state, u) || cantHaveMark(state, u, 'stealth')) { // unmodifiable: no Stealth mark (Codex)
      u.stealth = false
      pushLog(state, u.controller, `${u.name} is revealed — its Stealth is broken.`)
    }
  }
  // A continuous "you control all X" ability (Pied Piper) is an ability too: a silenced or disabled
  // lord loses it, so its claimed court reverts to each minion's previous controller — exactly like
  // Ward/Stealth above. Only opted-in lords (releaseControlWhenHushed) release here, since they
  // re-establish their court on their next sweep; a one-shot claimer (Returned King) is left alone.
  // Leaving the realm is handled separately in removeUnitFromRealm.
  {
    const court = state.flow?.kingsCourt as { unitId: string; back: PlayerId; by?: string }[] | undefined
    if (court?.length) {
      state.flow!.kingsCourt = court.filter((rec) => {
        const lord = rec.by ? state.units[rec.by] : undefined
        if (lord && getScript(lord.name)?.releaseControlWhenHushed && (lord.silenced || isDisabled(state, lord))) {
          const u = state.units[rec.unitId]
          if (u && u.controller !== rec.back) {
            u.controller = rec.back
            pushLog(state, rec.back, `${u.name} slips free as ${lord.name} falls silent.`)
          }
          return false
        }
        return true
      })
    }
  }
  // A carrier drags everything it carries wherever it goes — moved, pushed, burrowed,
  // submerged, teleported, willing or not. Re-anchor each carrier's cargo (artifacts
  // AND swallowed/carried units, recursively) to the carrier's square + region, so a
  // region change like Cave-In's burrow takes the carried artifacts down with it.
  for (const u of Object.values(state.units)) {
    if (!u.carriedBy && (u.carrying.length > 0 || u.carryingUnits.length > 0)) syncCarried(state, u)
  }
  // conditional control reversions (Love Potion charms, Infiltrate)
  if (state.flow?.charms?.length) {
    state.flow.charms = state.flow.charms.filter((c: any) => {
      const u = state.units[c.unitId]
      if (!u) return false
      if (!state.units[c.anchorId]) {
        u.controller = c.to
        pushLog(state, c.to, `${u.name}'s charm is broken.`)
        return false
      }
      return true
    })
  }
  // leashed units (Apostles' Angel) are banished when their anchor leaves
  if (state.flow?.leashes?.length) {
    state.flow.leashes = state.flow.leashes.filter((l: any) => {
      const u = state.units[l.unitId]
      if (!u) return false
      if (!state.units[l.anchorId]) {
        banishUnit(state, u.id)
        return false
      }
      return true
    })
  }
  if (state.flow?.infiltrations?.length) {
    state.flow.infiltrations = state.flow.infiltrations.filter((c: any) => {
      const u = state.units[c.unitId]
      if (!u) return false
      if (!u.stealth) {
        u.controller = c.to
        pushLog(state, c.to, `${u.name}'s cover is blown — it returns to its owner.`)
        return false
      }
      return true
    })
  }
  // Cage of Sidrak: locked minions are carried by the Cage — they ride with it and stay tapped +
  // disabled (the disable is the Cage's disablesOther keyed on counters.caged). If the Cage has
  // left the realm they are freed (link dropped, caged marker cleared); if a linked minion is gone
  // its link is dropped; otherwise the minion is kept on the Cage's square (drag-with-cage). A
  // teleport OUT already dropped the link in ctx.teleport, so it is not dragged back here.
  if (state.flow?.cagedUnits?.length) {
    state.flow.cagedUnits = (state.flow.cagedUnits as { unitId: string; cageId: string }[]).filter((c) => {
      const u = state.units[c.unitId]
      if (!u) return false
      const cage = state.artifacts[c.cageId]
      if (!cage) {
        if (u.counters) delete u.counters.caged
        pushLog(state, u.controller, `${u.name} is freed as the Cage of Sidrak is undone.`)
        return false
      }
      u.x = cage.x
      u.y = cage.y
      u.region = cage.region
      tapUnit(state, u)
      u.counters = { ...u.counters, caged: 1 }
      return true
    })
  }
  // caster-locked spells live in the caster's own zone (Morgana/Omphalos/Gabriel).
  // When that caster leaves the realm, its zone is gone: the spells go to the
  // owner's cemetery. A loaded collection-cast copy (Silver Bullet/Toolbox/Malleus
  // lend) instead simply vanishes with its caster. Silenced/disabled ≠ gone.
  if (state.flow?.lockedCards?.length) {
    const survivors: any[] = []
    for (const l of state.flow.lockedCards as { cardId: string; casterId: string }[]) {
      if (state.units[l.casterId] || state.artifacts[l.casterId]) {
        survivors.push(l)
        continue
      }
      const card = state.cards[l.cardId]
      const holder = state.players.find((p) => p.hand.includes(l.cardId))
      if (card && holder) {
        holder.hand.splice(holder.hand.indexOf(l.cardId), 1)
        if ((state.flow?.lends ?? []).some((e: any) => e.cardId === l.cardId)) {
          state.flow.lends = (state.flow.lends ?? []).filter((e: any) => e.cardId !== l.cardId)
          pushLog(state, holder.id, `${card.name} fades — the caster that loaded it is gone.`)
        } else {
          state.players[card.owner].cemetery.push(l.cardId)
          pushLog(state, holder.id, `${card.name} is discarded — only its bonded caster could cast it.`)
        }
      }
    }
    state.flow.lockedCards = survivors
  }
  let changed = true
  let guard = 0
  while (changed && guard++ < 20) {
    changed = false
    // units dying together: the NON-ACTIVE player's go first, so their deathrites resolve first
    // (Codex, Simultaneous Triggers — the same order as emitEvent's)
    const active = state.activePlayer
    // every unit lethally damaged as this sweep starts dies in it — together: a trigger from one of them
    // dying first (Squirming Mass gaining the dead minion's power) can't lift another out of it
    const lethalAtSweep = new Set(Object.values(state.units)
      .filter((u) => !u.isAvatar && u.damage > 0 && effDefence(state, u) >= 0 && u.damage >= effDefence(state, u))
      .map((u) => u.id))
    const byTurn = Object.values(state.units).sort((a, b) => (a.controller === active ? 1 : 0) - (b.controller === active ? 1 : 0))
    for (const unit of byTurn) {
      if (unit.controller === active) flushDeferredSelfDamaged(state) // the non-active side's deaths are done
      // A square with a site has no void: anything left in the void of a sited square
      // is placed atop it (rulebook). Do this before region-legality so voidwalkers
      // don't linger in a phantom void — and so non-voidwalkers gifted/summoned to them
      // aren't wrongly banished. Applies to avatars too (site played onto a void avatar).
      // EXCEPTION — "The Void" (siteAlsoVoid): that site's surface/subsurface ALSO count as void, so
      // the void there is real and we must NOT lift a unit out of it.
      if (unit.region === 'void' && siteAt(state, unit.x, unit.y) && !isVoidAt(state, unit.x, unit.y)) {
        unit.region = 'surface'
        for (const artId of unit.carrying) {
          const art = state.artifacts[artId]
          if (art) art.region = 'surface'
        }
        changed = true
      }
      // "The Void" (siteAlsoVoid): its locations also count as void, so a minion WITHOUT Voidwalk
      // standing on it — whatever region — is banished, exactly like one in an empty void square (FAQ).
      // (Avatars are never banished; a carried unit rides its carrier and is handled with it.)
      if (!unit.isAvatar && !unit.carriedBy && siteAt(state, unit.x, unit.y)
          && isVoidAt(state, unit.x, unit.y) && !effKeywords(state, unit).voidwalk) {
        banishUnit(state, unit.id)
        changed = true
        continue
      }
      // Subsurface terrain flip: the underground and underwater levels of a square are
      // the SAME physical subsurface — only the label follows the site's terrain. When a
      // site floods (land→water) or is drained by Drought (water→land), a unit already in
      // that subsurface flips region to match. A creature that can live in the new
      // subsurface stays there — e.g. a burrowed unit that ALSO has Submerge becomes
      // submerged when its site floods, instead of drowning — while one that can't falls
      // through to the death check below. Oversized units flip only if their whole
      // footprint is the new terrain (same rule as a forced Bury/Drown).
      if (unit.region === 'underground' || unit.region === 'underwater') {
        const kw = effKeywords(state, unit)
        const terrain = terrainAt(state, unit.x, unit.y)
        const flipTo =
          unit.region === 'underground' && terrain === 'water' && kw.submerge
            ? 'underwater'
            : unit.region === 'underwater' && terrain === 'land' && kw.burrowing
              ? 'underground'
              : null
        if (flipTo && footprintAllTerrain(state, unit, terrain)) {
          unit.region = flipTo
          for (const artId of unit.carrying) {
            const art = state.artifacts[artId]
            if (art) art.region = flipTo
          }
          changed = true
        }
      }
      if (unit.isAvatar) {
        // An avatar flipped to a side it doesn't have (an Imposter that used Druid's Bruin flip) is a
        // blanked husk: its controller no longer has an Avatar in play and loses the game (FAQ). This is
        // NOT a death blow — no damage, so Altar of Malachai can't save it — the loss is immediate. (A
        // real double-face like the Druid keeps a valid back side and is unaffected.)
        if ((state.phase as string) !== 'over' && unit.flipped && !findCard(unit.name)?.flipText) {
          state.winner = opponent(unit.controller)
          state.phase = 'over'
          pushLog(state, unit.controller, `${state.players[unit.controller].name}'s Imposter flips to a faceless husk — with no Avatar in play, they lose the game!`)
          changed = true
        }
        continue
      }
      // lethal accumulated damage, or a deferred Lethal blow
      const doomed = ((state.flow?.lethalDoomed ?? []) as string[]).includes(unit.id)
      if (doomed) state.flow!.lethalDoomed = (state.flow!.lethalDoomed as string[]).filter((id) => id !== unit.id)
      if (doomed || lethalAtSweep.has(unit.id) || (unit.damage >= effDefence(state, unit) && effDefence(state, unit) >= 0 && unit.damage > 0)) {
        killUnit(state, unit.id)
        changed = true
        continue
      }
      // Seirawan Hydra: "immediately heals from damage that doesn't kill it." Resolved HERE,
      // AFTER the lethal check above — so 6 damage all at once, or simultaneous batched blows that
      // together total its life (two Bosk Trolls defending), still kill it, while any damage that
      // leaves it alive (Arcane Barrage, one point at a time) is wiped. A Lethal-flagged blow has
      // already destroyed it via the lethal path in dealDamageToUnit before reaching here. Not a
      // `changed` cause — healing to 0 is terminal, so this never re-loops.
      if (unit.damage > 0 && getScript(unit.name)?.healsNonlethalDamage && !abilitiesOff(state, unit)) {
        unit.damage = 0
        pushLog(state, unit.controller, `${unit.name} regrows its wounded heads.`)
      }
      // illegal region occupancy
      // An animated aura minion (Enchantress) lives on its enchantment, and an aura occupies only the
      // surface of sites and the void (codex).
      if (unit.counters?.animatedAura) {
        // The minion IS its enchantment. It DIES — to the cemetery, dragging its aura along (onAnyDeath) —
        // if the aura is gone (DISPELLED / banished — the animation has nothing left to embody), or if it
        // goes beneath a site (burrowed underground, submerged/flooded underwater — no aura can be there).
        // Over the void it is a minion there like any other: banished unless it has Voidwalk (an oversized
        // one by the shared footprint rule below, Cloud City FAQ).
        const auraGone = !state.auras[String(unit.counters.animatedAura)]
        if (auraGone || !auraCanOccupy(unit.region)) { // gone beneath a site, where no aura can be
          killUnit(state, unit.id)
          changed = true
        } else if (unit.size === '2x2') {
          if (settleOversizedFootprint(state, unit) !== 'ok') changed = true
        } else if (occupiedSquares(unit).some((s) => !siteAt(state, s.x, s.y) && !canExistIn(state, unit, 'void', s.x, s.y))) {
          banishUnit(state, unit.id) // over the void without Voidwalk
          changed = true
        }
        continue
      }
      if (unit.size === '2x2') {
        if (settleOversizedFootprint(state, unit) !== 'ok') changed = true
        continue
      }
      if (!canExistIn(state, unit, unit.region, unit.x, unit.y)) {
        if (unit.region === 'void') {
          banishUnit(state, unit.id)
        } else {
          // Spider power washing — a subsurface Root Spider that can't survive its now-flooded site
          if (unit.name === 'Root Spider' && (unit.region === 'underground' || unit.region === 'underwater'))
            awardAchievement(state, 'spider-power-washing', state.activePlayer)
          // DROWNING is central: a minion that can't exist UNDERWATER (no Submerge) dies BY DROWNING,
          // however it got there — Drown/forcedSubsurface, a flooding site, a forced relocation into water,
          // or losing Submerge to disable/silence. Fire onDrowned for EVERY such death (not only trySubmerge),
          // so Watery Grave and friends hear it. (killUnit already fires death events here, so this is safe.)
          const drowned = unit.region === 'underwater' ? { ...unit } : null
          killUnit(state, unit.id)
          if (drowned) { pushLog(state, null, `${drowned.name} drowns!`); emitEvent(state, 'onDrowned', drowned) }
        }
        changed = true
      }
    }
    // A sited square has no void: a GROUND artifact left in the void of a now-sited square is lifted
    // atop it — the same rule as the void-unit lift above (e.g. playing a site under a conjured artifact).
    for (const art of Object.values(state.artifacts)) {
      if (!art.carriedBy && art.region === 'void' && siteAt(state, art.x, art.y) && !isVoidAt(state, art.x, art.y)) {
        art.region = 'surface'
        changed = true
      }
      // Subsurface terrain flip for GROUND artifacts too: the underground and underwater levels are the
      // same subsurface, so a buried artifact becomes sunken when its site floods, and vice versa under
      // Drought. (Artifacts never drown — they just follow the label. Carried ones ride their carrier.)
      if (!art.carriedBy && (art.region === 'underground' || art.region === 'underwater')) {
        const terrain = terrainAt(state, art.x, art.y)
        const flipTo = terrain === 'water' ? 'underwater' : terrain === 'land' ? 'underground' : null
        if (flipTo && art.region !== flipTo) {
          art.region = flipTo
          changed = true
        }
      }
    }
  }
  // Monuments that break from ABSORBED damage (Makeshift Barricade) settle at the OUTERMOST state check —
  // the true end of a simultaneous-damage event. Every prevented blow returned before its own
  // checkStateBased, so all the simultaneous absorptions have accrued onto the artifact by now; nested
  // (trigger-driven) checks run at sbDepth > 1 and must NOT settle/reset mid-event.
  if (sbDepth === 1) settleAbsorbBreak(state)
  flushDeferredSelfDamaged(state)
  flushDamageSettled(state)
  applyLandDeeds(state) // again after this settle's deaths: a dead bearer's site reverts at once
  } finally {
    sbDepth--
    // top-level settle done → survivors weren't killed by the just-resolved damage; wipe the
    // per-victim credit so a LATER, separate attack doesn't inherit these damagers as killers.
    if (sbDepth === 0 && state.flow) state.flow.damageCredit = {}
  }
}

/** Is damage landing simultaneously right now (a combat strike pass, or one card effect's damage event)?
 *  Then a "survives damage" check must wait for the whole of it: queue it, and the listener's
 *  onDamageSettled runs after the deaths settle (Sawbones mustn't heal between two simultaneous blows). */
export function deferUntilDamageSettled(state: GameState, listenerId: string, victimId: string): boolean {
  if (!state.flow?.wardAbsorbed && !inDamageEvent(state)) return false
  state.flow.damageSettledQueue = [...((state.flow.damageSettledQueue ?? []) as { listenerId: string; victimId: string }[]), { listenerId, victimId }]
  return true
}

function flushDamageSettled(state: GameState): void {
  const q = state.flow?.damageSettledQueue as { listenerId: string; victimId: string }[] | undefined
  if (!q?.length || state.flow.wardAbsorbed || inDamageEvent(state)) return
  state.flow.damageSettledQueue = []
  for (const d of q) {
    const l = state.units[d.listenerId]
    const hook = l ? getScript(l.name)?.onDamageSettled : undefined
    if (l && hook && !abilitiesOff(state, l)) hook(makeCtx(state, l.id, l.controller, []), d.victimId)
  }
}

/** fire the active player's "whenever this takes damage" triggers parked during a simultaneous strike pass
 *  (see applyResolvedDamage); a unit that has left the realm since has nothing left to trigger */
function flushDeferredSelfDamaged(state: GameState): void {
  const q = state.flow?.deferredSelfDamaged as { unitId: string; n: number; name?: string; controller?: PlayerId }[] | undefined
  if (!q?.length) return
  state.flow.deferredSelfDamaged = []
  for (const d of q) {
    const u = state.units[d.unitId]
    // a damage-event entry carries a snapshot: it still resolves after the unit died of that damage
    if (!u && d.name && d.controller !== undefined) {
      getScript(d.name)?.onSelfDamaged?.(makeCtx(state, d.unitId, d.controller, [], undefined, undefined, undefined, d.name), d.n)
      continue
    }
    const s = u ? getScript(u.name) : undefined
    if (u && s?.onSelfDamaged && !u.silenced && !isDisabled(state, u)) s.onSelfDamaged(makeCtx(state, u.id, u.controller, []), d.n)
  }
}

/** Land Deed's ongoing control (see checkStateBased): the bearer's controller holds the site its square holds;
 *  a claim nobody bears any more reverts to the site's previous controller. */
function applyLandDeeds(state: GameState): void {
  const held = new Set<string>()
  const claims = (state.flow?.deedClaims ?? {}) as Record<string, { prev: PlayerId | null; by: PlayerId }>
  for (const art of Object.values(state.artifacts)) {
    if (!art.carriedBy || !artScript(state, art)?.bearerControlsSite) continue
    const bearer = state.units[art.carriedBy]
    const site = bearer && bearer.region !== 'void' ? siteAt(state, art.x, art.y) : undefined
    if (!bearer || !site) continue
    held.add(site.id)
    if (site.controller !== bearer.controller) {
      if (!claims[site.id]) claims[site.id] = { prev: site.controller, by: bearer.controller }
      else claims[site.id].by = bearer.controller
      site.controller = bearer.controller
      pushLog(state, bearer.controller, `The Land Deed claims ${site.name}.`)
    }
  }
  for (const [siteId, c] of Object.entries(claims)) {
    if (held.has(siteId)) continue
    const site = state.sites[siteId]
    if (site && site.controller === c.by && c.prev !== c.by) {
      site.controller = c.prev
      pushLog(state, c.prev, `With no one bearing the Land Deed, ${site.name} returns to its controller.`)
    }
    delete claims[siteId]
  }
  if (Object.keys(claims).length) { state.flow = state.flow ?? {}; state.flow.deedClaims = claims } else if (state.flow?.deedClaims) delete state.flow.deedClaims
}

/** Break any absorb-monument (Makeshift Barricade) whose damage tally reached its threshold this event,
 *  then clear every such tally so the next simultaneous event starts fresh. Called only at the outermost
 *  checkStateBased, when the whole event has resolved. */
function settleAbsorbBreak(state: GameState): void {
  for (const art of Object.values(state.artifacts)) {
    const threshold = getScript(art.name)?.breaksWhenAbsorbed
    if (threshold === undefined) continue
    const absorbed = art.counters?.absorbed ?? 0
    if (absorbed <= 0) continue
    if (absorbed >= threshold) {
      const owner = artifactController(state, art)
      if (art.carriedBy) {
        const carrier = state.units[art.carriedBy]
        if (carrier) carrier.carrying = carrier.carrying.filter((id) => id !== art.id)
      }
      const card = state.cards[art.cardId]
      if (card) toCemetery(state, card.id)
      delete state.artifacts[art.id]
      pushLog(state, owner ?? null, `${art.name} splinters apart!`)
    } else if (art.counters) {
      delete art.counters.absorbed // it held — reset the tally for the next event
    }
  }
}

// ---- token summoning ----

export function summonToken(state: GameState, name: string, owner: PlayerId, x: number, y: number, region: Region = 'surface'): UnitState | null {
  const def = getCard(name)
  const cardId = newId(state, 'c')
  const unitId = newId(state, 'u')
  const unit: UnitState = {
    id: unitId,
    cardId,
    name,
    owner,
    controller: owner,
    isAvatar: false,
    x,
    y,
    region,
    tapped: false,
    damage: 0,
    enteredTurn: state.turn,
    modifiers: [],
    carrying: [],
    carryingUnits: [],
    usedThisTurn: {},
  }
  if (summonBlockedAt(state, { x, y, region }, unit)) return null // No Man's Land, Crucifix… — the token can't be summoned here
  state.cards[cardId] = { id: cardId, name, owner, isToken: true, art: tokenArtFor(state, owner, name) }
  state.units[unitId] = unit
  giveEntryLances(state, unit)
  pushLog(state, owner, `A ${def.name} token appears.`)
  emitUnitEnters(state, unit)
  applySummonTax(state, unit) // owed even if its entry killed it (Bottomless Pit): the summon happened
  checkStateBased(state)
  return state.units[unitId] ?? null
}

/** TRANSFORM a minion into a token (Pollimorph's Frog, Degradation's Foot Soldier). A transform is not an
 *  entry: the token takes the minion's place, controller and summoning status, and NOTHING "enters" —
 *  no Genesis, no "whenever … enters" trigger (the Druid's thorns), no summon ban (No Man's Land), no
 *  summon tax (Mock Court), no "summoned nearby" banish (Order of the White Wing). The old card is
 *  removed from the game and its cargo stays behind (FAQ). An Avatar or a "can't be modified" minion
 *  can't be transformed. */
export function transformIntoToken(state: GameState, unit: UnitState, name: string): UnitState | null {
  if (unit.isAvatar) return null
  if (isUnmodifiable(state, unit)) { pushLog(state, unit.controller, `${unit.name} can't be modified.`); return null }
  const { x, y, region, controller, enteredTurn } = unit
  if (removeUnitFromRealm(state, unit.id)) delete state.units[unit.id]
  const cardId = newId(state, 'c')
  state.cards[cardId] = { id: cardId, name, owner: controller, isToken: true, art: tokenArtFor(state, controller, name) }
  const token: UnitState = {
    id: newId(state, 'u'), cardId, name, owner: controller, controller, isAvatar: false, x, y, region,
    tapped: false, damage: 0, enteredTurn, modifiers: [], carrying: [], carryingUnits: [], usedThisTurn: {},
    counters: { transformed: 1 },
  }
  state.units[token.id] = token
  pushLog(state, controller, `${unit.name} transforms into a ${name}.`)
  checkStateBased(state)
  return state.units[token.id] ?? null
}

// ---- the EffectAPI context handed to card scripts ----

/** Synthesize a positioned pseudo-unit for a spellcaster ARTIFACT source (Omphalos & kin), so
 *  effects that read the caster's board position work when the "caster" is an artifact, not a unit.
 *  Kept in lockstep with casting.ts resolveCaster (which does the same for the cost/threshold pass). */
function artifactCasterUnit(state: GameState, sourceId: string, controller: PlayerId): UnitState | undefined {
  const art = state.artifacts[sourceId]
  if (!art || artifactSilenced(state, art) || !getKeywords(art.name).spellcaster) return undefined
  const ctrl = artifactController(state, art)
  return {
    id: art.id, cardId: art.cardId, name: art.name,
    owner: state.cards[art.cardId]?.owner ?? controller, controller: ctrl ?? controller,
    isAvatar: false, x: art.x, y: art.y, region: art.region,
    tapped: false, damage: 0, enteredTurn: -1, modifiers: [], carrying: [], carryingUnits: [], usedThisTurn: {},
  }
}

/** Synthesize a positioned pseudo-unit for a spellcaster SITE source (River of Flame, a Merlin's Tower-
 *  granted caster). A site occupies BOTH its surface and its subsurface, so `region` carries the chosen
 *  casting region (see casting.ts' region prompt); it defaults to the surface. Without this, a spell that
 *  reads `ctx.caster` (a projectile, or a positional blast like Minor Explosion) crashed on a site caster. */
function siteCasterUnit(state: GameState, sourceId: string, controller: PlayerId, region?: Region): UnitState | undefined {
  const site = state.sites[sourceId]
  if (!site) return undefined
  return {
    id: site.id, cardId: site.cardId, name: site.name,
    owner: state.cards[site.cardId]?.owner ?? controller, controller: site.controller ?? controller,
    isAvatar: false, x: site.x, y: site.y, region: region ?? 'surface',
    tapped: false, damage: 0, enteredTurn: -1, modifiers: [], carrying: [], carryingUnits: [], usedThisTurn: {},
  }
}

/** A card script's continuation to run once a move is over (TeleportOpts.then), with the context to
 *  rebuild its EffectAPI from — plain data, so a paused drag can carry it in state.flow. */
interface ThenRef {
  card: string
  key: string
  ctx: Record<string, unknown>
  sourceId: string
  controller: PlayerId
  targets: TargetRef[]
  at?: { x: number; y: number; region?: Region }
  extra?: any
  meta?: { kind: DamageSource['kind']; name?: string; elements?: string[] }
  /** a borrowed ability's lender (makeCtx routeOverride) */
  route?: string
}

function runThen(state: GameState, then: ThenRef | undefined): void {
  if (!then) return
  const fn = getScript(then.card)?.conts?.[then.key]
  if (fn) fn(makeCtx(state, then.sourceId, then.controller, then.targets, then.at, then.extra, then.meta, then.card, then.route), then.ctx, null)
}

/** a paused drag of `unitId` runs `then` when it is done */
function parkThen(state: GameState, unitId: string, then: ThenRef | undefined): void {
  if (!then) return
  const step = ((state.flow?.turnSteps ?? []) as { cont: string; ctx: { unitId?: string; then?: ThenRef } }[])
    .find((t) => t.cont === 'teleport:walk' && t.ctx.unitId === unitId)
  if (step) step.ctx.then = then
  else runThen(state, then)
}

/** A forced push / pull in a straight line (ctx.teleport with `push`), one step at a time: each step fires
 *  the squares' enter triggers, and a step whose trigger asked something stops the drag there until that
 *  is settled (Codex, Storyline: "each step is resolved one at a time"). 'paused' when it stopped.
 *  Forced movement ignores the unit's own movement limits (Immobile, walls, Burrowing/Submerge/Voidwalk);
 *  a void gap can't be crossed, and forced / push-only entry bans still stop it (Gnome Hollows, Bailey,
 *  Perilous Bridge). */
function pushWalk(state: GameState, unitId: string, sx: number, sy: number, steps: number, push: boolean): 'paused' | void {
  const u = state.units[unitId]
  if (!u) return
  const canEnter = (a: { x: number; y: number; region: Region }, b: { x: number; y: number; region: Region }) =>
    !!siteAt(state, b.x, b.y) && siteEntryAllowed(state, u, a, b, true, push)
  // under Magellan Globe a step off one edge lands on the opposite one (no Globe: off the board, so it stops)
  const wrap = edgesConnected(state)
  const wrapStep = (x: number, y: number) => (wrap ? { x: (x + GRID_W) % GRID_W, y: (y + GRID_H) % GRID_H } : { x, y })
  state.flow = state.flow ?? {}
  // while it is being dragged the unit is NOT "at rest", so an at-rest disabler (Hillock Basilisk /
  // Stone-Gaze Gorgons) can't freeze it in a square it is merely passing through. It settles — and
  // becomes disable-able again — only once it stops.
  if (!((state.flow.entering as string[] | undefined) ?? []).includes(u.id)) {
    state.flow.entering = [...((state.flow.entering as string[] | undefined) ?? []), u.id]
  }
  let paused = false
  try {
    for (let i = 1; i <= steps; i++) {
      const stepFrom = { x: u.x, y: u.y, region: u.region }
      const next = { ...wrapStep(u.x + sx, u.y + sy), region: u.region }
      if (!canEnter(stepFrom, next)) break // blocked — it comes to rest on the last square it entered
      u.x = next.x; u.y = next.y
      // final=true on the square it actually STOPS on (the destination, or where a ban halts it) so
      // "stops here" triggers (Vaults of Zul, Flame of the First Ones) fire once, at rest — while
      // pass-through squares emit final=false and only fire "enters/leaves" triggers.
      const after = { ...wrapStep(u.x + sx, u.y + sy), region: u.region }
      const isFinal = i === steps || !canEnter({ x: u.x, y: u.y, region: u.region }, after)
      const asked = state.prompts.length
      emitUnitMoved(state, u, stepFrom, 'forced', isFinal)
      if (!state.units[u.id]) return // a trigger (Briar Patch thorns…) killed the mover mid-drag
      syncCarried(state, u)
      if (u.carriedBy) {
        const carrier = state.units[u.carriedBy]
        if (!carrier || carrier.x !== u.x || carrier.y !== u.y || carrier.region !== u.region) detachFromCarrier(state, u)
      }
      checkStateBased(state)
      if (!state.units[u.id]) return
      if (isFinal) break
      if (state.prompts.length > asked) {
        paused = true
        resumeWhenSettled(state, 'teleport:walk', { unitId: u.id, sx, sy, steps: steps - i, push })
        return 'paused'
      }
    }
  } finally {
    if (!paused) settleEntering(state, u.id) // it has come to rest — an at-rest disabler now bites it here
  }
  checkStateBased(state)
}

registerCont('teleport:walk', (state, c: { unitId: string; sx: number; sy: number; steps: number; push: boolean; then?: ThenRef }) => {
  if (pushWalk(state, c.unitId, c.sx, c.sy, c.steps, c.push) === 'paused') parkThen(state, c.unitId, c.then)
  else runThen(state, c.then)
})

export function makeCtx(
  state: GameState,
  sourceId: string,
  controller: PlayerId,
  targets: TargetRef[],
  at?: { x: number; y: number; region?: Region },
  extra?: any,
  meta?: { kind: DamageSource['kind']; name?: string; elements?: string[] },
  /** the card whose script this effect belongs to, for routing its follow-up prompts when the source has
   *  already left play (resolvePrompt passes the name it parsed from the `script:<card>:<key>` cont). */
  routeName?: string,
  /** a BORROWED ability's lender (AbilityDef.contOwner — Vivien, Pallid Bust…): every prompt of its chain
   *  routes to the lender's script, at any depth, though the source unit is the borrower. Carried along
   *  in the prompt ctx as `__route` (and in a teleport's ThenRef) so each follow-up keeps it. */
  routeOverride?: string,
): EffectAPI {
  // Resolved NOW, while the source is (usually) still in play: an effect that removes its own card and
  // THEN asks something (Ferryman's Coin banishes itself, then asks which cemetery) must still route that
  // prompt to its script — a lookup at ask-time finds nothing and the answer hit "No continuation script::…".
  noteDamageTargets(state, targets.flatMap((t) => (t && 'unit' in t ? [t.unit] : [])))
  const routeCardName = state.units[sourceId]?.name ?? state.artifacts[sourceId]?.name ?? state.sites[sourceId]?.name
    ?? state.auras[sourceId]?.name ?? state.cards[sourceId]?.name ?? routeName ?? ''
  // A spellcaster ARTIFACT (Dank Omphalos & other Omphaloi, Vivien-as-artifact) casts as a
  // pseudo-unit positioned at the artifact — so a spell that fires from `ctx.caster` (Magic
  // Missiles, Ball Lightning, any projectile) has a real origin instead of crashing on undefined.
  // Mirrors resolveCaster's synthesis; only kicks in when the source isn't a real unit.
  let caster = state.units[sourceId] ?? artifactCasterUnit(state, sourceId, controller) ?? siteCasterUnit(state, sourceId, controller, extra?.castRegion)
  // an OVERSIZED / Rack-stretched caster occupies several squares; when it fires a projectile or a
  // distance-measured blast it picks WHICH square to act from (see casting.ts' origin prompt). Use a
  // repositioned copy so positional reads (ctx.caster.x/y, step distance) measure from that square.
  if (caster && extra?.castOrigin) caster = { ...caster, x: extra.castOrigin.x, y: extra.castOrigin.y }
  // A CARRIED artifact's ability acts through its BEARER: that unit is the one dealing the damage, so it
  // inherits the bearer's Lethal (a Poisonous Dagger makes Ring of Morrigan's bleed lethal) and takes the
  // kill credit. Ground/uncarried artifacts (and non-artifact sources) have no bearer actor.
  const actorUnit = state.units[sourceId] ?? ((): UnitState | undefined => {
    const a = state.artifacts[sourceId]
    return a?.carriedBy ? state.units[a.carriedBy] : undefined
  })()
  const sourceName =
    meta?.name ?? state.units[sourceId]?.name ?? state.sites[sourceId]?.name ?? state.artifacts[sourceId]?.name ?? state.auras[sourceId]?.name
  const damageSource: DamageSource = {
    player: controller,
    kind: meta?.kind ?? 'effect',
    name: sourceName,
    // a UNIT's ability/effect that deals damage gets kill credit (priority 1); a spell's
    // damage does NOT credit the caster-as-damager here (magic is priority 2, via actionCredit).
    sourceUnitId: meta?.kind !== 'magic' ? actorUnit?.id : undefined,
    elements: meta?.elements,
  }
  // Protection from this source (protectedFromSource: Humming Hummocks, Protected from sites): it can't
  // destroy, banish, modify or move the unit. A unit's own ability (not a spell it casts) is a unit source.
  const sourceKind: EffectSourceKind = damageSource.kind === 'magic' ? 'magic'
    : state.units[sourceId] ? 'unit'
    : state.sites[sourceId] ? 'site'
    : state.artifacts[sourceId] ? 'artifact'
    : state.auras[sourceId] ? 'aura'
    : sourceKindOfName(sourceName)
  const shielded = (unitId: string): boolean => {
    const u = state.units[unitId]
    if (!u || !protectedFromSource(state, u, sourceKind)) return false
    pushLog(state, controller, `${u.name} is protected from ${sourceName ?? 'that'}.`)
    return true
  }
  // ctx.teleport's move itself (teleport, below, adds its `then`): 'paused' when a multi-step drag stopped
  // at a step whose trigger asked something — pushWalk resumes it once that is settled.
  const teleportBody = (unitId: string, x: number, y: number, region: Region | undefined, opts: TeleportOpts | undefined): 'paused' | void => {
    const u = state.units[unitId]
    if (!u) return
    const push = !!opts?.push
    // honour a client-chosen oversized PLACEMENT (anchor + rotation) for a GENUINE (non-push) teleport
    // of a multi-square unit — stashed in flow.teleportPlace by castSpell from extra.teleportPlace, so
    // ANY teleport spell/ability (not just Blink) respects it. Consumed once; a forced push never claims
    // it, so a shove elsewhere in the same cast can't steal the choice.
    let shape = opts?.shape
    if (!push && (u.size === '2x2' || (u.extraSquares?.length ?? 0) > 0) && state.flow?.teleportPlace) {
      const pl = state.flow.teleportPlace as { x: number; y: number; shape?: { dx: number; dy: number }[]; from?: { x: number; y: number } }
      delete state.flow.teleportPlace
      // only a placement the engine itself offers at this destination (raw actions could otherwise move
      // the body anywhere, or reshape it) — rotated about the anchor PART the player picked (`from`, which
      // must be one of the body's squares); anything else falls back to the default placement
      const from = pl?.from && Number.isInteger(pl.from.x) && Number.isInteger(pl.from.y) ? { x: pl.from.x, y: pl.from.y } : undefined
      const legal = oversizedTeleportPlacements(state, u, { x, y }, from)
        .find((o) => o.x === pl?.x && o.y === pl?.y && JSON.stringify(o.shape ?? null) === JSON.stringify(pl.shape ?? null))
      if (legal) { x = legal.x; y = legal.y; shape = legal.shape }
    }
    // Cage of Sidrak (golden rule): a locked minion can only leave via TELEPORTATION-based forced
    // movement. A push/pull/drag (River Rapids, Riptide, Scatter…) can't take it out; a genuine
    // Teleport (Blink, Swap) frees it — so we drop the cage link before it moves.
    const caged = (state.flow?.cagedUnits ?? []).find((c: { unitId: string }) => c.unitId === unitId)
    if (caged) {
      if (push) {
        pushLog(state, u.controller, `${u.name} is locked in the Cage of Sidrak — force alone can't free it.`)
        return
      }
      state.flow!.cagedUnits = (state.flow!.cagedUnits as { unitId: string }[]).filter((c) => c.unitId !== unitId)
      if (u.counters) delete u.counters.caged
    }
    // forced-move protection: "can't be moved by force" stops every forced move; an Anchorman, enemy ones
    if (moveProtected(state, u, controller)) {
      pushLog(state, u.controller, `${u.name} holds its ground — it can't be moved by force.`)
      return
    }
    // Sphere of Animosity: a trapped avatar "can't ... be moved by force" out of the trap. Any
    // forced relocation (pull, push, blink, swap, drag) to a square outside the trap is refused;
    // a move to another trap-occupied square is allowed. (Cage of Sidrak's teleport exception was
    // handled above; the Sphere grants no such exception.)
    if (avatarTrapBlocksMove(state, u, x, y)) {
      pushLog(state, u.controller, `${u.name} is held fast by the Sphere of Animosity — force can't drag it out.`)
      return
    }
    // "Avatars can never enter void locations" (Keyword: Void). No forced movement — Mudslide,
    // Windblast, a pull/push/drag or a teleport/swap — may drop an Avatar onto a siteless (void)
    // square. Other units may be shoved into the void (Mudslide spans it); only Avatars can't.
    // (An Avatar can still END UP in the void passively when a site moves out from under it —
    // that path doesn't go through here and doesn't count as "entering".)
    if (u.isAvatar && !siteAt(state, x, y)) {
      pushLog(state, u.controller, `${u.name} can't be forced into the void.`)
      return
    }
    // A PUSH/pull's forced "one step" must land on a real adjacent LOCATION — you can't shove ANY
    // unit into the void (Windblast/Scatter FAQ: a siteless square is the void, not a location). A
    // genuine Teleport/relocation (push: false — Blink, Swap, or a card that places into the void)
    // MAY reach a siteless square; the unit is then banished below if it lacks Voidwalk.
    // EXCEPTION — `intoVoid`: cards whose text deliberately drags/pushes INTO the void (Lacuna Entity
    // "drag to here [in the void]", Nightmare "push it to an adjacent location OR void") keep full
    // push semantics (Cage-lock, push-bans, moveProtected) but ARE allowed to reach a siteless square.
    if (push && !opts?.intoVoid && !siteAt(state, x, y)) {
      pushLog(state, u.controller, `${u.name} can't be pushed into the void.`)
      return
    }
    // site entry restrictions (Gnome Hollows' power cap, Great Wall…) apply to forced relocation
    // too: a unit that "can't enter" a site can't be teleported / Blinked / Teleported into it.
    // A PUSH additionally trips push-only border bans (Perilous Bridge); a Teleport does not.
    const from = { x: u.x, y: u.y, region: u.region }
    const destRegion = region ?? u.region
    const dx = x - from.x, dy = y - from.y
    // A push/pull/drag is FORCED MOVEMENT but it still TAKES STEPS — only a genuine Teleport "moves a
    // unit directly to a specified location without taking any steps in between" (rulebook). So a
    // multi-square drag along a straight line (Grapple Shot, Meat Hook, harpoons, a current…) must pass
    // THROUGH every square between origin and destination, entering each "even if just for a moment"
    // (rulebook), so every square's enter/leave trigger fires — Briar Patch thorns, flipped-Druid
    // thorns, Dark Alley stealth, a Giant Shark's waters, Root Spider… — instead of teleport-jumping
    // past them. We only walk when the move is a straight orthogonal line staying in one region (the
    // real push/pull geometry); a genuine teleport, a region-crossing drag, or a 1-step shove relocates
    // directly below. Oversized / multi-square bodies also fall through to the direct relocation.
    const walk =
      push && destRegion === u.region && (dx === 0) !== (dy === 0) &&
      Math.abs(dx) + Math.abs(dy) > 1 && u.size !== '2x2' && !(u.extraSquares?.length)
    // an explicit stepping push (Slide): N steps one way, crossing the joined edges under Magellan Globe
    const w = opts?.walk
    if (push && w && destRegion === u.region && u.size !== '2x2' && !(u.extraSquares?.length) && Math.abs(w.dx) + Math.abs(w.dy) === 1 && w.steps > 0) {
      return pushWalk(state, u.id, w.dx, w.dy, w.steps, push)
    }
    if (walk) return pushWalk(state, u.id, Math.sign(dx), Math.sign(dy), Math.abs(dx) + Math.abs(dy), push)
    const dest = { x, y, region: destRegion }
    if (!siteEntryAllowed(state, u, from, dest, true, push)) {
      pushLog(state, u.controller, `${u.name} can't enter there.`)
      return
    }
    // Oversized (2x2) / rigid-body (wall, Rack-stretched) units must land their WHOLE footprint on a
    // legal set of locations — all parts in-bounds (Magellan-wrap aware) and sited (rulebook: a
    // teleported oversized unit goes "to a location or set of locations that conforms to its size
    // restrictions and is otherwise legal to occupy"). A relocation that would strand a part off-board
    // or over a void is refused. `opts.shape` carries a player-chosen ROTATION of a wall's footprint;
    // a 2x2 needs none — its anchor corner is just the chosen (x,y).
    const multiBody = u.size === '2x2' || (u.extraSquares?.length ?? 0) > 0
    const footprint = multiBody ? multiSquareDestSquares(state, u, { x, y }, shape) : null
    if (multiBody && (destRegion !== 'surface' || !footprint)) {
      pushLog(state, u.controller, `${u.name} can't fit there.`)
      return
    }
    u.x = x
    u.y = y
    if (region) u.region = region
    // a rigid body's extra parts move with it — re-laid around the new anchor in its current shape, or in a
    // chosen rotation (`shape`). Every teleport/push of a wall, Rack-stretched unit or blob comes through here.
    if (footprint && (u.extraSquares?.length ?? 0) > 0) {
      u.extraSquares = footprint
        .filter((s) => !(s.x === x && s.y === y))
        .map((s) => ({ x: s.x, y: s.y, region: 'surface' as Region }))
    }
    // A square with no site IS the void (rulebook: "A square without a site is part of the void
    // region"). A non-avatar RELOCATED onto one enters the void region; checkStateBased then
    // banishes it unless it has Voidwalk. Only on an actual move (a same-square no-op pull, e.g.
    // Pudge hooking a co-located enemy, must not void a unit that never left). Avatars are guarded.
    const moved = from.x !== u.x || from.y !== u.y
    if (moved && !u.isAvatar && !siteAt(state, u.x, u.y)) u.region = 'void'
    emitUnitMoved(state, u, from)
    // its cargo travels along; if IT was the cargo, the ride is over
    syncCarried(state, u)
    if (u.carriedBy) {
      const carrier = state.units[u.carriedBy]
      if (!carrier || carrier.x !== u.x || carrier.y !== u.y || carrier.region !== u.region) {
        detachFromCarrier(state, u)
      }
    }
    // a genuine teleport (not a push/pull shove) zaps away + glows the destination on the client
    if (moved && !push) recordTeleport(state, u.id, u.name, from, { x: u.x, y: u.y })
    checkStateBased(state)
  }

  return {
    state,
    sourceId,
    controller,
    caster,
    targets,
    at,
    extra,
    log: (msg) => pushLog(state, controller, msg),
    // add mana to the controller and float a "+n 🔮" over THIS source (Field Laborers & friends)
    gainMana: (amount: number) => {
      state.players[controller].mana += amount
      const at = sourceSquare(state, sourceId)
      if (at) recordManaGain(state, at.x, at.y, at.region, amount)
    },
    dealDamage: (target, n) => {
      if ('unit' in target) {
        const u = state.units[target.unit]
        if (u) {
          // Lethal keyword: damage a UNIT deals via its own ability (Sparkmage's
          // spark…) is lethal — e.g. a carried Poisonous Dagger. Spells the bearer
          // casts (kind 'magic') are excluded: the spell deals the damage, not the unit.
          const src = actorUnit
          const lethal = !!src && damageSource.kind !== 'magic' && !u.isAvatar && effKeywords(state, src).lethal
          dealDamageToUnit(state, u, n, controller, { lethal, source: damageSource })
        }
      } else {
        dealDamage(state, target, n, controller, damageSource) // who dealt it matters to sites too (Panpipes of Pnom)
      }
      // dealing damage is interacting with the realm (codex Interact): the unit whose ability dealt it (or
      // the bearer of the artifact that did — Bull Whip) loses its Stealth
      if (actorUnit && damageSource.kind !== 'magic' && n > 0) strikerInteracted(state, actorUnit)
    },
    // Force the pending state-based death checks now, mid-effect. Damage during an effect is otherwise
    // simultaneous (deaths settle only when the whole effect ends), so a script that must OBSERVE a
    // kill it just dealt — before doing something conditional on it — calls this to collapse the wave
    // early. Only for genuine "did this die?" follow-ups (Fire Harpoons' pull-if-it-survived, a
    // kill-counter); ordinary area damage must NOT call it, or it forfeits the simultaneity.
    settleDeaths: () => checkStateBased(state),
    strike: (attacker, target, amount) => {
      // A strike is a real action — not just its damage (rulebook). So an effect
      // strike (Hotwheel's roll, Wraetannis Titan's genesis, …) fires the SAME
      // consequences a melee blow does: "whenever this strikes", the enemy-Avatar
      // trigger (Interrogator), "when struck", and kill triggers (Stygian Archers).
      // Codex: a disabled minion "cannot strike or deal damage", nor take an action another card
      // grants it — so no effect (Shatter Strike's ally, Smite…) makes it strike, not even for 0.
      if (isDisabled(state, attacker)) return
      const kw = effKeywords(state, attacker)
      const power = amount ?? effAttack(state, attacker) // a strike "for N damage" deals N, not its power
      if (!('unit' in target)) {
        // striking a site: no unit hooks, just the damage
        dealDamage(state, target, power, controller)
        strikerInteracted(state, attacker)
        return
      }
      const tu = state.units[target.unit]
      if (!tu) return
      // a Lance: the bearer's next strike against a unit deals +1, then the Lance breaks
      const lances = heldLances(state, attacker)
      // "whenever this unit strikes" — fires even at 0 power (a strike still happened)
      // the striker's OWN triggers run for its controller, whoever's effect made it strike (Backstab on an
      // enemy minion: "kill an enemy" is judged from that minion's side)
      const strikeHook = !attacker.silenced ? getScript(attacker.name)?.onStrike : undefined
      if (strikeHook) strikeHook(makeCtx(state, attacker.id, attacker.controller, []), tu)
      // carried artifacts watching their bearer's blows (The Rack) — an EFFECT strike (Grapple Shot
      // arrival, Hotwheel's roll…) is a real strike, so these fire here exactly as on a combat blow.
      for (const artId of attacker.carrying) {
        const bart = state.artifacts[artId]
        const bhook = bart ? getScript(bart.name)?.bearerOnStrike : undefined
        if (bart && bhook) bhook(makeCtx(state, bart.id, attacker.controller, []), bart.id, tu)
      }
      const snapshot = { ...tu } // pre-death snapshot for kill hooks (position intact)
      const wasAvatar = tu.isAvatar
      if (power + lances.length > 0 && state.units[tu.id]) {
        const lethalVs = !attacker.silenced ? getScript(attacker.name)?.lethalVs : undefined
        dealDamageToUnit(state, tu, power + lances.length, controller, {
          lethal: (kw.lethal || !!lethalVs?.(state, attacker, tu)) && !tu.isAvatar,
          source: { player: controller, kind: 'strike', attackerId: attacker.id, name: attacker.name },
        })
      }
      breakLances(state, attacker, lances)
      // "whenever an ally strikes an enemy Avatar" (Interrogator) — a strike, damage or not
      if (wasAvatar) emitEvent(state, 'onAllyStrikesAvatar', attacker, snapshot)
      checkStateBased(state)
      const survivor = state.units[snapshot.id]
      if (survivor) {
        const s = getScript(survivor.name)
        if (s?.onSelfStruck && !survivor.silenced && !isDisabled(state, survivor)) s.onSelfStruck(makeCtx(state, survivor.id, survivor.controller, []), attacker)
      } else if (!wasAvatar) {
        // the strike killed the target → kill triggers (Stygian Archers, Sir Pellinore).
        // everKilled bookkeeping only applies while the striker is still alive.
        if (state.units[attacker.id]) attacker.counters = { ...attacker.counters, everKilled: 1 }
        const killHook = !attacker.silenced ? getScript(attacker.name)?.onKill : undefined
        if (killHook) killHook(makeCtx(state, attacker.id, attacker.controller, [], undefined, undefined, undefined, attacker.name), snapshot as UnitState)
        emitEvent(state, 'onUnitKilled', snapshot, attacker)
      }
      strikerInteracted(state, attacker)
      checkStateBased(state)
    },
    kill: (unitId) => {
      if (shielded(unitId)) return
      const u = state.units[unitId]
      // destruction effects break wards instead (Detonate FAQ)
      if (u && checkWard(state, u, controller, u.controller, 'destroy')) {
        pushLog(state, controller, `${u.name}'s ward breaks.`)
        return
      }
      killUnit(state, unitId)
    },
    banish: (unitId) => { if (!shielded(unitId)) banishUnit(state, unitId) },
    bounce: (unitId) => { if (!shielded(unitId)) bounceUnit(state, unitId) },
    heal: (unitId, n) => healUnit(state, unitId, n),
    gainLife: (p, n) => gainLife(state, p, n),
    loseLife: (p, n) => loseLife(state, p, n),
    draw: (p, deck, n) => drawCards(state, p, deck, n ?? 1),
    // "draw a card"/"draw N cards": player chooses spellbook-or-atlas per card (see askDrawCard)
    drawCard: (p, n) => askDrawCard(state, p, n ?? 1),
    // Pay a mana COST from a script (ability/site effect). ALWAYS use this — never `p.mana -= n`
    // directly — so the mana is recorded as spent-this-turn (flow.manaSpent). Otherwise the client
    // mana widget's total (= remaining + spent) appears to shrink each use. (Not for draining an
    // opponent's mana — that's a genuine loss of their total, so it must NOT bump manaSpent.)
    spendMana: (p, n) => { state.players[p].mana -= n; bumpManaSpent(state, p, n) },
    addPower: (unitId, amount, duration) => {
      if (shielded(unitId)) return
      const u = state.units[unitId]
      if (u && ((getScript(u.name)?.unmodifiable && !u.silenced) || carriedUnmodifiable(state, u))) {
        pushLog(state, u.controller, `${u.name} cannot be modified.`)
        return
      }
      if (u) u.modifiers.push({ kind: 'power', amount, duration, turn: state.turn, sourcePlayer: controller })
      checkStateBased(state)
    },
    grantKeyword: (unitId, keyword, duration) => {
      if (shielded(unitId)) return
      const u = state.units[unitId]
      // Wards only get through Monks' "except by Wards" (Codex: otherwise no Ward mark)
      if (u && ((getScript(u.name)?.unmodifiable && !u.silenced && !(keyword === 'ward' && getScript(u.name)?.unmodifiableExceptWards)) || carriedUnmodifiable(state, u))) {
        pushLog(state, u.controller, `${u.name} cannot be modified.`)
        return
      }
      if (u) u.modifiers.push({ kind: 'keyword', keyword, duration, turn: state.turn, sourcePlayer: controller })
    },
    summonToken: (name, owner, x, y, region) => summonToken(state, name, owner, x, y, region),
    teleport: (unitId, x, y, region, opts) => {
      // `then` (TeleportOpts): the caller's own continuation, run once the move is over — at once, or by
      // the resumed drag if a step's trigger made it stop (pushWalk)
      const then: ThenRef | undefined = opts?.then
        ? { card: routeOverride ?? meta?.name ?? routeCardName, key: opts.then.key, ctx: opts.then.ctx ?? {}, sourceId, controller, targets, at, extra, meta, route: routeOverride }
        : undefined
      if (shielded(unitId)) { runThen(state, then); return false }
      const before = state.units[unitId]
      const from = before ? { x: before.x, y: before.y, region: before.region } : null
      const paused = teleportBody(unitId, x, y, region, opts) === 'paused'
      if (paused) parkThen(state, unitId, then)
      else runThen(state, then)
      // did it leave where it was? (refused, blocked at the first step, or killed on the way: no)
      const u = state.units[unitId]
      return paused || (!!u && !!from && (u.x !== from.x || u.y !== from.y || u.region !== from.region))
    },
    tap: (unitId) => {
      const u = state.units[unitId]
      if (u) tapUnit(state, u)
    },
    untap: (unitId) => {
      const u = state.units[unitId]
      if (u) untapUnit(state, u)
    },
    destroySite: (siteId, by, sacrifice) => destroySite(state, siteId, by ?? controller, sacrifice),
    disable: (unitId) => {
      if (shielded(unitId)) return
      const u = state.units[unitId]
      if (u && !u.isAvatar) {
        u.disabled = true
        notePermafrostHold(state, u)
      }
    },
    shields: shielded,
    floodSite: (siteId, duration) => {
      const site = state.sites[siteId]
      if (!site || site.isRubble) return
      if (!applyFlood(state, site, controller)) return
      if (duration === 'endOfTurn') {
        state.flow = state.flow ?? {}
        state.flow.unfloodAtEnd = [...(state.flow.unfloodAtEnd ?? []), siteId]
      }
      pushLog(state, controller, `${site.name} floods.`)
      notifySiteInterference(state, 'modify', site, controller)
      checkStateBased(state)
    },
    breakArtifact: (artifactId) => {
      const art = state.artifacts[artifactId]
      if (!art) return
      // artifact Deathrites fire when it breaks (e.g. Clay Golem)
      const script = getScript(art.name)
      const actor = artifactActor(state, art) // an uncontrolled artifact's deathrite benefits no one
      if (script?.deathrite && actor !== null) script.deathrite(makeCtx(state, art.id, actor, []))
      if (!state.artifacts[artifactId]) return
      if (art.carriedBy) {
        const carrier = state.units[art.carriedBy]
        if (carrier) carrier.carrying = carrier.carrying.filter((id) => id !== artifactId)
      }
      toCemetery(state, art.cardId)
      delete state.artifacts[artifactId]
      pushLog(state, controller, `${art.name} breaks.`)
    },
    discardRandom: (player, opts) => {
      const p = state.players[player]
      // filter the candidate pool BEFORE the lucky/random determination so the
      // Lucky Charm / Kythera chooser only ever sees eligible cards. Caster-locked
      // cards (Morgana/Omphalos) are never part of the discardable hand.
      const pool = discardableHandIds(state, player, !!opts?.spellsOnly)
      if (pool.length === 0) return
      const r = luckyCandidates(state, player, pool.map((id) => ({ label: state.cards[id].name, payload: id })))
      if (!r.choose) {
        if (typeof r.payload === 'string') discardCardId(state, player, r.payload)
        return
      }
      pushPrompt(state, {
        player: r.chooser,
        kind: 'chooseCards',
        title: r.chooser === player ? 'Lucky Charm: choose which card is discarded' : `Fate bends: determine the "random" card ${p.name} discards`,
        data: { cards: r.options.map((o) => o.label), pick: 1, upTo: false },
        cont: 'random:discardChosen',
        ctx: { player, __opts: r.options.map((o) => o.payload), __labels: r.options.map((o) => o.label) },
      })
    },
    discardChoose: (player, opts) => {
      // prompted discard (id-based). Candidate ids are captured at ask time and
      // resolved by id in `effect:discardChosen`, never by live hand index. Caster-locked
      // cards (Morgana/Omphalos) are excluded — they are not part of the discardable hand.
      let ids = discardableHandIds(state, player, !!opts?.spellsOnly)
      if (opts?.filter) ids = ids.filter((id) => opts.filter!(state.cards[id].name))
      const count = Math.min(opts?.pick ?? 1, ids.length)
      if (count === 0) return
      // a forced discard with no real choice (every candidate must go) resolves without a prompt
      if (!opts?.upTo && count === ids.length) {
        for (const id of ids) discardCardId(state, player, id)
        return
      }
      pushPrompt(state, {
        player,
        kind: 'chooseCards',
        title: opts?.title ?? (opts?.spellsOnly ? 'Discard which spell?' : 'Discard which card?'),
        data: { cards: ids.map((id) => state.cards[id].name), pick: count, upTo: opts?.upTo ?? false },
        cont: 'effect:discardChosen',
        ctx: { player, __ids: ids },
      })
    },
    mill: (player, deck, n) => {
      const p = state.players[player]
      for (let i = 0; i < n; i++) {
        const id = p[deck].shift()
        if (id === undefined) break
        toCemetery(state, id) // honor Mismanaged Mortuary / Kor Crematory
      }
      pushLog(state, player, `${p.name} mills ${n} from their ${deck}.`)
    },
    ask: (prompt, contKey, ctx) => {
      const source = state.units[sourceId] ?? state.artifacts[sourceId] ?? state.sites[sourceId] ?? state.auras[sourceId]
      // magic spells route their continuations to the MAGIC's script, not the
      // caster's (meta.name carries the spell name through cont chains). For a card
      // acting from a zone (hand/cemetery response spells — Valor, Dodge Roll), the
      // source isn't in play, so fall back to the card's own name by its id.
      const cardName = routeOverride ?? meta?.name ?? source?.name ?? routeCardName
      let data = prompt.data ?? {}
      // GENERALIZED direction-picker preview: ANY cardinal-direction chooseOption prompt (Snowball,
      // Lava Flow, Cone of Flame, Rampage, Rolling Boulder…) automatically gets each direction's
      // reachable lane (`dirs`) + origin (`from`) + source element (`element`) so the client can draw
      // the conveyor arrows — no per-card wiring. Origin prefers the effect's stated from/origin
      // (Day of Judgment, Bone Spear) and falls back to the acting source's square. A card that
      // pre-sets `dirs` keeps its own.
      if (prompt.kind === 'chooseOption' && !data.dirs && Array.isArray(data.options) && data.options.length > 0 && data.options.every((o: any) => o === 'n' || o === 's' || o === 'e' || o === 'w')) {
        const origin = (ctx?.from ?? ctx?.origin ?? (source ? { x: source.x, y: source.y } : null)) as { x: number; y: number } | null
        if (origin && typeof origin.x === 'number') {
          const element = meta?.elements ?? (cardName ? getCard(cardName)?.elements : undefined)
          data = { ...data, from: origin, dirs: directionReach(state, origin.x, origin.y), element }
        }
      }
      // Protected from this source (protectedFromSource): it can't be targeted — also through a pick list
      // the script builds itself. A unit chooseTargets prompt is targeting unless
      // flagged notTargeted (the same convention breakWardOnChosen uses), so a protected unit is left out;
      // emptied, the pick becomes skippable so the effect simply finds nothing.
      if (sourceKind !== 'unit' && prompt.kind === 'chooseTargets' && data.kind === 'unit' && !data.notTargeted && Array.isArray(data.candidates)) {
        const kept = data.candidates.filter((c: unknown) => {
          const u = typeof c === 'string' ? state.units[c] : undefined
          return !u || !protectedFromSource(state, u, sourceKind)
        })
        if (kept.length !== data.candidates.length) data = { ...data, candidates: kept, ...(kept.length ? {} : { upTo: true }) }
      }
      pushPrompt(state, {
        player: prompt.player ?? controller,
        kind: prompt.kind,
        title: prompt.title,
        data,
        cont: `script:${cardName}:${contKey}`,
        ctx: { sourceId, controller, targets, at, extra, __meta: meta, __fromRealm: askedFromRealm(state, sourceId, meta), ...(routeOverride ? { __route: routeOverride } : {}), ...ctx },
      })
    },
    lucky: (options, contKey, display = 'options', ctxExtra = {}) => {
      const r = luckyCandidates(state, controller, options)
      if (!r.choose) return r.payload
      const source = state.units[sourceId] ?? state.artifacts[sourceId] ?? state.sites[sourceId] ?? state.auras[sourceId]
      const cardName = routeOverride ?? meta?.name ?? source?.name ?? routeCardName
      pushPrompt(state, {
        player: r.chooser,
        kind: display === 'cards' ? 'chooseCards' : 'chooseOption',
        title: r.chooser === controller ? 'Lucky Charm: choose an outcome' : 'Determine the outcome',
        data: display === 'cards' ? { cards: r.options.map((o) => o.label), pick: 1, upTo: false } : { options: r.options.map((o) => o.label) },
        cont: `script:${cardName}:${contKey}`,
        ctx: { sourceId, controller, targets, at, extra, __meta: meta, __fromRealm: askedFromRealm(state, sourceId, meta), ...(routeOverride ? { __route: routeOverride } : {}), ...ctxExtra, __opts: r.options.map((o) => o.payload), __labels: r.options.map((o) => o.label) },
      })
      return undefined
    },
  }
}
