// catalog/guideParsers.js - CAT-TASK-001 / AC-CAT-011, AC-CAT-013 (catalog-sync-v1 1.2.x)
// Guide page parsers, ported from the supplied userscripts in reconciliation/scrappers
// (fallen_sword_item_scraper.js parseItemPage, fallen_sword_creature_scraper.js parseCreatureFromDoc,
// fallen_sword_realm_scraper.js parseRealmPage / parseMasterRealmPage). They run in the owner's
// browser inside the relay userscript (inlined by scripts/catalog/build-relay-userscript.mjs) and in
// Node tests on linkedom, so they use only querySelectorAll/getAttribute/textContent and have no
// imports. Output is plain data in the relay wire shape; the server validates it again
// (catalog/guideNormalizers.js) and never trusts it. A page without a name is not a record.

const PARSER_BASE = 'https://guide.fallensword.com/';
const PARSER_LIMITS = { name: 191, text: 8192, list: 500 };

function cleanText(value, max = PARSER_LIMITS.name) {
    const t = String(value ?? '').replace(/ |&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, max) : null;
}

function toInt(value) {
    const n = parseInt(String(value ?? '').replace(/,/g, ''), 10);
    return Number.isSafeInteger(n) ? n : null;
}

function idFromHref(href, param) {
    const m = String(href ?? '').match(new RegExp(`[?&]${param}=(\\d{1,9})(?:&|$|#)`));
    const n = m ? Number(m[1]) : null;
    return n && n > 0 ? n : null;
}

/** An https image URL on a fallensword.com host, or null. */
function imageUrl(src) {
    if (!src) return null;
    try {
        const u = new URL(String(src), PARSER_BASE);
        u.protocol = 'https:';
        if (!/(^|\.)fallensword\.com$/i.test(u.hostname) || u.username || u.password) return null;
        const s = u.toString();
        return s.length <= 512 ? s : null;
    } catch { return null; }
}

/** A page from the guide itself: it carries the guide's own index.php?cmd= navigation. */
export function isGuidePage(doc) {
    return Boolean(doc?.querySelector?.('a[href*="index.php?cmd="]'));
}

/**
 * Index page: IDs in document order (first occurrence), each with its link text as a name hint.
 * @returns {{ entries: Array<{ id: number, name: string|null }> }}
 */
export function parseIndexPage(doc, idParam) {
    const seen = new Map();
    for (const a of doc.querySelectorAll(`a[href*="${idParam}="]`)) {
        const id = idFromHref(a.getAttribute('href'), idParam);
        if (!id) continue;
        const name = cleanText(a.textContent);
        if (!seen.has(id)) seen.set(id, name);
        else if (!seen.get(id) && name) seen.set(id, name);
        if (seen.size >= PARSER_LIMITS.list) break;
    }
    return { entries: [...seen].map(([id, name]) => ({ id, name })) };
}

function headerNameAndLevel(doc) {
    const header = cleanText(doc.querySelector('.tHeader b')?.textContent, 300);
    if (!header) return { name: null, minLevel: null };
    const m = header.match(/^(.+?)\s*\(Min\s*Level:\s*(\d+)\)$/i);
    return m ? { name: cleanText(m[1]), minLevel: Number(m[2]) } : { name: cleanText(header), minLevel: null };
}

// --- item ------------------------------------------------------------------------------------------

const RARITIES = ['common', 'uncommon', 'rare', 'unique', 'legendary', 'epic', 'super elite', 'crystalline'];
const STAT_LABELS = {
    Type: 'type', Level: 'level', Attack: 'attack', Defense: 'defense', Armor: 'armor', Damage: 'damage', HP: 'hp',
    'XP Gain': 'xpGain', Stamina: 'stamina', 'Stamina Gain': 'staminaGain', 'Gold Gain': 'goldGain',
};

/** Resolves a Guide/game item stat label without restricting the item's type.
 * @param {string} label Visible label.
 * @returns {string|null} Shared catalog stat field.
 */
export function itemStatField(label) {
    const normalized = String(label ?? '').trim().replace(/:$/, '').trim().toLowerCase();
    if (normalized === 'min level') return 'level';
    if (normalized === 'armour') return 'armor';
    return Object.entries(STAT_LABELS).find(([name]) => name.toLowerCase() === normalized)?.[1] ?? null;
}

