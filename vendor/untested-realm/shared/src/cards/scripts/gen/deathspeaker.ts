import { registerScript, getScript, type EffectAPI, type TargetRef } from '../registry'
import { getCard } from '../../db'
import { GRID_W, GRID_H, avatarOf } from '../../../engine/grid'
import { validateSummonAt, legalTargetsFor, targetRefId, meetsThreshold, ignoresThreshold, effectiveCost, payCastCost, consumeSpellDiscount } from '../../../engine/casting'
import type { GameState, PlayerId, Region, UnitState } from '../../../engine/types'
import { tokenArtFor } from '../../tokenArt'
import { pushLog, checkStateBased, banishUnit, effectSummonUnit, bumpManaSpent, emitEvent } from '../../../engine/effects'
import { zoneAccessToll, affinity, summonRegion } from '../../../engine/statics'

// The echoed copy fires its Genesis — and a Genesis that needs a target (Gargantula's
// "drag an adjacent minion") must let the controller pick one, exactly as a hand-cast
// would. We validate candidates from WHERE THE COPY LANDS (a pseudo-caster at `at`,
// mirroring castSpell's genesis-target anchor), prompt, then flicker with that target.
function deathspeakerFlickerWithGenesis(ctx: EffectAPI, name: string, from: PlayerId, at: { x: number; y: number }, region: Region): void {
  const specs = getScript(name)?.genesisTargets ?? []
  // current genesis-target minions all declare a single spec; a hypothetical multi-target
  // one falls back to firing with no chosen target rather than a half-collected list.
  const spec = specs.length === 1 ? specs[0] : null
  if (!spec) return deathspeakerFlicker(ctx, name, from, at, region, [])
  const anchorBase = ctx.state.units[ctx.sourceId] ?? avatarOf(ctx.state, ctx.controller)
  const anchor = { ...anchorBase, x: at.x, y: at.y, region } as UnitState
  // the spec's own kind — a unit, a site (Sinterfee), a location (Hailstriker) or an artifact — from the
  // same legal set a hand-cast offers (legalTargetsFor)
  const legal = legalTargetsFor(ctx.state, { script: getScript(name), specs, caster: anchor, player: ctx.controller, source: name }, [], { specIndex: 0, squareRegions: [region] })
  if (!legal.length) return deathspeakerFlicker(ctx, name, from, at, region, [])
  const title = `${name}'s echo — ${spec.label ?? (spec.what === 'square' ? 'target location' : 'choose a target')}`
  if (spec.what === 'square') {
    const squares = legal.flatMap((r) => ('square' in r ? [{ x: r.square.x, y: r.square.y }] : []))
    ctx.ask({ kind: 'chooseSquare', title, data: { squares, optional: !!spec.upTo } }, 'speakGenesis', { name, from, ax: at.x, ay: at.y, region, legal })
    return
  }
  ctx.ask(
    { kind: 'chooseTargets', title, data: { candidates: legal.map(targetRefId), count: 1, upTo: !!spec.upTo, kind: spec.what === 'site' ? 'site' : 'unit' } },
    'speakGenesis',
    { name, from, ax: at.x, ay: at.y, region, legal },
  )
}

/** the dead minion's card in the cemetery of player `from` */
function deadMinionCardId(state: GameState, name: string, from: PlayerId): string | null {
  return state.players[from].cemetery.find((c) => state.cards[c].name === name) ?? null
}

/** The echo is CAST, so its threshold must be met (FAQ: at Death's Door "only the casting cost is reduced to
 *  (0)"). The usual waivers still apply — a per-turn waiver, or a site waiving it for what is cast onto it
 *  (Tournament Grounds' Knights): with `at` unknown that is optimistic, as in canCast, and checked for real
 *  once the square is chosen. */
function echoThresholdOk(state: GameState, player: PlayerId, name: string, from: PlayerId, at?: { x: number; y: number }): boolean {
  if (meetsThreshold(affinity(state, player), getCard(name).thresholds)) return true
  const id = deadMinionCardId(state, name, from)
  return !!id && ignoresThreshold(state, player, id, at)
}

