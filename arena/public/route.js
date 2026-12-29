'use strict';

/** Chest routes, with no page code, so tests/arena/route.test.mjs can run them in Node. */
(function initChestRoute(root) {
  /**
   * Plans teleports, each followed by a walk through connected realms, that pass the most past finds. No realm counts twice.
   * shortcut: each walk goes to the best finds per move next, so it is good but not proven best; search more walks if routes look poor.
   * @param {{areas: Array<{name: string, level: number, entries: number[]}>, realms: Array<[number, string, number|null, number[]]>,
   *   finds: Map<number, number>, minLevel: number, maxLevel: number, stops: number, moves: number}} options moves is the most per teleport; stops may be Infinity.
   * @returns {Array<{area: object, path: number[], found: number}>} The best teleport first; realms repeat in a path when it walks back.
   */
  function planRoute({ areas, realms, finds, minLevel, maxLevel, stops, moves }) {
    // A realm with an unknown level could be closed to the player
    const open = new Map(realms.filter(([, , level]) => level !== null && level <= maxLevel).map(([id, , level, exits]) => [id, { level, exits }]));
    const used = new Set();

    function walk(entry) {
      const path = [entry];
      const seen = new Set();
      const worth = (id) => (used.has(id) || seen.has(id) || open.get(id).level < minLevel ? 0 : finds.get(id) ?? 0);
      let found = worth(entry);
      seen.add(entry);
      while (path.length <= moves) {
        // Every realm within the moves left, by the shortest way there
        const from = path.at(-1);
        const ways = new Map([[from, { way: [], gain: 0 }]]);
        let best = null;
        for (const [id, { way, gain }] of ways) {
          if (way.length > 0 && gain > 0 && (!best || gain / way.length > best.gain / best.way.length)) best = { way, gain };
          if (path.length + way.length > moves) continue;
          for (const next of open.get(id).exits) {
            if (open.has(next) && !ways.has(next)) ways.set(next, { way: [...way, next], gain: gain + worth(next) });
          }
        }
        if (!best) break;
        path.push(...best.way);
        best.way.forEach((id) => seen.add(id));
        found += best.gain;
      }
      return { path, found };
    }

    const attempt = (area, entry) => ({ area, entry, ...walk(entry), round: route.length });
    const better = (a, b) => b.found - a.found || a.path.length - b.path.length;
    const route = [];
    const queue = areas.filter(({ level }) => level <= maxLevel)
      .flatMap((area) => area.entries.filter((entry) => open.has(entry)).map((entry) => attempt(area, entry))).filter(({ found }) => found > 0).sort(better);
    while (route.length < stops && queue.length > 0) {
      const { area, entry, path, found, round } = queue.shift();
      if (round === route.length) {
        path.forEach((id) => used.add(id));
        route.push({ area, path, found });
      }
      // Worked out again, as an entry can serve a second teleport. Used realms only lower a walk's worth, so the others can wait
      const fresh = attempt(area, entry);
      if (fresh.found === 0) continue;
      const at = queue.findIndex((other) => better(fresh, other) <= 0);
      queue.splice(at < 0 ? queue.length : at, 0, fresh);
    }
    return route;
  }

  root.ChestRoute = { planRoute };
})(typeof window === 'undefined' ? globalThis : window);