/** Reads any item type, with an optional rarity suffix; Quest/Resource need no rarity.
 * @param {string} value Visible type or type/rarity header.
 * @returns {{type: string|null, rarity: string|null}} Optional catalog fields.
 */
export function parseItemType(value) {
    const text = cleanText(value, 300);
    const match = text?.match(/^(.+?)\s+-\s+(.+)$/);
    return { type: match ? match[1] : text, rarity: match ? match[2] : null };
}

function readStats(row, into) {
    // Guide rows hold two label/value pairs with a blank cell between them.
    const cells = row.filter(cell => cleanText(cell.textContent));
    for (let i = 0; i + 1 < cells.length; i += 2) {
        const label = cleanText(cells[i].textContent)?.replace(/:$/, '');
        const key = itemStatField(label);
        if (!key) continue;
        const raw = cleanText(cells[i + 1].textContent, 64);
        into[key] = key === 'type' ? parseItemType(raw).type : toInt(raw);
    }
}

// "Attack: | 12 | - | 120": what a crafted copy of the item can add to that stat.
const CRAFTED_STATS = ['attack', 'defense', 'armor', 'damage', 'hp'];
function readCrafting(cells, into) {
    const key = itemStatField(cleanText(cells[0].textContent));
    const range = cells.slice(1).map(cell => cell.textContent).join(' ').replace(/,/g, '').match(/(\d+)\s*-\s*(\d+)/);
    if (CRAFTED_STATS.includes(key) && range) into[key] = { min: Number(range[1]), max: Number(range[2]) };
}

function readEnhancements(row, into) {
    const cells = row.filter(cell => cleanText(cell.textContent));
    for (let i = 0; i + 1 < cells.length; i += 2) {
        const name = cleanText(cells[i].textContent)?.replace(/:$/, '');
        const m = String(cells[i + 1].textContent).match(/(\d+)%/);
        if (name && m && into.length < 64) into.push({ name, value: Number(m[1]) });
    }
}

// Cells of this row only: a layout or potion row also contains the cells of its nested table.
const ownCells = row => [...row.children].filter(cell => String(cell.tagName).toLowerCase() === 'td');

/** Text of page sections without a field of their own, in page order. "[none]" and "None" are left out. */
function sectionCollector() {
    const lines = new Map();
    return {
        add(heading, text) {
            const line = cleanText(text, 2000);
            if (!heading || !line || /^(?:\[.*\]|none)$/i.test(line)) return;
            if (!lines.has(heading)) lines.set(heading, []);
            lines.get(heading).push(line);
        },
        list: () => [...lines].slice(0, 32).map(([heading, texts]) => ({ heading, text: [...new Set(texts)].join('\n').slice(0, 2000) })),
    };
}

const uniqueByName = list => list.filter((entry, i) => list.findIndex(other => other.name === entry.name) === i);

