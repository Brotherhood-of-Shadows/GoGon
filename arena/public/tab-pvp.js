/** Beat a Player: PvP outside the arena, with buffs and enhancements (pvp.js). Also works out what an opponent wears from the stats on their profile. */
import {
  CANCELLED, MAX_FORGE, STATS, calculateEffectiveSetStats, clampNumber, dataset, escapeHtml, forgeItem, formatNumber, itemsById,
  loadBuilds, nameHtml, normalizeSetup, plusOneStats, rarityClass, settings, setupData, toResult,
} from './arena-core.js';
import { builtSetup, equipped, openInBuilder } from './tab-builder.js';

const PVP = window.PvpEngine;
const PVP_KEY = 'gogon_arena_pvp';
const FULL_NAMES = { att: 'Attack', def: 'Defense', arm: 'Armor', dam: 'Damage', hp: 'Health' };
const GAME_ORDER = ['Gloves', 'Helmet', 'Amulet', 'Weapon', 'Armor', 'Shield', 'Ring', 'Boots', 'Rune']; // as a profile shows them
const GOOD_MATCH = 0.05; // how far off the stats may be, as a share of their sum, before the found gear is not trusted
const form = document.getElementById('pvpForm');
const status = document.getElementById('pvpStatus');
const output = document.getElementById('pvpOutput');
const groupsOf = ['gear', 'fight', 'optional']; // an opponent's gear buffs only explain their red numbers: the stats you type already hold them
const groupBuffs = (side, group) => PVP.BUFFS[group].filter((name) => !(side === 'o' ? PVP.ATTACK_ONLY : PVP.DEFEND_ONLY).includes(name));
const buffsOf = (side) => groupsOf.flatMap((group) => groupBuffs(side, group));
const setPieces = new Set(dataset.sets.flatMap((s) => s.pieces));
const sum = (stats) => STATS.reduce((total, s) => total + stats[s], 0);
const byStat = (value) => Object.fromEntries(STATS.map((s) => [s, value(s)]));
let latestRun = 0;
let shownSetups = []; // what "Open in builder" opens

// --- The form ---
const numberOf = (name, max) => clampNumber(form.elements[name].value, 0, max, 0);
const statsOf = (prefix) => byStat((s) => numberOf(`${prefix}_${s}`, 1e7));
const levelsOf = (side) => Object.fromEntries(buffsOf(side).map((name) => [name, numberOf(`${side}:${name}`, 5000)]));
const presetOf = (side, name) => PVP.presetLevel(form.elements[`${side}_preset`].value, name, dataset.potions, form.elements[`${side}_distil`].checked);

