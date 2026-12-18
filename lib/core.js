'use strict';

/**
 * hydro-checkuser 纯逻辑层
 * =====================================================================
 * 这个文件**不依赖 hydrooj**，可以单独 node 起来跑测试（见 test/run.js）。
 * 所有「容易算错」的东西都放这里：IP 解析、IP 段归并、Cloudflare 判定、
 * 真实 IP 提取、等级分档、冷却时长。
 */

/* ---------------------------- 基础解析 ------------------------------- */

function parseIPv4(s) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s == null ? '' : s).trim());
    if (!m) return null;
    const p = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (p.some((x) => x > 255)) return null;
    return p;
}

function v4ToInt(p) {
    return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
}

/**
 * 展开 IPv6 成 8 个 16 位整数。
 * 支持：`::` 压缩、[方括号]、%zone、末尾内嵌 IPv4（::ffff:1.2.3.4）。
 * 解析不了返回 null —— 调用方必须把 null 当成「不知道」，不要拿它当 key 去拦人。
 */
function expandIPv6(input) {
    let s = String(input == null ? '' : input).trim().toLowerCase();
    if (!s) return null;
    if (s.startsWith('[')) {
        const i = s.indexOf(']');
        s = i >= 0 ? s.slice(1, i) : s.slice(1);
    }
    const pct = s.indexOf('%');
    if (pct >= 0) s = s.slice(0, pct);
    if (!s.includes(':')) return null;

    const lastColon = s.lastIndexOf(':');
    const tail = s.slice(lastColon + 1);
    if (tail.includes('.')) {
        const v4 = parseIPv4(tail);
        if (!v4) return null;
        const hi = (((v4[0] << 8) | v4[1]) >>> 0).toString(16);
        const lo = (((v4[2] << 8) | v4[3]) >>> 0).toString(16);
        s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const halves = s.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    let groups;
    if (halves.length === 1) {
        if (left.length !== 8) return null;
        groups = left;
    } else {
        const missing = 8 - left.length - right.length;
        if (missing < 1) return null;
        groups = [...left, ...new Array(missing).fill('0'), ...right];
    }
    const out = [];
    for (const g of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
    }
    return out.length === 8 ? out : null;
}

/**
 * 归一化：去端口、去方括号、去 zone、IPv4-mapped 还原成点分 IPv4。
 * 拿不到可用的东西返回 ''。
 */
function normalizeIp(raw) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    if (s.startsWith('[')) {
        const i = s.indexOf(']');
        s = i >= 0 ? s.slice(1, i) : s.slice(1);
    } else {
        const m = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(s);
        if (m) s = m[1];
    }
    const pct = s.indexOf('%');
    if (pct >= 0) s = s.slice(0, pct);
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
    if (mapped) s = mapped[1];
    return s.toLowerCase();
}

/** 是不是一个能被我们正常处理的地址（IPv4 或 IPv6）。 */
function isUsableIp(raw) {
    const s = normalizeIp(raw);
    if (!s) return false;
    return !!(parseIPv4(s) || expandIPv6(s));
}

/* ---------------------------- IP 段归并 ------------------------------ */

function v4Segment(v4, bits) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    const net = (v4ToInt(v4) & mask) >>> 0;
    return `${(net >>> 24) & 255}.${(net >>> 16) & 255}.${(net >>> 8) & 255}.${net & 255}/${bits}`;
}

/**
 * IP → IP 段 key。
 *   1.2.3.4                      → "1.2.3.0/24"（bits 由 ipv4Prefix 决定）
 *   2409:8a55:d90:a1f1:...       → "2409:8a55:d90:a1f1::/64"
 *   解析失败 → ''
 */