/** the cont ctx's chosen cemetery, else (an answer naming just the minion) the first cemetery holding it */
function chosenCemetery(state: GameState, name: string, from: unknown): PlayerId | null {
  if (from === 0 || from === 1) return from
  return ([0, 1] as PlayerId[]).find((pid) => deadMinionCardId(state, name, pid)) ?? null
}

/** "for (0) if YOU'RE on Death's Door" — the player, i.e. their avatar, even when a borrower (Vivien)
 *  is the one speaking */
function onDeathsDoor(ctx: EffectAPI): boolean {
  return !!avatarOf(ctx.state, ctx.controller)?.deathsDoor
}

/** The echo is CAST, so it costs what a hand cast of it would, after every cost modifier (Philosopher's
 *  Stone, Merlin's Tower, a Witch's curse… — the same effectiveCost castSpell charges, seen from the
 *  speaker at the landing square) — or (0) on Death's Door. `toll` is the Bureau of Occult Control's (2)
 *  for reaching into the cemetery, paid in mana on top. */
function echoCost(ctx: EffectAPI, name: string, at?: { x: number; y: number }): { spell: number; toll: number } {
  const speaker = ctx.state.units[ctx.sourceId] ?? avatarOf(ctx.state, ctx.controller)
  return { spell: onDeathsDoor(ctx) ? 0 : effectiveCost(ctx.state, ctx.controller, name, speaker, at), toll: zoneAccessToll(ctx.state) }
}

/** can the player pay the echo's cost (life under Blood Mana, as castSpell does) plus the toll in mana? */
function echoAffordable(ctx: EffectAPI, c: { spell: number; toll: number }): boolean {
  const p = ctx.state.players[ctx.controller]
  if (ctx.state.flow?.bloodMana?.[ctx.controller]) return p.mana >= c.toll && (avatarOf(ctx.state, ctx.controller)?.life ?? 0) >= c.spell
  return p.mana >= c.spell + c.toll
}