function buildForm() {
  const input = (name, value = '') => `<input type="number" name="${escapeHtml(name)}" min="0" value="${value}" />`;
  const icon = (name) => `<img src="https://cdn2.fallensword.com/skills/${dataset.buffIds[name]}.png" alt="" width="25" height="25" loading="lazy" referrerpolicy="no-referrer" />`;
  const groups = { gear: 'Buffs that raise stats', fight: 'Buffs in the fight', optional: 'Buffs with a downside or a condition (off unless you use them)' };
  document.getElementById('pvpStats_o').innerHTML = STATS.map((s) => `
    <div class="profile-stat"><label for="o_${s}">${FULL_NAMES[s]}</label><input type="number" id="o_${s}" name="o_${s}" min="0" />
      <span class="red-stat">(+<input type="number" name="r_${s}" min="0" aria-label="${FULL_NAMES[s]}, red number" />)</span></div>`).join('');
  document.getElementById('pvpStats_m').innerHTML = STATS.map((s) => `<label class="field"><span>${FULL_NAMES[s]}</span>${input(`m_${s}`)}</label>`).join('');
  for (const side of ['o', 'm']) {
    document.getElementById(`pvpGuild_${side}`).innerHTML = STATS.map((s) => `<label class="field"><span>${FULL_NAMES[s]} %</span><input type="number" name="${side}_g_${s}" min="0" max="10" step="any" value="10" /></label>`).join('');
    document.getElementById(`pvpAchievements_${side}`).innerHTML = STATS.map((s) => `<label class="check-line"><input type="checkbox" name="${side}_a_${s}" /> ${escapeHtml(PVP.ACHIEVEMENTS[s])}: ${FULL_NAMES[s]} +2%</label>`).join('');
    document.getElementById(`pvpStructures_${side}`).innerHTML = PVP.STRUCTURES.map(([name, points, percent, stats]) => `<label class="field"><span>${name}<br /><small>${stats.map((s) => FULL_NAMES[s]).join(' and ')} +${points || `${percent}%`}</small></span>${input(`${side}_b_${name}`)}</label>`).join('');
    form.elements[`${side}_preset`].innerHTML = Object.entries({ ...PVP.PRESETS, custom: 'Custom: your own mix of buffs and levels' }).map(([key, label]) => `<option value="${key}">${label}</option>`).join('');
    form.elements[`${side}_forge`].innerHTML = Array.from({ length: MAX_FORGE + 1 }, (_, level) => `<option ${level === MAX_FORGE ? 'selected' : ''}>${level}</option>`).join('');
    document.getElementById(`pvpBuffs_${side}`).innerHTML = `<input type="search" data-buff-filter placeholder="Find a buff by name" aria-label="Find a buff by name" />
      <p class="muted" role="status"></p>${groupsOf.map((group) => `<section><h4>${groups[group]}</h4>
      <div class="buff-grid">${groupBuffs(side, group).map((name) => `<label class="buff" title="${escapeHtml(name)}">${icon(name)}<span>${escapeHtml(name)}${PVP.POTION_ONLY.includes(name) ? ' <small>potion only</small>' : ''}</span>${input(`${side}:${name}`)}</label>`).join('')}</div></section>`).join('')}`;
  }
  document.getElementById('pvpEnh').innerHTML = PVP.ENHANCEMENTS.map((name, i) => `<label class="field"><span>${name}<br /><small>${i === 6 ? '+10% attack and damage' : `works ${Math.round(PVP.RATES[i] * 100)}%`} at 100</small></span>${input(`e_${i}`, 100).replace(' />', ' max="150" />')}</label>`).join('');

  const stored = settings.load(PVP_KEY);
  for (const field of form.elements) if (field.type === 'checkbox' && Object.keys(stored).length > 0) field.checked = stored[field.name] === 'on';
  form.elements.o_preset.value = 'none';
  form.elements.m_preset.value = 'regular';
  for (const [name, value] of Object.entries(stored)) if (form.elements[name] && form.elements[name].type !== 'checkbox') form.elements[name].value = value;
  for (const side of ['o', 'm']) fillPreset(side); // last, so a saved preset follows changes to it
}

function fillPreset(side) {
  if (form.elements[`${side}_preset`].value === 'custom') return; // keeps what is typed
  for (const name of buffsOf(side)) form.elements[`${side}:${name}`].value = presetOf(side, name);
}

function filterBuffs(input) {
  const wanted = input.value.trim().toLowerCase();
  let shownBuffs = 0;
  for (const section of input.parentElement.querySelectorAll('section')) {
    const buffs = [...section.querySelectorAll('.buff')];
    for (const buff of buffs) buff.hidden = !buff.title.toLowerCase().includes(wanted);
    const left = buffs.filter((buff) => !buff.hidden).length;
    section.hidden = left === 0;
    shownBuffs += left;
  }
  input.nextElementSibling.textContent = shownBuffs > 0 ? '' : 'Not in the list. We leave out buffs that do not count in these fights.';
}

// --- Builds as fighters ---
/** Someone who wears gear: { levels: their buffs, naked: their stats without gear, guild: from guildBonus(), rules: { maxLevel, hellForgeLevel } }. */
function wearer(side, rules) {
  const mine = statsOf('m');
  const typed = sum(mine) > 0 ? mine : undefined;
  // Nobody can see where an opponent put their points: like yours, until their stats tell more
  return { levels: levelsOf(side), naked: side === 'm' && typed ? mine : PVP.ownStats(rules.maxLevel, typed, numberOf('m_level', 10000)), guild: PVP.guildBonus(byStat((s) => numberOf(`${side}_g_${s}`, 10)), Object.fromEntries(PVP.STRUCTURES.map(([name]) => [name, numberOf(`${side}_b_${name}`, 1000)])), byStat((s) => form.elements[`${side}_a_${s}`].checked)), rules, bare: new Map() };
}