export function parseItemDetail(doc, id) {
    let name = null;
    let rarity = null;
    let table = null;
    for (const cell of doc.querySelectorAll('td.tHeader[colspan="10"]')) {
        const bold = cleanText(cell.querySelector('b')?.textContent);
        if (!bold) continue;
        // A browser helper can append a link such as "[AH]" to the title the relay reads.
        const rest = cleanText(cell.textContent, 300)?.replace(bold, '').replace(/\[[^\]]*\]\s*$/, '').trim() ?? '';
        if (rest.startsWith('(') && rest.endsWith(')')) {
            const inner = rest.slice(1, -1).trim();
            if (RARITIES.some(r => inner.toLowerCase().startsWith(r))) { name = bold; rarity = cleanText(inner, 64); table = cell.closest('table'); break; }
        } else if (bold.length > 3) { name = bold; table = cell.closest('table'); break; }
    }
    if (!name) return null;

    const stats = {};
    const enhancements = [];
    const crafting = {};
    const droppedBy = [];
    const setStats = {};
    const setEnhancements = [];
    const extra = sectionCollector();
    let setName = null;
    let setId = null;
    let section = null;
    for (const row of table.querySelectorAll('tr')) {
        const cells = ownCells(row);
        if (!cells.length) continue;
        if (cells.length === 1 && cells[0].classList.contains('tHeader') && cells[0].querySelector('b')) {
            const heading = cleanText(cells[0].querySelector('b').textContent);
            section = heading === name ? null : heading;
            continue;
        }
        const texts = cells.map(cell => cleanText(cell.textContent, 2000)).filter(Boolean);
        if (row.closest('table') !== table) { // a potion's table: Skill, Level, Duration, Description
            if (texts.length === 4 && texts[0] !== 'Skill') extra.add('Skills', `${texts[0]} (level ${texts[1]}, ${texts[2]}): ${texts[3]}`);
        } else if (section === null) extra.add('Notes', texts.join(' '));
        else if (section === 'Statistics') {
            if (row.querySelector('table')) continue;
            readStats(cells, stats);
            for (let i = 0; i + 1 < texts.length; i += 2) if (!itemStatField(texts[i])) extra.add('Recipe', `${texts[i]} ${texts[i + 1]}`);
        } else if (section === 'Enhancements') readEnhancements(cells, enhancements);
        else if (section === 'Crafting') readCrafting(cells, crafting);
        else if (section === 'Dropped By') {
            const creatureName = texts[0]?.replace(/:$/, '').slice(0, PARSER_LIMITS.name);
            const m = String(texts[1]).match(/([\d.]+)%/);
            if (creatureName && m && droppedBy.length < 200) droppedBy.push({ creatureName, dropRate: Number(m[1]) });
            if (creatureName && texts[2]) extra.add('Drop Locations', `${creatureName}: ${texts[2]}`);
        } else if (section === 'Set Bonuses') {
            const link = cells.length === 1 ? cells[0].querySelector('a[href*="search_set_id"]') : null;
            if (link) {
                setName = cleanText(link.textContent);
                setId = idFromHref(link.getAttribute('href'), 'search_set_id');
            } else if (cells.length > 1) {
                readStats(cells, setStats);
            }
        } else if (section === 'Set Enhancements') readEnhancements(cells, setEnhancements);
        else extra.add(section, texts.join(' '));
    }
    const image = doc.querySelector('img[src*="cdn"]');
    const isSet = Boolean(setName || setEnhancements.length);
    return {
        id,
        name,
        rarity,
        imageUrl: imageUrl(image?.getAttribute('src')),
        stats,
        enhancements,
        crafting: Object.keys(crafting).length ? crafting : null,
        droppedBy,
        setId,
        setName,
        // The Guide prints some set enhancements twice.
        setBonuses: isSet ? { ...setStats, enhancements: uniqueByName(setEnhancements) } : null,
        guideSections: extra.list(),
    };
}

// --- creature --------------------------------------------------------------------------------------

const RANGE_STATS = { 'Attack:': 'attack', 'Defense:': 'defense', 'Armor:': 'armor', 'Damage:': 'damage', 'HP:': 'hp', 'Gold:': 'gold', 'XP:': 'xp' };

export function parseCreatureDetail(doc, id) {
    const header = doc.querySelector('.tHeader b');
    const name = cleanText(header?.textContent);
    if (!name) return null;
    const rows = [...header.closest('table').querySelectorAll('tr')];
    const below = rows[rows.indexOf(header.closest('tr')) + 1]?.querySelector('td[colspan="10"]');
    const description = below && !below.classList.contains('tHeader') ? cleanText(below.textContent, PARSER_LIMITS.text) : null;
    const stats = {};
    const cells = [...doc.querySelectorAll('td')];
    cells.forEach((cell, i) => {
        const label = cleanText(cell.textContent, 32);
        if (label === 'Class:') stats.class = cleanText(cells[i + 1]?.textContent, 64);
        else if (label === 'Level:') { const v = toInt(cells[i + 1]?.textContent); if (v !== null) stats.level = v; }
        else if (RANGE_STATS[label]) {
            const min = toInt(cells[i + 1]?.textContent);
            const max = toInt(cells[i + 3]?.textContent);
            if (min !== null && max !== null) stats[RANGE_STATS[label]] = { min, max };
        }
    });
    const enhancements = [];
    const extra = sectionCollector();
    let section = null;
    for (const row of rows) {
        const heading = cleanText(row.querySelector('.tHeader')?.textContent);
        if (heading) { section = heading; continue; }
        const text = cleanText(ownCells(row).map(cell => cell.textContent).join(' '), 256);
        if (section === 'Enhancements') {
            if (text && !text.includes('[no enhancements]') && enhancements.length < 64) enhancements.push(text);
        } else if (['Spawning Information', 'Scavenging Caves', 'Additional Notes'].includes(section)) extra.add(section, ownCells(row).map(cell => cell.textContent).join(' '));
    }
    const droppedItems = [];
    const seenItems = new Set();
    for (const a of doc.querySelectorAll('a[href*="item_id="]')) {
        const itemId = idFromHref(a.getAttribute('href'), 'item_id');
        if (!itemId || seenItems.has(itemId) || droppedItems.length >= 200) continue;
        seenItems.add(itemId);
        droppedItems.push({ itemId, itemName: cleanText(a.textContent) });
    }
    const realms = [];
    const seenRealms = new Set();
    for (const a of doc.querySelectorAll('a[href*="realm_id="]')) {
        const realmId = idFromHref(a.getAttribute('href'), 'realm_id');
        if (!realmId || seenRealms.has(realmId) || realms.length >= 200) continue;
        seenRealms.add(realmId);
        realms.push({ realmId, realmName: cleanText(a.textContent) });
    }
    return {
        id, name, description, stats, enhancements, droppedItems, realms, guideSections: extra.list(),
        imageUrl: imageUrl(doc.querySelector('.creatureImg img')?.getAttribute('src')),
    };
}