registerScript('Deathspeaker', {
  abilities: [{
    key: 'speak',
    label: 'Banish a dead minion → flicker a copy',
    cost: {},
    oncePerTurn: true,
    deferUse: true, // the turn's use is spent only when the echo SUMMONS — so you can back out of the
    // "which minion / where / genesis target" prompts freely until then (nothing is committed early)
    // Gate the ability on there being a dead minion in EITHER cemetery. canActivate + the GUI
    // re-evaluate available() live (every render), so the button greys when both cemeteries hold
    // no minion and re-lights the instant one dies into either — "checked at every cemetery update".
    available: (state) => state.players.some((pl) => pl.cemetery.some((id) => getCard(state.cards[id].name).type === 'Minion')),
    effect: (ctx) => {
      // "a dead minion" is unqualified — a minion in EITHER cemetery counts (like Corpse Catapult)
      const names = new Set<string>()
      for (const pl of ctx.state.players) {
        for (const id of pl.cemetery) {
          if (getCard(ctx.state.cards[id].name).type === 'Minion') names.add(ctx.state.cards[id].name)
        }
      }
      // a name lying in BOTH cemeteries is offered once per cemetery, so the player picks which copy is
      // banished; the option → { name, cemetery } map rides in the prompt's ctx (Vivien routes conts by it)
      const choices: Record<string, { name: string; from: PlayerId }> = {}
      for (const n of names) {
        const froms = ([0, 1] as PlayerId[]).filter((pid) => deadMinionCardId(ctx.state, n, pid) && echoThresholdOk(ctx.state, ctx.controller, n, pid))
        if (froms.length === 1) choices[n] = { name: n, from: froms[0] }
        else for (const pid of froms) choices[`${n} (${pid === ctx.controller ? 'your' : "opponent's"} cemetery)`] = { name: n, from: pid }
      }
      const options = Object.keys(choices)
      if (!options.length) return ctx.log(names.size ? 'No dead minion whose threshold you meet.' : 'No dead minion to speak for.')
      ctx.ask({ kind: 'chooseOption', title: 'Speak for which dead minion?', data: { options } }, 'speak', { choices })
    },
  }],
  conts: {
    speak: (ctx, c, choice) => {
      const self = ctx.state.units[ctx.sourceId]
      if (!self || !choice) return
      const picked = (c?.choices as Record<string, { name: string; from: PlayerId }> | undefined)?.[String(choice)]
      const name = picked?.name ?? String(choice)
      const from = chosenCemetery(ctx.state, name, picked?.from)
      if (from === null) return ctx.log(`${name} is no longer dead.`)
      if (!echoThresholdOk(ctx.state, ctx.controller, name, from)) return ctx.log('Elemental threshold not met.')
      // offer every square the copy could legally enter (validateSummonAt is the arbiter) and that the
      // player can afford there (a position discount counts), then let them pick where its echo appears
      // so its Genesis fires there.
      const region: Region = summonRegion({ region: getScript(name)?.mustSummonRegion })
      const squares: { x: number; y: number }[] = []
      let unaffordable = false
      for (let y = 0; y < GRID_H; y++) for (let x = 0; x < GRID_W; x++) {
        if (validateSummonAt(ctx.state, ctx.controller, name, { x, y, region }) !== null || !echoThresholdOk(ctx.state, ctx.controller, name, from, { x, y })) continue
        if (echoAffordable(ctx, echoCost(ctx, name, { x, y }))) squares.push({ x, y })
        else unaffordable = true
      }
      if (!squares.length) {
        if (unaffordable) { const c = echoCost(ctx, name); return ctx.log(`Not enough mana (${ctx.state.players[ctx.controller].mana}/${c.spell + c.toll}).`) }
        return ctx.log(`There is nowhere to summon ${name}.`)
      }
      if (squares.length === 1) return deathspeakerFlickerWithGenesis(ctx, name, from, squares[0], region)
      ctx.ask({ kind: 'chooseSquare', title: `Where does ${name}'s echo appear?`, data: { squares } }, 'speakAt', { name, from, region })
    },
    speakAt: (ctx, c, sq) => {
      if (!sq || typeof sq.x !== 'number') return
      const name = String(c.name)
      const from = chosenCemetery(ctx.state, name, c.from)
      if (from === null) return ctx.log(`${name} is no longer dead.`)
      deathspeakerFlickerWithGenesis(ctx, name, from, { x: sq.x, y: sq.y }, c.region as Region)
    },
    speakGenesis: (ctx, c, choice) => {
      // a square answer (a location Genesis) or a picked id, matched back to its offered ref
      const id = Array.isArray(choice) ? choice[0] : choice
      const legal = (c.legal as TargetRef[] | undefined) ?? []
      const ref = id && typeof id === 'object' && typeof id.x === 'number'
        ? legal.find((r) => 'square' in r && r.square.x === id.x && r.square.y === id.y)
        : legal.find((r) => targetRefId(r) === id)
      const targets: TargetRef[] = ref ? [ref] : []
      const name = String(c.name)
      const from = chosenCemetery(ctx.state, name, c.from)
      if (from === null) return ctx.log(`${name} is no longer dead.`)
      deathspeakerFlicker(ctx, name, from, { x: c.ax as number, y: c.ay as number }, c.region as Region, targets)
    },
  },
})

/** create a token-copy of any minion card (copy effects) and bring it into the
 *  realm through the shared effect-entry path so its Genesis fires (FAQ 745/752). */