/** Every worthwhile build of a wearer as a PvP fighter. */
async function candidatesOf(who, job) {
  job.progress('Combining sets into builds');
  // shortcut: builds are thinned out on the five stats alone, so one that is only good for its enhancements can be missed
  const builds = await loadBuilds(who.rules, null, job, who.levels);
  return builds.map((build) => fighterOf(build, who));
}

function fighterOf(build, { levels, naked, guild, rules, bare, forgeOf = () => rules.hellForgeLevel }) {
  const sets = build.refs.filter((ref) => ref.set).map((ref) => ref.set);
  const items = [...sets.flatMap((s) => s.pieces), ...build.refs.filter((ref) => ref.item).map(({ item }) => itemsById.get(item.id) ?? item)];
  const itemLevels = items.map((it) => it.level);
  // An item with Epic Forge and Epic Craft only, for Defensive Aura and Layered Armor
  const bareOf = (it) => {
    if (!bare.has(it)) bare.set(it, Number.isInteger(it.id) ? PVP.pieceStats(it, forgeItem(it, forgeOf(it.slot)), { 'Epic Forge': levels['Epic Forge'], 'Epic Craft': levels['Epic Craft'] }) : it);
    return bare.get(it);
  };
  const bonusOf = (list) => byStat((s) => list.reduce((total, set) => total + set.bonus[s], 0));
  const count = (rarity) => items.filter((it) => it.rarity === rarity).length;
  const profile = PVP.profileStats({ totals: build.totals, bare: byStat((s) => items.reduce((total, it) => total + bareOf(it)[s], 0)), bonus: bonusOf(sets), eliteBonus: bonusOf(sets.filter((s) => s.rarity === 'Super Elite')), sets: sets.length,
    allSet: items.every((it) => setPieces.has(it)), complete: build.refs.every((ref) => ref.set), epic: count('Epic'), common: count('Common'), close: Math.max(...itemLevels) - Math.min(...itemLevels) <= 25 }, naked, levels, guild);
  const enh = PVP.ENHANCEMENTS.map((_, i) => Math.min(PVP.MAX_ENHANCEMENT, [...items, ...sets].reduce((total, it) => total + (it.enh?.[i] ?? 0), 0)));
  return { build, profile, enh, fighter: PVP.createFighter(profile, enh, levels), total: sum(profile), rules };
}

/** The same sets and items with the wearer's buffs on every piece. forgeOf(slot): its Hell Forge level. */
function withBuffs(refs, levels, forgeOf) {
  const worn = refs.flatMap((ref) => (ref.set ? ref.set.pieces : [itemsById.get(ref.item.id) ?? ref.item]));
  const pieces = worn.map((it) => (Number.isInteger(it.id) ? PVP.pieceStats(it, forgeItem(it, forgeOf(it.slot)), levels) : it)); // a typed item is used as it is
  return { refs, totals: byStat((s) => [...refs.map((ref) => ref.set?.bonus ?? { [s]: 0 }), ...pieces].reduce((total, stats) => total + stats[s], 0)) };
}

/** What is worn in Build My Own as a PvP fighter, or null. */
function builderFighter(me) {
  const setup = builtSetup(me.rules);
  if (!setup) return null;
  const forgeOf = (slot) => equipped.get(slot).forge;
  const refs = [...setup.sets.map((set) => ({ set })), ...Object.values(setup.customItemsBySlot).map((item) => ({ item }))];
  return { ...fighterOf(withBuffs(refs, me.levels, forgeOf), { ...me, forgeOf, bare: new Map() }), setup };
}

/** A candidate's setup, ready to show, what its stats are without the red numbers, and those: { ...candidate, setup, plain, red }. */
function shown(candidate, { naked }) {
  const setup = candidate.setup ?? normalizeSetup({ ...setupData(toResult(candidate.build, candidate.rules)), name: 'PvP' });
  // With Epic Craft on, a profile shows the whole craft in red, not only what the buff adds
  const items = candidate.fighter.of('Epic Craft') > 0 ? candidate.build.refs.flatMap((ref) => (ref.set ? ref.set.pieces : [itemsById.get(ref.item.id) ?? ref.item])) : [];
  const craft = byStat((s) => items.reduce((total, it) => total + (it.craft?.[s] ?? 0), 0));
  const plain = byStat((s) => setup.totals[s] - craft[s] + naked[s]);
  return { ...candidate, setup, naked, craft, plain, red: byStat((s) => candidate.profile[s] - plain[s]) };
}