// --- realm and master realm --------------------------------------------------------------------------

function linkList(doc, param, max = 200) {
    const out = [];
    const seen = new Set();
    for (const a of doc.querySelectorAll(`a[href*="${param}="]`)) {
        const id = idFromHref(a.getAttribute('href'), param);
        if (!id || seen.has(id) || out.length >= max) continue;
        seen.add(id);
        out.push({ id, name: cleanText(a.textContent), anchor: a });
    }
    return out;
}

// Places drawn on the realm map: x is the column and y the row, as in the Guide's own coordinates.
// A place covering several squares keeps its first one.
function mapPlaces(doc) {
    const places = new Map();
    const rows = doc.querySelector('.realmContainer table')?.querySelectorAll('tr') ?? [];
    [...rows].forEach((row, y) => ownCells(row).forEach((cell, x) => {
        const tip = String(cell.querySelector('[onmouseover]')?.getAttribute('onmouseover') ?? '').match(/Tip\('(.*?)'\)/);
        const name = cleanText(tip?.[1].replace(/\\(.)/g, '$1').replace(/<\/b>/gi, ': ').replace(/<[^>]*>/g, '').replace(/:\s*$/, ''), 120);
        if (name && !places.has(name) && places.size < 60) places.set(name, { x, y, name });
    }));
    return [...places.values()];
}

