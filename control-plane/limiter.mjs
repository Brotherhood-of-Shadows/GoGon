// control-plane/limiter.mjs - shared by the owner dashboard and the arena site.
/** Fixed-window counter keyed by client; used for login failures and general API traffic. */
export function createLimiter({ max, windowMs, now }) {
    const hits = new Map();
    return {
        hit(key) {
            const t = now();
            let r = hits.get(key);
            if (!r || t >= r.resetAt) { r = { count: 0, resetAt: t + windowMs }; hits.set(key, r); }
            r.count++;
            if (hits.size > 10_000) for (const [k, v] of hits) if (t >= v.resetAt) hits.delete(k);
            return { limited: r.count > max, retryAfterS: Math.max(1, Math.ceil((r.resetAt - t) / 1000)) };
        },
        peek(key) {
            const r = hits.get(key);
            const t = now();
            return r && t < r.resetAt && r.count >= max ? { limited: true, retryAfterS: Math.max(1, Math.ceil((r.resetAt - t) / 1000)) } : { limited: false };
        },
        reset(key) { hits.delete(key); },
    };
}