// --- What the opponent wears ---
const distance = (a, b) => STATS.reduce((total, s) => total + Math.abs(a[s] - b[s]), 0);

const gearKey = (build) => build.refs.map((ref) => ref.set?.name ?? ref.item.id).sort().join();
const SEARCH_MS = 6000;
const noSets = (gear) => gear.build.refs.every((ref) => !ref.set);
const manySingles = (gear) => gear.build.refs.filter((ref) => ref.item).length > 2;
/** The best few, with gear of the other kind (only single items, or with sets) as the last when it fits well too. */
function bestFew(list, count = 3) {
  const few = list.slice(0, count);
  const other = list.find((gear) => gear.off <= GOOD_MATCH && noSets(gear) !== noSets(list[0]));
  return !other || few.includes(other) ? few : [...few.slice(0, -1), other];
}

/** The gear with the opponent's level points where they explain the red numbers best, or `plain` when their stats without those are known. */
function withPoints(gear, red, them, plain = null) {
  const level = them.rules.maxLevel;
  const redOf = (naked) => shown(fighterOf(gear.build, { ...them, naked }), { naked }).red;
  const [low, high] = [PVP.ownStats(1), byStat((s) => PVP.ownStats(1)[s] + 1000)];
  const [none, some] = [redOf(low), redOf(high)];
  const worth = byStat((s) => (some[s] - none[s]) / 1000); // what one point adds to the red number
  const wanted = byStat((s) => (plain ? plain[s] - gear.plain[s] + gear.naked[s] - low[s] : worth[s] > 0 ? (red[s] - none[s]) / worth[s] : 0));
  const naked = PVP.spendPoints(level, wanted, worth);
  return shown(fighterOf(gear.build, { ...them, naked }), { naked });
}

/** The gear that comes closest to a profile: up to three of { ...shown(), off }, where off is the share of the stats that does not fit. */
async function findGear(profile, red, them, job) {
  job.progress('Working out what they wear');
  // Without the red numbers, only gear and the points a player has of their own are left
  const plain = byStat((s) => profile[s] - red[s]);
  const all = Math.max(1, sum(plain));
  const found = new Map(); // gear -> { ...shown(), off }
  // The red numbers depend on buffs we can only guess, so they just decide between gear that fits about as well
  const score = (gear) => gear.off + distance(gear.red, red) / all / 10;
  const byFit = () => [...found.values()].sort((a, b) => score(a) - score(b));
  const tried = new Set();
  const search = async (naked, options) => {
    const key = STATS.map((s) => naked[s]).join();
    if (tried.has(key)) return;
    tried.add(key);
    for (const near of await gearNear(byStat((s) => plain[s] - naked[s] + (byFit()[0]?.craft[s] ?? 0)), them, job, options)) {
      if (found.has(gearKey(near.build))) continue;
      const gear = withPoints(near, red, them, plain);
      found.set(gearKey(gear.build), { ...gear, off: distance(gear.plain, plain) / all });
    }
  };
  // Where the points went is unknown: try them split like yours, evenly, all in one stat, and unspent, then as the best gear so far suggests
  const level = them.rules.maxLevel;
  const guesses = [them.naked, PVP.ownStats(level), PVP.ownStats(1), ...STATS.map((stat) => PVP.spendPoints(level, byStat((s) => (s === stat ? Infinity : 0)), byStat(() => 0)))];
  for (const naked of guesses) await search(naked, { ms: SEARCH_MS / 12, near: true });
  const used = new Set();
  for (const end = Date.now() + SEARCH_MS / 2; Date.now() < end;) {
    const guess = byFit().find((gear) => !used.has(gear));
    if (!guess || score(byFit()[0]) < 0.001) break;
    used.add(guess);
    await search(guess.naked, { count: 25, ms: SEARCH_MS / 12, near: true });
    await job.breathe();
  }
  if (!(byFit()[0]?.off <= GOOD_MATCH)) { tried.clear(); await search(byFit()[0]?.naked ?? them.naked, { ms: SEARCH_MS }); }
  return bestFew(byFit());
}

