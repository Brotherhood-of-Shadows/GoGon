'use strict';

/** Chest routes, with no page code, so tests/arena/route.test.mjs can run them in Node. */
(function initChestRoute(root) {
  /**
   * Plans teleports, each followed by a walk through connected realms, that pass the most past finds. No realm counts twice.
   * shortcut: each walk goes to the best finds per move next, so it is good but not proven best; search more walks if routes look poor.
   * @param {{areas: Array<{name: string, level: number, entries: number[]}>, realms: Array<[number, string, number|null, number[]]>,
   *   finds: Map<number, number>, minLevel: number, maxLevel: number, stops: number, moves: number}} options moves is the most per teleport.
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

    const route = [];
    while (route.length < stops) {
      let best = null;
      for (const area of areas) {
        if (area.level < minLevel || area.level > maxLevel) continue;
        for (const entry of area.entries) {
          if (!open.has(entry)) continue;
          const { path, found } = walk(entry);
          if (found > (best?.found ?? 0) || (best && found === best.found && path.length < best.path.length)) best = { area, path, found };
        }
      }
      if (!best) break;
      best.path.forEach((id) => used.add(id));
      route.push(best);
    }
    return route;
  }

  root.ChestRoute = { planRoute };
})(typeof window === 'undefined' ? globalThis : window);