function copyMinion(state: GameState, name: string, controller: PlayerId, x: number, y: number, region: Region, tapped = false, genesisTargets: TargetRef[] = []): UnitState | null {
  const cardId = `c${state.nextId++}`
  state.cards[cardId] = { id: cardId, name, owner: controller, isToken: true, art: tokenArtFor(state, controller, name) }
  const unitId = `u${state.nextId++}`
  const unit: UnitState = {
    id: unitId, cardId, name, owner: controller, controller, isAvatar: false, x, y, region,
    tapped, damage: 0, enteredTurn: state.turn, modifiers: [], carrying: [], carryingUnits: [], usedThisTurn: {},
  }
  return effectSummonUnit(state, unit, genesisTargets)
}

// Deathspeaker avatar: banish a dead minion each turn to cast a copy of it (0 at death's door). The
// copy enters at a player-chosen location so its Genesis fires there, then is banished.
function deathspeakerFlicker(ctx: EffectAPI, name: string, from: PlayerId, at: { x: number; y: number }, region: Region, genesisTargets: TargetRef[] = []): void {
  const self = ctx.state.units[ctx.sourceId]
  const p = ctx.state.players[ctx.controller]
  const cost = echoCost(ctx, name, at)
  if (!echoAffordable(ctx, cost)) return ctx.log(`Not enough mana (${p.mana}/${cost.spell + cost.toll}).`)
  if (!echoThresholdOk(ctx.state, ctx.controller, name, from, at)) return ctx.log('Elemental threshold not met.')
  // the dead minion lies in the cemetery the player chose ("a dead minion" — either cemetery); re-checked
  // here, at the commit, in case it left that cemetery while the prompts were open
  const idx = ctx.state.players[from].cemetery.findIndex((id) => ctx.state.cards[id].name === name)
  if (idx < 0) return ctx.log(`${name} is no longer in that cemetery.`)
  // COMMIT: now the echo actually happens, so spend the once-per-turn use (deferUse — see the ability).
  if (self) self.usedThisTurn.speak = 1
  // paid like any cast (castSpell's own payment + one-shot discount helpers), the toll in mana on top
  if (cost.toll) { p.mana -= cost.toll; bumpManaSpent(ctx.state, ctx.controller, cost.toll) }
  const payErr = payCastCost(ctx.state, ctx.controller, cost.spell)
  if (payErr) return ctx.log(payErr)
  consumeSpellDiscount(ctx.state, ctx.controller, name, at, self?.id)
  const [id] = ctx.state.players[from].cemetery.splice(idx, 1)
  ctx.state.players[ctx.state.cards[id].owner].banished.push(id) // banished to its owner's pile
  // it is a CAST: "when you cast a spell" triggers hear it (Philosopher's Stone's per-element count, The
  // Immortal Throne, the Enchantress…), before the copy resolves — as castSpell orders them
  pushLog(ctx.state, ctx.controller, `${ctx.state.players[ctx.controller].name} casts a copy of ${name}.`)
  emitEvent(ctx.state, 'onSpellCast', ctx.controller, name, self?.id ?? avatarOf(ctx.state, ctx.controller).id, genesisTargets)
  const copy = copyMinion(ctx.state, name, ctx.controller, at.x, at.y, region, false, genesisTargets)
  if (copy && ctx.state.units[copy.id]) {
    // If the copy's Genesis raised a prompt (Archangel Michael's "take a step"), it's still ENTERING —
    // banishing it now would cut the Genesis short. Defer the banish to settleEntering, which runs once
    // the whole Genesis prompt chain has drained. A no-prompt Genesis already settled, so banish inline.
    const stillEntering = ((ctx.state.flow?.entering as string[] | undefined) ?? []).includes(copy.id)
    if (stillEntering) {
      ctx.state.flow!.banishOnSettle = [...((ctx.state.flow!.banishOnSettle as string[] | undefined) ?? []), copy.id]
    } else {
      banishUnit(ctx.state, copy.id)
      pushLog(ctx.state, ctx.controller, `${name}'s echo fades back into death.`)
    }
  } else {
    pushLog(ctx.state, ctx.controller, `${name}'s echo fades back into death.`)
  }
  checkStateBased(ctx.state)
}