/** Sets and items from a level on, as matchRed() wants them. */
function redPieces(minLevel, { levels, rules }) {
  const only = { 'Epic Forge': levels['Epic Forge'], 'Epic Craft': levels['Epic Craft'] };
  const none = byStat(() => 0);
  const piece = (items, ref, mask) => {
    const forged = items.map((it) => forgeItem(it, rules.hellForgeLevel));
    const added = (list) => byStat((s) => list.reduce((total, stats) => total + stats[s], 0));
    const bonus = ref.set?.bonus ?? none;
    const craft = levels['Epic Craft'] > 0 ? added(items.map((it) => ({ ...none, ...it.craft }))) : none;
    const bare = added([...forged, bonus]);
    return { mask, ref, single: !ref.set, inSet: setPieces.has(items[0]), epic: !ref.set && items[0].rarity === 'Epic', low: Math.min(...items.map((it) => it.level)), high: Math.max(...items.map((it) => it.level)),
      gear: { totals: added([...items.map((it, i) => PVP.pieceStats(it, forged[i], levels)), bonus]), bare: added(items.map((it, i) => PVP.pieceStats(it, forged[i], only))), bonus, eliteBonus: ref.set?.rarity === 'Super Elite' ? bonus : none },
      plain: byStat((s) => bare[s] - craft[s]) };
  };
  const wearable = ({ level }) => level <= rules.maxLevel && level >= minLevel;
  return [...dataset.sets.filter(wearable).map((set) => piece(set.pieces, { set }, set.mask)),
    ...dataset.items.filter(wearable).map((it) => piece([it], { item: plusOneStats({ id: `catalog_${it.id}` }, rules.hellForgeLevel) }, 1 << dataset.slots.indexOf(it.slot)))];
}

/**
 * The same for a cloaked player, who shows only the red numbers: gear on which the chosen buffs would add just those.
 * First it tries every combination of sets with at most two single items. Then, for epics and more single items, it takes the most promising gear so far, works out which stats would give the red
 * numbers with the same buffs, looks for gear with those stats, and goes on from the best of all it has seen.
 * shortcut: this second part stops after `ms`, and both try only gear near the player's level, so epics that fit best can be missed.
 */
async function findGearFromRed(red, them, job, ms = SEARCH_MS) {
  const found = new Map(); // gear -> { ...shown(), off }
  const add = (plain) => {
    if (found.has(gearKey(plain.build))) return;
    const gear = withPoints(plain, red, them);
    found.set(gearKey(gear.build), { ...gear, off: distance(gear.red, red) / sum(red) });
  };
  const tried = new Set();
  const byFit = () => [...found.values()].sort((a, b) => a.off - b.off);
  for (const share of [0.8, 0.6]) {
    job.progress('Trying every combination of sets. This can take a minute');
    const level = them.rules.maxLevel;
    const matches = await PVP.matchRed(redPieces(Math.min(level * share, level - 100), them), red, { levels: them.levels, guild: them.guild, budget: PVP.levelPoints(level) }, job);
    matches.forEach(({ refs }) => add(shown(fighterOf(withBuffs(refs, them.levels, () => them.rules.hellForgeLevel), them), them)));
    if (byFit()[0]?.off < 0.01) break;
  }
  if (found.size === 0) {
    const builds = await candidatesOf(them, job);
    builds.filter((_, i) => i % Math.ceil(builds.length / 200) === 0).forEach((candidate) => add(shown(candidate, them)));
  }
  job.progress('Trying epics and single items');
  const end = Date.now() + ms;
  for (let turn = 0; Date.now() < end; turn++) {
    // Sets gain more from buffs than epics do, so the two kinds of gear lead to different stats: the first turns also go to gear without sets, and to sets with many single items
    const next = byFit().filter((gear) => !tried.has(gear));
    const kind = turn < 12 ? [null, noSets, (gear) => manySingles(gear) && !noSets(gear)][turn % 3] : null;
    const guess = (kind && next.find(kind)) ?? next[0];
    if (!guess || (turn > 5 && byFit()[0].off < 0.001)) break;
    tried.add(guess);
    const { flat, relics, structures, achievements } = them.guild;
    const target = byStat((s) => {
      const same = flat[s] * (1 + relics[s] / 100) * (1 + structures[s] / 100) * (1 + achievements[s] / 100); // what the points from guild structures add on any gear
      const added = guess.red[s] - same;
      return (added > 0 ? (Math.max(0, red[s] - same) * (guess.setup.totals[s] + guess.naked[s])) / added : 0) - guess.naked[s];
    });
    (await gearNear(target, them, job, { count: 25, ms: 500, near: true, epics: turn === 0 || manySingles(guess), sets: !manySingles(guess) })).forEach(add);
    await job.breathe();
  }
  return bestFew(byFit(), 6);
}