function ipSegment(raw, cfg) {
    const v4Bits = (cfg && cfg.ipv4Prefix) != null ? cfg.ipv4Prefix : 24;
    const v6Bits = (cfg && cfg.ipv6Prefix) != null ? cfg.ipv6Prefix : 64;
    const s = normalizeIp(raw);
    if (!s) return '';

    const v4 = parseIPv4(s);
    if (v4) return v4Segment(v4, v4Bits);

    const g = expandIPv6(s);
    if (!g) return '';
    // IPv4-mapped（::ffff:a.b.c.d）按 IPv4 处理，避免同一个 IPv4 被算成两个段
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
        return v4Segment([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255], v4Bits);
    }

    const full = Math.floor(v6Bits / 16);
    const rest = v6Bits % 16;
    const parts = g.slice(0, full).map((x) => x.toString(16));
    if (rest > 0) {
        const mask = (0xffff << (16 - rest)) & 0xffff;
        parts.push((g[full] & mask).toString(16));
    }
    return `${parts.join(':')}::/${v6Bits}`;
}

/* ------------------------- Cloudflare 判定 --------------------------- */

/** 与 /root/.hydro/Caddyfile 的 trusted_proxies 保持一致。 */
const CF_V4 = [
    '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
    '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
    '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
    '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];
const CF_V6 = [
    '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32',
    '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/29',
];

const CF_V4_PARSED = CF_V4.map((c) => {
    const [addr, bits] = c.split('/');
    return [v4ToInt(parseIPv4(addr)), Number(bits)];
});
const CF_V6_PARSED = CF_V6.map((c) => {
    const [addr, bits] = c.split('/');
    return [expandIPv6(addr), Number(bits)];
});

function isCloudflareIp(raw) {
    const s = normalizeIp(raw);
    if (!s) return false;
    const v4 = parseIPv4(s);
    if (v4) {
        const n = v4ToInt(v4);
        for (const [base, bits] of CF_V4_PARSED) {
            const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
            if (((n & mask) >>> 0) === ((base & mask) >>> 0)) return true;
        }
        return false;
    }
    const g = expandIPv6(s);
    if (!g) return false;
    for (const [base, bits] of CF_V6_PARSED) {
        if (!base) continue;
        let remaining = bits;
        let ok = true;
        for (let i = 0; i < 8 && remaining > 0; i++) {
            const take = Math.min(16, remaining);
            const mask = take === 16 ? 0xffff : ((0xffff << (16 - take)) & 0xffff);
            if ((g[i] & mask) !== (base[i] & mask)) { ok = false; break; }
            remaining -= take;
        }
        if (ok) return true;
    }
    return false;
}

/**
 * 取真实客户端 IP。
 *
 * 从右往左扫 X-Forwarded-For，返回第一个「不是 Cloudflare」的地址：
 *   - 经 CF：CF 把真实 IP 追加在链尾（Caddy 可能再追加一次），
 *     客户端伪造的值只能出现在左边 → 右侧可信。
 *   - 直连源站：Caddy 不信任对端，会用对端地址覆盖整个 XFF → 链里只有一个真实 IP。
 * 全是 CF 段（异常）时退回最后一个。
 *
 * 为什么不能用 request.ip：Hydro 取的是 `split(',')[0]`，正好是客户端能伪造的那一段。
 */
function resolveClientIp(request) {
    if (!request) return '';
    const headers = request.headers || {};
    const xff = headers['x-forwarded-for'] || headers['X-Forwarded-For'];
    if (xff) {
        const chain = String(xff).split(',').map((x) => x.trim()).filter(Boolean);
        for (let i = chain.length - 1; i >= 0; i--) {
            const ip = normalizeIp(chain[i]);
            if (!ip) continue;
            if (!isCloudflareIp(ip)) return ip;
        }
        return normalizeIp(chain[chain.length - 1]) || '';
    }
    return normalizeIp(request.ip);
}

/* ---------------------------- 等级 / 冷却 ---------------------------- */

const DEFAULT_BANDS = { red: 8, orange: 5, green: 2, blue: 1 };
// 高等级档：固定冷却（秒）
const DEFAULT_COOLDOWN = {
    red: 1, orange: 5, green: 10, blue: 30,
};
// 灰色档：阶梯冷却。窗口期内前 freeCount 次按 base，之后每多一次加 step，封顶 max。
const DEFAULT_GREY = {
    base: 300, max: 600, step: 60, freeCount: 2,
};

/**
 * 灰色档（LV0）的冷却秒数。
 * @param {number} prevPosts 窗口期内「已经发过的次数」（不含本次）
 *
 * freeCount = 2 时：0→5min，1→5min，2→6min，3→7min …… 6 次及以上封顶 10min。
 * 也就是「前 2 次 5 分钟，之后发得越频繁越久，最多 10 分钟」。
 */
function greyCooldownSeconds(prevPosts, cfg) {
    const g = { ...DEFAULT_GREY, ...((cfg && cfg.greyCooldown) || {}) };
    const base = Math.max(0, Number(g.base) || 0);
    const max = Math.max(base, Number(g.max) || base);
    const step = Math.max(0, Number(g.step) || 0);
    const freeCount = Math.max(0, Math.floor(Number(g.freeCount) || 0));
    const n = Math.max(0, Math.floor(Number(prevPosts) || 0));
    if (n < freeCount) return base;
    return Math.min(max, base + (n - freeCount + 1) * step);
}

/**
 * 冷却秒数。与 hydro-lv 的配色严格一致：
 *   LV8+ 红 1s / LV5-7 橙 5s / LV2-4 绿 10s / LV1 蓝 30s / LV0 灰 → 阶梯 5~10min
 *
 * @param {number} level     该 IP 段内的最高等级
 * @param {number} prevPosts 窗口期内该段已发帖次数（仅灰色档用到）
 */
function cooldownSeconds(level, prevPosts, cfg) {
    const bands = { ...DEFAULT_BANDS, ...((cfg && cfg.levelBands) || {}) };
    const cd = { ...DEFAULT_COOLDOWN, ...((cfg && cfg.cooldown) || {}) };
    const lv = Number(level) || 0;
    if (lv >= bands.red) return Math.max(0, Number(cd.red) || 0);
    if (lv >= bands.orange) return Math.max(0, Number(cd.orange) || 0);
    if (lv >= bands.green) return Math.max(0, Number(cd.green) || 0);
    if (lv >= bands.blue) return Math.max(0, Number(cd.blue) || 0);
    return greyCooldownSeconds(prevPosts, cfg);
}

/** 灰色档单次冷却的上限（秒），用于文案。 */
function greyMaxSeconds(cfg) {
    const g = { ...DEFAULT_GREY, ...((cfg && cfg.greyCooldown) || {}) };
    const base = Math.max(0, Number(g.base) || 0);
    return Math.max(base, Number(g.max) || base);
}


function levelName(level, cfg) {
    const bands = { ...DEFAULT_BANDS, ...((cfg && cfg.levelBands) || {}) };
    const lv = Number(level) || 0;
    if (lv >= bands.red) return '红';
    if (lv >= bands.orange) return '橙';
    if (lv >= bands.green) return '绿';
    if (lv >= bands.blue) return '蓝';
    return '灰';
}

function humanDuration(ms) {
    const total = Math.max(0, Math.ceil(Number(ms) / 1000));
    if (total < 60) return `${total} 秒`;
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m < 60) return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`;
}

/* ------------------------------ 路径 --------------------------------- */

/** 去掉 /d/<domainId> 前缀、查询串与结尾斜杠。 */
function sitePath(p) {
    let s = String(p == null ? '/' : p).split('?')[0].split('#')[0];
    s = s.replace(/^\/d\/[^/]+(?=\/|$)/, '');
    if (!s) s = '/';
    if (s.length > 1) s = s.replace(/\/+$/, '');
    return s;
}

function createPageAction(p) {
    const s = sitePath(p);
    if (/^\/ticket\/create$/.test(s)) return 'ticket';
    if (/^\/discuss\/[^/]+\/[^/]+\/create$/.test(s)) return 'discuss';
    return '';
}

module.exports = {
    parseIPv4,
    v4ToInt,
    expandIPv6,
    normalizeIp,
    isUsableIp,
    ipSegment,
    isCloudflareIp,
    resolveClientIp,
    cooldownSeconds,
    greyCooldownSeconds,
    greyMaxSeconds,
    levelName,
    humanDuration,
    sitePath,
    createPageAction,
    CF_V4,
    CF_V6,
    DEFAULT_BANDS,
    DEFAULT_COOLDOWN,
    DEFAULT_GREY,
};
