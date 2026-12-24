// tests/catalog-sync/guide-real-pages.test.mjs - pages saved from the live Guide by the owner on
// 2026-12-24 (docs/guide_data). Hand-written fixtures hid the Guide's blank cells and nested tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { buildArenaCatalog } from '../../arena/catalog.mjs';
import { DETAIL_PARSERS } from '../../catalog/guideParsers.js';
import { mapGuideRecord, normalizeGuideRecord } from '../../catalog/guideNormalizers.js';

const read = (file, kind = 'item') => {
    const { document } = parseHTML(readFileSync(new URL(`../../docs/guide_data/${file}.html`, import.meta.url), 'utf8'));
    const record = DETAIL_PARSERS[kind](document, 1);
    assert.ok(normalizeGuideRecord(kind, record, 1), `${file} passes server validation`);
    return record;
};
const sections = record => Object.fromEntries(record.guideSections.map(s => [s.heading, s.text]));

test('equipment: both stat columns, rarity, crafting and set bonuses', () => {
    const boots = read('Boots');
    assert.equal(boots.rarity, 'Common');
    assert.deepEqual(boots.stats, { type: 'Boots', level: 6276, attack: 0, defense: 5021, armor: 7531, damage: 0, hp: 0, xpGain: 0, stamina: 0, staminaGain: 0, goldGain: 0 });
    const weapon = read('Weapon');
    assert.deepEqual([weapon.rarity, weapon.stats.attack, weapon.stats.damage], ['Legendary', 3855, 8995]);
    assert.deepEqual(weapon.crafting, { attack: { min: 12, max: 120 }, damage: { min: 20, max: 200 } });
    assert.deepEqual([weapon.setName, weapon.setBonuses.attack, weapon.setBonuses.damage, weapon.setBonuses.enhancements.length], ["Sludgey's Set", 3905, 9045, 12]);
    for (const file of ['Amulet', 'Armor', 'Gloves', 'Helmet', 'Ring', 'Rune', 'Shield']) {
        const item = read(file);
        assert.ok(item.rarity && item.stats.level > 0 && ['attack', 'defense', 'armor', 'damage', 'hp'].every(stat => Number.isInteger(item.stats[stat])), file);
    }
});

test('other item types: level and the sections without a field of their own', () => {
    const potion = read('Potion');
    assert.deepEqual([potion.rarity, potion.stats.level], ['Unique', 2300]);
    assert.match(sections(potion).Skills, /^Summon Shield Imp \(level 500, 120 mins\): Summon an Imp with 3 HP .*\nSide Step \(level 500/);
    assert.equal(sections(potion)['Quest Reward'], 'We need Ris A La Malta (Xmas)');
    assert.equal(sections(potion).Notes, 'This item is bound');
    const recipe = read('Recipe');
    assert.equal(sections(recipe).Recipe, 'Inventing Level: 5900\nSuccess Chance: 100 %\nCreates Item: Alden Yuletide Wreath');
    assert.equal(sections(recipe).Ingredients, 'Alden Cinnamon Sticks: 1\nAlden Cranberries: 1\nAlden Fir: 1\nAlden Oranges: 1');
    assert.match(sections(read('FragmentStash'))['Fragment Stash'], /^Common: 10 - 15\nRare: 5 - 10/);
    assert.equal(sections(read('Component'))['Extracted From'], 'Shimmering Feather Pile');
    assert.equal(sections(read('Resource'))['Extractable Components'], 'Abomination Flesh\nAbomination Sinew');
    assert.match(sections(read('QuestItem'))['Used In Recipes'], /Olivia's Amulet\nRecipe/);
    assert.equal(read('Container').stats.type, 'Container');
    assert.deepEqual(read('Boots').guideSections, [{ heading: 'Drop Locations', text: 'Geldorath Bog Octopus: Geldorath Marsh (Bog), Geldorath Marsh (Pools)' }], '"[none]" is not stored');
});

test('creatures: description and spawn rates', () => {
    const minion = read('Champion-Creature', 'creature');
    assert.match(minion.description, /^The Shadowlords Minion is a mortal/);
    assert.deepEqual(minion.guideSections, [{ heading: 'Spawning Information', text: 'Cathedral of Ways (Basement): 100%' }]);
    for (const file of ['Elite', 'Legendary', 'Normal', 'SeasonalLegendary', 'SeasonalTitan', 'SuperElite', 'Titan']) {
        const creature = read(`${file}-Creature`, 'creature');
        assert.ok(creature.description && creature.stats.defense && creature.stats.gold && (creature.realms.length || file === 'Normal'), file);
    }
});

test('realm stairways, master realm, relic and quest', () => {
    const { stairways, mapObjects } = read('Realm', 'realm');
    const at = name => { const place = mapObjects.find(p => p.name === name); return place && [place.x, place.y]; };
    assert.deepEqual([at('A Ratslayer.'), at('Shop: Timoths Wares'), at('Relic: Blue Chasm')], [[2, 8], [3, 10], [7, 9]], "the Guide's own coordinates");
    assert.ok(mapObjects.some(p => p.name.startsWith("Medicine Man's Hut: This place")), 'markup removed, apostrophe kept');
    assert.deepEqual([stairways.length, stairways[1].targetRealmName], [12, 'Springtime Forest (Shoppers Grove)']);
    assert.equal(read('MasterRealm', 'master_realm').realms.length, 3);
    assert.match(read('Relic', 'relic').sections[1].text, /Attack: 1; .*Gold Gain: 50/);
    assert.equal(read('Relic', 'relic').stats.goldGain, 50);
    const quest = read('Quest', 'quest');
    assert.deepEqual([quest.sections.length, quest.rewards, quest.prerequisites], [2, { xp: 50, gold: 25 }, null]);
});

test('shop: realm, coordinates, and every item with its price', () => {
    const shop = read('Shop', 'shop');
    assert.deepEqual([shop.name, shop.realmId, shop.realmName, shop.location, shop.items.length], ['Aarh Market', 399, 'Krysa (North)', '8,8', 5]);
    assert.deepEqual(shop.items[0], { itemId: 3012, itemName: 'Amulet of Reinsla', price: 132850, currency: 'Gold' });
});

test('a Guide read gives the arena base plus the best craft', () => {
    const { payload } = mapGuideRecord('item', read('Weapon')).observations[0];
    assert.ok(Array.isArray(payload.guideSections), 'marks the page as read by the fixed parser');
    const row = { ...payload, stats: JSON.stringify(payload.stats), crafting: JSON.stringify(payload.crafting), setBonuses: JSON.stringify(payload.setBonuses) };
    const { items: [item], unverified } = buildArenaCatalog([row]);
    assert.deepEqual([item.att, item.dam, item.def, unverified], [3855 + 120, 8995 + 200, 0, 0]);
});