/** Gear with stats near `target`, as shown() with `off`. */
async function gearNear(target, them, job, { count, ms, near = false, epics = true, sets = true } = {}) {
  const { maxLevel, hellForgeLevel } = them.rules;
  const piecesFrom = (minLevel) => [
    ...dataset.sets.filter((s) => s.level <= maxLevel && s.level >= minLevel).map((set) => ({ mask: set.mask, totals: calculateEffectiveSetStats(set, hellForgeLevel), ref: { set } })),
    ...dataset.items.filter((it) => it.level <= maxLevel && it.level >= minLevel).map((it) => { const item = plusOneStats({ id: `catalog_${it.id}` }, hellForgeLevel); return { mask: 1 << dataset.slots.indexOf(it.slot), totals: item, ref: { item } }; }),
  ];
  const all = Math.max(1, sum(target));
  // Players wear gear near their level. Among all levels many combinations have nearly the same stats, so those come second
  let found = !sets ? [] : await PVP.matchGear(piecesFrom(Math.min(maxLevel * 0.8, maxLevel - 100)), target, job, count, ms);
  if (!near && !(found[0]?.off / all <= GOOD_MATCH)) {
    const wider = await PVP.matchGear(piecesFrom(0), target, job, count, ms);
    if (wider[0] && !(found[0]?.off <= wider[0].off)) found = wider;
  }
  const wearable = !epics ? [] : piecesFrom(0).filter(({ ref }) => (ref.set ? ref.set.level >= maxLevel * 0.8 : ref.item.rarity === 'Epic')); // epics are worn long after their level
  if (epics) found = [...found, ...await PVP.matchSingles(wearable, target, job, count)];
  return found.map(({ refs, off }) => ({ ...shown(fighterOf(withBuffs(refs, them.levels, () => hellForgeLevel), them), them), off: off / all }));
}