export function parseRealmDetail(doc, id) {
    const { name, minLevel } = headerNameAndLevel(doc);
    if (!name) return null;
    const stairways = [];
    const seenStairs = new Set();
    for (const img of doc.querySelectorAll('a[href*="realm_id="] img[onmouseover*="Stairway to"]')) {
        const target = idFromHref(img.closest('a')?.getAttribute('href'), 'realm_id');
        if (!target || seenStairs.has(target)) continue;
        seenStairs.add(target);
        const tip = String(img.getAttribute('onmouseover') ?? '').match(/Stairway to (.+?)['"]\)/);
        stairways.push({ targetRealmId: target, targetRealmName: cleanText(tip?.[1]) });
    }
    return {
        id, name, minLevel,
        shops: linkList(doc, 'shop_id').map(s => ({ shopId: s.id, shopName: s.name })),
        relics: linkList(doc, 'relic_id').filter(r => r.name).map(r => ({ relicId: r.id, relicName: r.name })),
        quests: linkList(doc, 'quest_id').map(q => ({ questId: q.id, questName: q.name })).filter(q => q.questName),
        creatures: linkList(doc, 'creature_id').map(c => ({ creatureId: c.id, creatureName: c.name })),
        stairways,
        mapObjects: mapPlaces(doc),
    };
}

export function parseMasterRealmDetail(doc, id) {
    const { name, minLevel } = headerNameAndLevel(doc);
    if (!name) return null;
    return {
        id, name, minLevel,
        imageUrl: imageUrl(doc.querySelector('img[src*="masterrealms/"]')?.getAttribute('src')),
        realms: linkList(doc, 'realm_id').map(r => {
            const cells = r.anchor.closest('tr')?.querySelectorAll('td') ?? [];
            const level = cells.length > 1 ? String(cells[1].textContent).match(/(\d+)/) : null;
            return { realmId: r.id, realmName: r.name, minLevel: level ? Number(level[1]) : null };
        }),
    };
}

// Relics and quests retain structured text sections, never executable page HTML. Unknown layouts
// stay incomplete: a name alone or a list of links is not a successful detail read. Both layouts
// below are the live Guide pages captured on 2026-11-03 (tests/catalog-sync/fixtures/guide-*-live.html).
const LOCATED_JSON_BYTES = 12000;

// Visible text lines of an element: <br> and table rows/cells break lines; nothing is executed.
function textLines(element) {
    const parts = [];
    const walk = node => {
        if (node.nodeType === 3) { parts.push(node.nodeValue); return; }
        if (node.nodeType !== 1) return;
        const tag = String(node.tagName).toLowerCase();
        if (tag === 'script' || tag === 'style') return;
        if (tag === 'br') { parts.push('\n'); return; }
        for (const child of node.childNodes) walk(child);
        if (['tr', 'p', 'div', 'td'].includes(tag)) parts.push('\n');
    };
    walk(element);
    return parts.join('').split('\n').map(line => cleanText(line, 8192)).filter(Boolean);
}

function locatedRecord(id, name, minLevel, realm, sections) {
    const populated = sections.filter(section => section.heading && section.text).slice(0, 64);
    if (!name || !realm || !populated.length) return null;
    if (new TextEncoder().encode(JSON.stringify(populated)).length > LOCATED_JSON_BYTES) return null;
    return { id, name, minLevel, realmId: realm.id, realmName: realm.name, sections: populated };
}

/** Parses a relic page: name header, Location row, label/value statistics, Enhancements section.
 * @param {Document} doc Guide document.
 * @param {number} id Guide ID.
 * @returns {object|null} Structured detail, or null for an unknown layout.
 */
export function parseRelicDetail(doc, id) {
    const header = doc.querySelector('.tHeader b');
    const name = cleanText(header?.textContent);
    const table = header?.closest('table');
    if (!name || !table || header.closest('tr') !== table.querySelector('tr')) return null;
    const realm = linkList(table, 'realm_id')[0];
    const sections = [{ heading: 'Location', entries: [] }, { heading: 'Statistics', entries: [] }];
    let current = sections[1];
    for (const row of table.querySelectorAll('tr')) {
        if (row.closest('table') !== table) continue;
        const heading = cleanText(row.querySelector('.tHeader')?.textContent);
        if (heading) {
            if (heading !== name) { current = { heading, entries: [] }; sections.push(current); }
            continue;
        }
        const cells = [...row.children].filter(cell => String(cell.tagName).toLowerCase() === 'td');
        for (let i = 0; i < cells.length - 1; i++) {
            const label = cleanText(cells[i].textContent);
            if (!label || !label.endsWith(':')) continue;
            const value = cleanText(cells[i + 1].textContent, 512);
            if (value == null) continue;
            const target = /^location:$/i.test(label) ? sections[0] : current;
            if (target.entries.length < 100) target.entries.push(target === sections[0] ? value : `${label.slice(0, -1)}: ${value}`);
            i++;
        }
    }
    const record = locatedRecord(id, name, null, realm, sections.map(section => ({ heading: section.heading, text: cleanText(section.entries.join('; '), 8192) })));
    const stats = Object.fromEntries(sections[1].entries.map(line => line.split(': ')).map(([label, value]) => [itemStatField(label), toInt(value)]).filter(([key, value]) => key && value !== null));
    return record && { ...record, stats };
}

// XP and gold a quest's stories hand out, summed: "You gained 25 gold and 50xp.", "Gain 10 XP."
function questRewards(stories) {
    const rewards = { xp: 0, gold: 0 };
    for (const [, sentence] of stories.join('\n').matchAll(/\b(?:gain(?:ed|s)?|receive[ds]?|earn(?:ed|s)?|rewarded with)\b([^.!?\n]*)/gi)) {
        for (const [, amount, unit] of sentence.matchAll(/(\d[\d,]*)\s*(xp|experience|gold)\b/gi)) rewards[/gold/i.test(unit) ? 'gold' : 'xp'] += toInt(amount) ?? 0;
    }
    return rewards;
}

/** Parses a quest page: name header and one section per stage with its requirements and story.
 * The quest's level is its lowest stage Minimum Level; its realm is the first stage location.
 * Story text is shortened, never dropped, when the stages would exceed the record size budget.
 * @param {Document} doc Guide document.
 * @param {number} id Guide ID.
 * @returns {object|null} Structured detail, or null for an unknown layout.
 */
export function parseQuestDetail(doc, id) {
    const name = cleanText(doc.querySelector('.tHeader b')?.textContent);
    const stages = [...doc.querySelectorAll('div[id^="stage_"]')].slice(0, 64);
    if (!name || !stages.length) return null;
    let realm = null;
    let minLevel = null;
    const parsed = stages.map(stage => {
        const columns = stage.querySelector('tr')?.children ?? [];
        const [facts = [], story = []] = [...columns].slice(0, 2).map(textLines);
        realm ??= linkList(stage, 'realm_id')[0] ?? null;
        const heading = facts.find(line => /^stage\s+\d+$/i.test(line)) ?? cleanText(`Stage ${stage.getAttribute('id').slice(6)}`);
        const level = facts.map(line => line.match(/^minimum level:\s*(\d+)/i)).find(Boolean);
        if (level) minLevel = minLevel == null ? Number(level[1]) : Math.min(minLevel, Number(level[1]));
        const requirements = facts.filter(line => line !== heading).map(line => line.replace(/:\s*/, ': '));
        return { heading, requirements: requirements.join('. '), story: story.join(' ') };
    });
    const budget = Math.floor((LOCATED_JSON_BYTES - 200) / parsed.length) - 64;
    const sections = parsed.map(stage => {
        const room = Math.max(0, budget - new TextEncoder().encode(stage.requirements).length - 4);
        const encoded = new TextEncoder().encode(stage.story);
        const story = encoded.length <= room ? stage.story
            : `${new TextDecoder().decode(encoded.slice(0, Math.max(0, room - 3))).replace(/�+$/, '')}…`;
        return { heading: stage.heading, text: cleanText([stage.requirements, story].filter(Boolean).join(' — '), 8192) };
    });
    const record = locatedRecord(id, name, minLevel, realm, sections);
    let prerequisites = null;
    let inPrerequisites = false;
    for (const row of doc.querySelectorAll('tr')) {
        const heading = cleanText(row.querySelector('.tHeader b')?.textContent);
        if (heading) { inPrerequisites = heading === 'Prerequisites'; continue; }
        if (row.querySelector('div[id^="stage_"]')) break;
        const text = inPrerequisites ? cleanText(row.textContent, 1000) : null;
        if (text && !/^none$/i.test(text)) prerequisites = cleanText(`${prerequisites ?? ''} ${text}`, 1000);
    }
    return record && { ...record, prerequisites, rewards: questRewards(parsed.map(stage => stage.story)) };
}

/** Parses a shop page: name, realm and coordinates, and each item with its price.
 * @param {Document} doc Guide document.
 * @param {number} id Guide ID.
 * @returns {object|null} Structured detail, or null for an unknown layout.
 */
export function parseShopDetail(doc, id) {
    const header = doc.querySelector('.tHeader b');
    const name = cleanText(header?.textContent);
    const table = header?.closest('table');
    const realm = table ? linkList(table, 'realm_id')[0] : null;
    if (!name || !realm) return null;
    const items = [];
    for (const { id: itemId, anchor } of linkList(table, 'item_id', 150)) {
        const cell = anchor.closest('td');
        const box = cell.closest('table');
        items.push({
            itemId, itemName: cleanText(cell.getAttribute('title')), price: toInt(box.querySelector('small')?.textContent),
            currency: cleanText([...box.querySelectorAll('img[title]')].at(-1)?.getAttribute('title'), 32),
        });
    }
    return {
        id, name, realmId: realm.id, realmName: realm.name, items,
        location: cleanText(realm.anchor.closest('td')?.textContent.match(/\((\d+\s*,\s*\d+)\)\s*$/)?.[1], 32),
        imageUrl: imageUrl(table.closest('td')?.closest('tr')?.querySelector('img')?.getAttribute('src')),
    };
}

export const DETAIL_PARSERS = { item: parseItemDetail, creature: parseCreatureDetail, realm: parseRealmDetail, master_realm: parseMasterRealmDetail, relic: parseRelicDetail, quest: parseQuestDetail, shop: parseShopDetail };