// --- Running ---
async function run(hardest) {
  const thisRun = ++latestRun;
  let paused = Date.now();
  const job = {
    check() { if (thisRun !== latestRun) throw CANCELLED; },
    progress(message) { status.textContent = `${message}…`; },
    async breathe() {
      if (Date.now() - paused < 40) return;
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      job.check();
      paused = Date.now();
    },
  };
  output.replaceChildren();
  try {
    const myLevel = clampNumber(form.elements.m_level.value, 1, 10000, null);
    if (myLevel === null) { status.textContent = 'Enter your level first.'; return; }
    const me = wearer('m', { maxLevel: myLevel, hellForgeLevel: Number(form.elements.m_forge.value) });
    const them = wearer('o', { maxLevel: clampNumber(form.elements.o_level.value, 1, 10000, myLevel), hellForgeLevel: Number(form.elements.o_forge.value) });
    const [profile, red] = [statsOf('o'), statsOf('r')];
    const cloaked = !hardest && sum(profile) === 0 && sum(red) > 0;
    if (!hardest && !cloaked && sum(profile) === 0) { status.textContent = 'Type the opponent\'s stats first, or only the red numbers if the rest is hidden. If you see neither, use "Find the hardest set to beat" for the worst case.'; return; }
    if (!hardest && !cloaked && STATS.some((s) => red[s] > profile[s])) { status.textContent = 'A red number is larger than its stat. Check the opponent\'s stats.'; return; }

    const attackers = await candidatesOf(me, job);
    if (attackers.length === 0) throw new Error('no sets exist at this level');
    let gear = [];
    let target;
    if (hardest) {
      const { defender } = await PVP.hardestToBeat(attackers, await candidatesOf(them, job), job);
      gear = [shown(defender, them)];
      target = defender.fighter;
    } else {
      gear = await (cloaked ? findGearFromRed(red, them, job) : findGear(profile, red, them, job));
      if (cloaked && gear.length === 0) throw new Error('nothing they could wear explains these red numbers');
      const stats = cloaked ? byStat((s) => gear[0].plain[s] + red[s]) : profile;
      const trusted = form.elements.o_found.checked && gear[0]?.off <= GOOD_MATCH;
      target = PVP.createFighter(stats, trusted ? gear[0].enh : PVP.ENHANCEMENTS.map((_, i) => numberOf(`e_${i}`, PVP.MAX_ENHANCEMENT)), levelsOf('o'));
    }
    job.progress('Finding the best sets against it');
    const best = await PVP.best(attackers, ({ fighter }, trials) => { const { win, none } = PVP.odds(fighter, target, trials); return win + none / 1000; }, job);
    const result = (candidate) => ({ ...shown(candidate, me), ...PVP.odds(candidate.fighter, target, 4000) });
    const own = builderFighter(me);
    render({ hardest, cloaked, gear, red, results: best.map(result).sort((a, b) => b.win - a.win), own: own && result(own), deflected: PVP.deflected(best[0].fighter, target) });
    status.textContent = '';
  } catch (error) {
    if (error === CANCELLED) return;
    console.error(error);
    status.textContent = `Calculation failed: ${error.message}`;
  }
}

// --- Results ---
const pct = (value) => `${(value * 100).toFixed(0)}%`;

/** The nine slots as a profile shows them, with the Hell Forge of each item. */
function gearHtml(setup) {
  const worn = new Map([...setup.sets.flatMap((s) => s.pieces), ...Object.values(setup.customItemsBySlot)].map((it) => [it.slot, it]));
  return `<div class="gear">${GAME_ORDER.map((slot) => {
    const item = worn.get(slot);
    if (!item) return `<div class="gear-slot"><span class="muted">${slot}</span></div>`;
    const known = Number.isInteger(item.id) ? item : itemsById.get(item.id);
    const forge = setup.forgeBySlot[slot] ?? setup.rulesSnapshot.hellForgeLevel;
    const name = `${item.name} (level ${item.level} ${slot})`;
    return `<div class="gear-slot ${escapeHtml(rarityClass((known ?? item).rarity))}" title="${escapeHtml(name)}">
      ${known ? `<img src="https://cdn2.fallensword.com/items/${known.id}.gif" alt="${escapeHtml(name)}" referrerpolicy="no-referrer" />
      <span class="gear-forge" aria-label="Hell Forge ${forge}">${'◆'.repeat(forge)}</span>` : `<span>${escapeHtml(item.name)}</span>`}</div>`;
  }).join('')}</div>`;
}

function cardHtml({ setup, profile, red, naked, enh, win, none }, title, note = '') {
  const names = [...setup.sets, ...Object.values(setup.customItemsBySlot)].map((it) => `<li>${nameHtml(itemsById.get(it.id) ?? it)} <span class="muted">${it.level}</span></li>`).join('');
  const works = PVP.ENHANCEMENTS.map((name, i) => (enh[i] > 0 ? `${name} ${enh[i]}` : '')).filter(Boolean).join(', ');
  return `<article class="setup-card pvp-card">
    <h4>${title}</h4>${win === undefined ? '' : `<p><strong class="pvp-win">${pct(win)}</strong> wins <span class="muted">${pct(none)} unresolved</span></p>`}${note}
    <div class="pvp-worn">${gearHtml(setup)}<ul>${names}</ul></div>
    <dl class="profile">${STATS.map((s) => `<div><dt>${FULL_NAMES[s]}</dt><dd>${formatNumber(profile[s])} <span class="red-stat">(+${formatNumber(red[s])})</span></dd></div>`).join('')}</dl>
    ${win === undefined ? `<p class="muted">Their own points, with no gear: ${STATS.map((s) => `${FULL_NAMES[s]} ${formatNumber(naked[s])}`).join(', ')}</p>` : ''}
    ${works ? `<p class="muted">Enhancements: ${works}</p>` : ''}
    <button type="button" class="btn btn-secondary btn-sm" data-pvp-open="${shownSetups.push(setup) - 1}">Open in builder</button></article>`;
}

function opponentHtml({ hardest, cloaked, gear, red }) {
  if (gear.length === 0) return '<p>No sets or items at their level come near these stats. Check their level.</p>';
  if (hardest) return `<div class="pvp-cards">${cardHtml(gear[0], 'The hardest set found')}</div>`;
  const [first] = gear;
  const cards = `<div class="pvp-cards">${gear.map((g, i) => cardHtml(g, i === 0 ? 'Closest' : `Also possible #${i + 1}`, `<p>Fits <strong>${(Math.max(0, 1 - g.off) * 100).toFixed(1)}%</strong></p>`)).join('')}</div>`;
  const fits = first.off <= GOOD_MATCH;
  if (cloaked) return `<h3>What they could be wearing (a guess)</h3>
    <p class="muted">Their stats are hidden, so this is gear on which their buffs would add the red numbers you typed. Other gear can fit just as well.${fits ? '' : ` <strong>These buffs would add ${sum(first.red) > sum(red) ? 'more' : 'less'} than you typed, so do not trust this result yet. Check that every buff on their profile is typed with its level, and that their guild's relics and structures are right.</strong>`}</p>${cards}`;
  return `<h3>${fits ? 'What they probably wear' : 'What they wear is not clear'}</h3>
    <p class="muted">${fits ? 'The gear whose stats, without the red numbers, come closest to their profile. Other gear can fit just as well, because nobody can see where they put their level points.' : 'No gear fits these stats well. Their level, Hell Forge or red numbers may differ, or their items are not fully crafted. These come closest.'}
      The red numbers here are what the buffs you typed would give; compare them with their profile.</p>
    ${cards}`;
}

function render({ hardest, cloaked, gear, red, results, own, deflected }) {
  shownSetups = [];
  const [best] = results;
  const verdict = hardest ? `Even the best answer to it wins only ${pct(best.win)} of attacks`
    : cloaked ? `If this guess is right, the best set wins ${pct(best.win)} of attacks`
    : best.win >= 0.55 ? `You can beat this player: the best set wins ${pct(best.win)} of attacks` : best.win > 0 ? `This is a hard fight: the best set wins ${pct(best.win)} of attacks` : 'No set at your level beats this player with these buffs';
  output.innerHTML = `${opponentHtml({ hardest, cloaked, gear, red })}
    <h3>${verdict}</h3>
    <div class="pvp-cards">${results.map((r, i) => cardHtml(r, `#${i + 1}`)).join('')}${own ? cardHtml(own, 'Build My Own') : ''}</div>
    <p class="muted">Stats are as your profile would show them with these buffs. "Unresolved" means nobody won after 50 rounds, or their Deflect stopped the attack. Both count as a failed attack.${deflected > 0 ? ` Their Deflect alone stops ${pct(deflected)} of attacks, whatever you wear.` : ''}</p>`;
}

// --- Events ---
buildForm();
form.addEventListener('submit', (e) => { e.preventDefault(); run(false); });
document.getElementById('pvpHardest').addEventListener('click', () => run(true));
form.addEventListener('change', (e) => {
  if (/^[om]_(preset|distil)$/.test(e.target.name)) fillPreset(e.target.name[0]);
  if (/^[om]:/.test(e.target.name)) form.elements[`${e.target.name[0]}_preset`].value = 'custom';
  settings.save(PVP_KEY, Object.fromEntries(new FormData(form)));
});
form.addEventListener('input', (e) => { if ('buffFilter' in e.target.dataset) filterBuffs(e.target); });
form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && 'buffFilter' in e.target.dataset) e.preventDefault(); }); // Enter would start the search for sets
output.addEventListener('click', (e) => { if (e.target.dataset.pvpOpen) openInBuilder(shownSetups[Number(e.target.dataset.pvpOpen)]); });
