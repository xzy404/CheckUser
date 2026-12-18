'use strict';

/**
 * hydro-checkuser —— Hydro 反滥用插件
 * =====================================================================
 *
 * 三条规则：
 *
 * 1) 人机验证
 *    新建工单 / 新建讨论的提交按钮左侧有一个 Cloudflare 风格的复选框，点击后转圈；
 *    服务端强制「challenge 签发 → 提交」≥ verifyMinSeconds 秒。
 *    token 一次性、绑定 uid + IP 段 + 动作，跨账号、跨动作、重放都用不了。
 *
 * 2) 发帖冷却
 *    发布成功后，按「当前 IP 段内登录过的所有账号中的最高等级」决定冷却时长：
 *      红 LV8+   30 秒
 *      橙 LV5-7  3 分钟
 *      绿 LV2-4  10 分钟
 *      蓝 LV1    30 分钟
 *      灰 LV0    1 小时
 *    冷却按 **IP 段** 记账，不按 cookie、不按 uid —— 换号 / 无痕 / 清 cookie 都绕不过。
 *    新建与回复共用同一个桶（同段内两次发帖之间的最小间隔）。
 *
 * 3) 注册限制
 *    同一个 IP 段，registerWindowDays 天内只允许注册 1 个账号。
 *
 * 实现要点（改动前请先读完，这些都是踩过的坑）：
 *
 * · 不能用 request.ip 取客户端地址。本站走 Cloudflare，Hydro 的 request.ip 是
 *   `X-Forwarded-For.split(',')[0]`，而客户端可以自带一个伪造的 XFF —— CF 会把
 *   真实 IP 追加在后面，于是 [0] 恰好是伪造值。实测（2026-11-20）：
 *   带 `X-Forwarded-For: 203.0.113.7` 请求首页，data_log 记下的就是 203.0.113.7。
 *   本插件改为「从右往左取第一个非 Cloudflare 地址」，见 lib/core.js resolveClientIp。
 *
 * · 等级不在 user 文档上。Hydro 的 level 存在 `domain.user`（每域一份），
 *   hydro-lv 模板里能拿到 `udoc.level` 是框架把 dudoc 合进了 udoc。
 *   这里直接查 `domain.user`，并按**当前域**取，和用户实际看到的颜色一致。
 *
 * · 「登录过的所有账号」用 `user.ip` 数组。Hydro 创建账号时写 `ip: [regip]`，
 *   之后每次登录 `setById({loginip})` 都会 `$addToSet: { ip: loginip }`。
 *   这是服务端权威记录，不依赖 cookie，前端也伪造不了。
 *
 * · 冷却必须原子占位。先查再写有竞态：批量取 5 个 token、等 5 秒、并发提交 5 条，
 *   全部都会通过。这里用带条件的 updateOne + upsert 占位，并发时后到的请求
 *   会撞 duplicate key(11000)，按「冷却中」处理。发布失败（标题为空等）时在
 *   handler/error 钩子里回滚，避免用户被白白锁住一整个冷却周期。
 *
 * · 前端不覆盖任何模板：用 addServerLayer 在 `</body>` 前插脚本，
 *   只注入 /ticket/create 和 /discuss/<type>/<name>/create 两个页面
 *   （award / Sidebar / difficulty 在本站用的也是这套写法）。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
    Handler, PRIV, CreateError, ForbiddenError,
} = require('hydrooj');

const core = require('./lib/core');

/* ------------------------------- 配置 -------------------------------- */

const DEFAULT_CONFIG = {
    enabled: true,
    ipv4Prefix: 24,
    ipv6Prefix: 64,
    verifyMinSeconds: 3,
    verifyTtlSeconds: 1800,
    cooldown: { ...core.DEFAULT_COOLDOWN },
    greyCooldown: { ...core.DEFAULT_GREY },
    levelBands: { ...core.DEFAULT_BANDS },
    limitCreate: true,
    limitReply: true,
    registerLimitEnabled: true,
    registerWindowDays: 1,
    // 灰色档的阶梯计数窗口（小时）
    escalateWindowHours: 24,
    // 若为 true：注册不满 newAccountDays 天的账号一律按灰色档处理
    // （默认 false —— 按站长此前确认的「只看 IP 段最高等级」）
    newAccountGreyTier: false,
    newAccountDays: 3,
    bypassUids: [],
    cacheTtlMs: 60000,
};

function clampInt(v, min, max, dflt) {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

function loadConfig() {
    const file = path.join(__dirname, 'config.json');
    let raw = {};
    try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        console.warn('[checkuser] 读取 config.json 失败，使用内置默认值：', e.message);
    }
    const cfg = { ...DEFAULT_CONFIG, ...raw };
    cfg.cooldown = { ...DEFAULT_CONFIG.cooldown, ...(raw.cooldown || {}) };
    cfg.greyCooldown = { ...DEFAULT_CONFIG.greyCooldown, ...(raw.greyCooldown || {}) };
    cfg.levelBands = { ...DEFAULT_CONFIG.levelBands, ...(raw.levelBands || {}) };
    cfg.bypassUids = Array.isArray(cfg.bypassUids) ? cfg.bypassUids.map(Number).filter(Number.isFinite) : [];
    cfg.ipv4Prefix = clampInt(cfg.ipv4Prefix, 8, 32, 24);
    cfg.ipv6Prefix = clampInt(cfg.ipv6Prefix, 16, 128, 64);
    cfg.verifyMinSeconds = clampInt(cfg.verifyMinSeconds, 0, 600, 3);
    cfg.verifyTtlSeconds = clampInt(cfg.verifyTtlSeconds, 60, 86400, 1800);
    cfg.registerWindowDays = Number(cfg.registerWindowDays) > 0 ? Number(cfg.registerWindowDays) : 1;
    cfg.escalateWindowHours = Number(cfg.escalateWindowHours) > 0 ? Number(cfg.escalateWindowHours) : 24;
    cfg.newAccountDays = Number(cfg.newAccountDays) > 0 ? Number(cfg.newAccountDays) : 3;
    cfg.cacheTtlMs = Number(cfg.cacheTtlMs) > 0 ? Number(cfg.cacheTtlMs) : 60000;
    return cfg;
}

const CFG = loadConfig();

/* ------------------------------- 错误 -------------------------------- */

const RateLimitedError = CreateError(
    'CheckuserRateLimitedError', ForbiddenError,
    '发帖太频繁了：同一 IP 段距上一次发帖还在冷却中，请 {0} 后再试。',
);
const VerifyRequiredError = CreateError(
    'CheckuserVerifyRequiredError', ForbiddenError,
    '请先完成人机验证（勾选提交按钮左侧的「验证您是真人」）后再提交。',
);
const VerifyInvalidError = CreateError(
    'CheckuserVerifyInvalidError', ForbiddenError,
    '人机验证已失效（可能已超时或已被使用），请重新勾选验证后再提交。',
);
const VerifyTooFastError = CreateError(
    'CheckuserVerifyTooFastError', ForbiddenError,
    '验证未完成：需要至少 {0} 秒的验证过程，请重新勾选验证后再提交。',
);
const RegisterLimitedError = CreateError(
    'CheckuserRegisterLimitedError', ForbiddenError,
    '同一个 IP 段 {0} 天内只能注册 1 个账号。该段最近一次注册是 {1} 的「{2}」，请 {3} 后再试。',
);

/* --------------------------- 等级缓存 -------------------------------- */

const segCache = new Map();

/**
 * domainId → { at, map: Map<ipSegment, { level, count }> }
 * 数据源：user.ip（注册 IP + 每次登录 IP）与 domain.user.level（按域）。
 *
 * 注意：user.ip 里混着大量 Cloudflare 回源地址（2026-11-11 之前 XFF 没配对，
 * Hydro 记的是 CF 边缘 IP）。这些地址不能当「客户端 IP 段」用，否则会凭空造出
 * 一堆 60 个账号共用、等级 8 的假段。这里直接跳过 CF 段。
 */
async function getSegmentMap(db, domainId) {
    const now = Date.now();
    const hit = segCache.get(domainId);
    if (hit && now - hit.at < CFG.cacheTtlMs) return hit.map;

    const [users, dusers] = await Promise.all([
        db.collection('user').find({}, { projection: { _id: 1, ip: 1, loginip: 1 } }).toArray(),
        db.collection('domain.user').find({ domainId }, { projection: { uid: 1, level: 1 } }).toArray(),
    ]);

    const uidLevel = new Map();
    for (const d of dusers) uidLevel.set(Number(d.uid), Number(d.level) || 0);

    const map = new Map();
    for (const u of users) {
        const lv = uidLevel.get(Number(u._id)) || 0;
        const segs = new Set();
        const ips = Array.isArray(u.ip) ? u.ip : [];
        for (const raw of ips) {
            if (core.isCloudflareIp(raw)) continue; // 历史脏数据，跳过
            const seg = core.ipSegment(raw, CFG);
            if (seg) segs.add(seg);
        }
        if (!core.isCloudflareIp(u.loginip)) {
            const loginSeg = core.ipSegment(u.loginip, CFG);
            if (loginSeg) segs.add(loginSeg);
        }
        for (const seg of segs) {
            let e = map.get(seg);
            if (!e) {
                e = { level: 0, count: 0 };
                map.set(seg, e);
            }
            e.count += 1;
            if (lv > e.level) e.level = lv;
        }
    }

    segCache.set(domainId, { at: now, map });
    if (segCache.size > 8) {
        const oldest = [...segCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (oldest) segCache.delete(oldest[0]);
    }
    return map;
}

async function getSegmentLevel(db, domainId, seg) {
    if (!seg) return 0;
    const map = await getSegmentMap(db, domainId || 'system');
    const e = map.get(seg);
    return e ? e.level : 0;
}

/* ---------------------------- 冷却占位 ------------------------------- */

/** 统计窗口期内该段已经发过几次帖（用于灰色档阶梯冷却）。 */
function countRecentPosts(posts, now, windowMs) {
    if (!Array.isArray(posts)) return 0;
    const since = now - windowMs;
    let n = 0;
    for (const t of posts) {
        const ts = new Date(t).getTime();
        if (Number.isFinite(ts) && ts >= since) n += 1;
    }
    return n;
}

/**
 * 原子占位。成功 → { ok:true, key, at, prevNextAt, prevCount, cooldownMs }；
 * 冷却中 → { ok:false, remainMs }。
 *
 * 用带条件的 updateOne + upsert：
 *   文档不存在                → 插入，占位成功
 *   存在且 nextAt <= now      → 更新，占位成功
 *   存在且 nextAt >  now      → 条件不匹配，upsert 试图插入 → 撞 _id 唯一键 11000
 *                              → 说明别人刚占了位，按冷却中处理
 *
 * 冷却时长由 cooldownFor(prevCount) 现算 —— 灰色档要按「窗口期内已发帖次数」递增，
 * 所以不能像高等级档那样写死。prevCount 是「本次之前」的次数，不含本次。
 */
async function claimSlot(coll, key, opts) {
    const now = Date.now();
    const nowDate = new Date(now);
    const windowMs = opts.windowMs;
    const existing = await coll.findOne({ _id: key });
    const prevNextAt = existing && existing.nextAt ? new Date(existing.nextAt) : null;
    if (prevNextAt && prevNextAt.getTime() > now) {
        return { ok: false, remainMs: prevNextAt.getTime() - now };
    }
    const prevCount = countRecentPosts(existing && existing.posts, now, windowMs);
    const cooldownMs = Math.max(0, Number(opts.cooldownFor(prevCount)) || 0);
    try {
        await coll.updateOne(
            {
                _id: key,
                $or: [
                    { nextAt: { $lte: nowDate } },
                    { nextAt: { $exists: false } },
                    { nextAt: null },
                ],
            },
            {
                $set: {
                    nextAt: new Date(now + cooldownMs),
                    lastAt: nowDate,
                    lastUid: opts.uid,
                    lastAction: opts.action,
                },
                // 只保留最近 200 条，防止数组无限增长
                $push: { posts: { $each: [nowDate], $slice: -200 } },
                $setOnInsert: { createdAt: nowDate },
            },
            { upsert: true },
        );
        return {
            ok: true, key, at: now, prevNextAt, prevCount, cooldownMs,
        };
    } catch (e) {
        if (e && (e.code === 11000 || e.code === 11001)) {
            const doc = await coll.findOne({ _id: key });
            const next = doc && doc.nextAt ? new Date(doc.nextAt).getTime() : 0;
            return { ok: false, remainMs: Math.max(0, next - Date.now()) || cooldownMs };
        }
        throw e;
    }
}

/**
 * 发布失败时回滚占位，避免一次校验错误就把人锁满整个冷却周期。
 * 同时把这次占位写进 posts 的时间戳抽掉，否则失败一次也会被算进「发帖频率」，
 * 让灰色档的阶梯冷却被白白推高一档。
 */
async function releaseSlot(coll, claim) {
    if (!claim || !claim.ok) return;
    const nextAt = claim.prevNextAt ? new Date(claim.prevNextAt) : new Date(0);
    await coll.updateOne(
        { _id: claim.key, lastAt: new Date(claim.at) },
        { $set: { nextAt }, $pull: { posts: new Date(claim.at) } },
    ).catch(() => {});
}

/* ---------------------------- 注册限制 ------------------------------- */

/**
 * 查该 IP 段在窗口期内是否已注册过账号。两个数据源：
 *   1) checkuser.reg        —— 本插件上线后自己记的，最可靠
 *   2) user（regat + ip[0]）—— 兜底，覆盖插件上线前的历史注册
 */
async function findRecentRegistration(db, seg, windowDays) {
    const since = new Date(Date.now() - windowDays * 86400 * 1000);
    const own = await db.collection('checkuser.reg').findOne({ _id: seg, at: { $gte: since } });
    if (own) return own;

    const users = await db.collection('user')
        .find({ regat: { $gte: since } }, { projection: { _id: 1, uname: 1, regat: 1, ip: 1 } })
        .toArray();
    for (const u of users) {
        const regip = Array.isArray(u.ip) && u.ip.length ? u.ip[0] : '';
        if (core.ipSegment(regip, CFG) !== seg) continue;
        return {
            _id: seg, uid: u._id, uname: u.uname, at: u.regat,
        };
    }
    return null;
}

/* ------------------------------ 守卫 --------------------------------- */

function isBypassed(user) {
    if (!user || !user._id) return true;
    return CFG.bypassUids.includes(Number(user._id));
}

async function guardPost(h, action, opts, deps) {
    if (!CFG.enabled) return;
    if (isBypassed(h.user)) return;
    const isCreate = !!opts.requireVerify;
    if (isCreate && !CFG.limitCreate) return;
    if (!isCreate && !CFG.limitReply) return;

    const seg = core.ipSegment(core.resolveClientIp(h.request), CFG);
    // 拿不到可信 IP 就放行：宁可漏拦一次，也不要因为解析失败把全站人挡在外面
    if (!seg) return;

    // ---- 1) 人机验证（只有新建需要）----
    if (isCreate) {
        const token = String((h.args && h.args.checkuser_token) || '').trim();
        if (!token) throw new VerifyRequiredError();
        const res = await deps.challengeColl.findOneAndDelete({
            _id: token, uid: Number(h.user._id), key: seg, action,
        });
        const doc = res && res.value !== undefined ? res.value : res;
        if (!doc) throw new VerifyInvalidError();
        const age = Date.now() - Number(doc.iat || 0);
        if (age < CFG.verifyMinSeconds * 1000) throw new VerifyTooFastError(CFG.verifyMinSeconds);
        if (age > CFG.verifyTtlSeconds * 1000) throw new VerifyInvalidError();
    }

    // ---- 2) 冷却占位 ----
    const domainId = (h.domain && h.domain._id) || (h.args && h.args.domainId) || 'system';
    const segLevel = await getSegmentLevel(deps.db, domainId, seg);
    // 当前账号自己的等级也算进来：user.ip 里可能还没有他这个新地址
    //（11-11 之前登录的账号，IP 被记成了 CF 边缘地址），
    // 只按段算会把他错判成 LV0 白等十分钟。取 max 不会放宽任何限制。
    let level = Math.max(segLevel, Number(h.user && h.user.level) || 0);
    // 可选：注册不满 N 天的账号一律按灰色档（默认关闭，按站长确认的「只看段最高等级」）
    if (CFG.newAccountGreyTier && isNewAccount(h.user)) level = 0;

    const claim = await claimSlot(deps.rateColl, seg, {
        windowMs: CFG.escalateWindowHours * 3600 * 1000,
        uid: Number(h.user._id),
        action,
        cooldownFor: (prevCount) => core.cooldownSeconds(level, prevCount, CFG) * 1000,
    });
    if (!claim.ok) throw new RateLimitedError(core.humanDuration(claim.remainMs));
    h.__checkuserClaim = claim; // 交给 handler/error 钩子回滚
}

/** 账号是否在 newAccountDays 天内注册的。 */
function isNewAccount(user) {
    if (!user || !user.regat) return false;
    const t = new Date(user.regat).getTime();
    if (!Number.isFinite(t)) return false;
    return Date.now() - t < CFG.newAccountDays * 86400 * 1000;
}

/* ------------------------------ 路由 --------------------------------- */

class CheckuserChallengeHandler extends Handler {
    async get() {
        if (!this.user || !this.user._id) throw new ForbiddenError('请先登录');
        const action = String(this.args.action || '');
        if (action !== 'ticket' && action !== 'discuss') throw new ForbiddenError('参数错误');
        const seg = core.ipSegment(core.resolveClientIp(this.request), CFG);
        if (!seg) throw new ForbiddenError('无法识别你的网络地址，请更换网络后重试');

        const token = crypto.randomBytes(18).toString('base64url');
        const iat = Date.now();
        await this.ctx.db.collection('checkuser.challenge').insertOne({
            _id: token,
            uid: Number(this.user._id),
            key: seg,
            action,
            iat,
            expireAt: new Date(iat + CFG.verifyTtlSeconds * 1000),
        });
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.body = { token, iat, minWait: CFG.verifyMinSeconds * 1000 };
    }
}

class CheckuserStatusHandler extends Handler {
    async get() {
        if (!this.user || !this.user._id) throw new ForbiddenError('请先登录');
        const domainId = (this.domain && this.domain._id) || 'system';
        const seg = core.ipSegment(core.resolveClientIp(this.request), CFG);
        const segLevel = seg ? await getSegmentLevel(this.ctx.db, domainId, seg) : 0;
        let level = Math.max(segLevel, Number(this.user && this.user.level) || 0);
        if (CFG.newAccountGreyTier && isNewAccount(this.user)) level = 0;
        const doc = seg ? await this.ctx.db.collection('checkuser.rate').findOne({ _id: seg }) : null;
        const nextAt = doc && doc.nextAt ? new Date(doc.nextAt).getTime() : 0;
        const now = Date.now();
        const prevCount = countRecentPosts(doc && doc.posts, now, CFG.escalateWindowHours * 3600 * 1000);
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.body = {
            ok: true,
            level,
            levelName: core.levelName(level, CFG),
            // 下一次发帖将要等的冷却（灰色档会随近期发帖次数变长）
            cooldownSec: core.cooldownSeconds(level, prevCount, CFG),
            cooldownLeftMs: Math.max(0, nextAt - now),
            recentPosts: prevCount,
            greyMaxMs: core.greyMaxSeconds(CFG) * 1000,
            verifyMinMs: CFG.verifyMinSeconds * 1000,
            // 段信息只给管理员看，方便排查
            segment: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) ? seg : undefined,
        };
    }
}

/* ------------------------------ 入口 --------------------------------- */

async function apply(ctx) {
    const { db } = ctx;
    const challengeColl = db.collection('checkuser.challenge');
    const rateColl = db.collection('checkuser.rate');
    const regColl = db.collection('checkuser.reg');
    const deps = { db, challengeColl, rateColl };

    try {
        await challengeColl.createIndex({ expireAt: 1 }, { expireAfterSeconds: 0, name: 'expireAt_ttl' });
    } catch (e) {
        console.warn('[checkuser] 创建 challenge TTL 索引失败（不影响功能，过期记录会残留）：', e.message);
    }

    // 新登录后刷新段缓存，避免「刚登录的高等级账号」要等缓存过期才生效
    ctx.on('auth/login', () => segCache.clear());

    /* ---- 发帖守卫 ---- */

    ctx.on('handler/before/TicketCreate#post', async (h) => {
        await guardPost(h, 'ticket', { requireVerify: true }, deps);
    });

    ctx.on('handler/before/DiscussionCreate#post', async (h) => {
        await guardPost(h, 'discuss', { requireVerify: true }, deps);
    });

    // 讨论区的回复有两级：直接回复 operation=reply，回复某条回复 operation=tail_reply
    // （模板里 reply_post_op = 'tail_reply'，是下划线写法，别写成 tailReply）。
    // 编辑类操作（edit_reply / edit_tail_reply）不算发帖，不拦。
    const DISCUSS_REPLY_OPS = new Set(['reply', 'tail_reply', 'tailReply']);
    ctx.on('handler/before/DiscussionDetail#post', async (h) => {
        const op = String((h.args && h.args.operation) || '');
        if (!DISCUSS_REPLY_OPS.has(op)) return;
        await guardPost(h, 'discuss', { requireVerify: false }, deps);
    });

    ctx.on('handler/before/TicketDetail#post', async (h) => {
        const op = String((h.args && h.args.operation) || '');
        if (op !== 'reply') return;
        await guardPost(h, 'ticket', { requireVerify: false }, deps);
    });

    /* ---- 失败回滚 ---- */
    for (const name of ['TicketCreate', 'DiscussionCreate', 'DiscussionDetail', 'TicketDetail']) {
        ctx.on(`handler/error/${name}`, async (h) => {
            const claim = h && h.__checkuserClaim;
            if (!claim) return;
            h.__checkuserClaim = null;
            await releaseSlot(rateColl, claim);
        });
    }

    /* ---- 注册限制 ---- */

    ctx.on('handler/before/UserRegisterWithCode#post', async (h) => {
        if (!CFG.enabled || !CFG.registerLimitEnabled) return;
        const seg = core.ipSegment(core.resolveClientIp(h.request), CFG);
        if (!seg) return;
        const hit = await findRecentRegistration(db, seg, CFG.registerWindowDays);
        if (!hit) return;
        const ago = Date.now() - new Date(hit.at).getTime();
        const wait = Math.max(0, CFG.registerWindowDays * 86400 * 1000 - ago);
        throw new RegisterLimitedError(
            CFG.registerWindowDays,
            new Date(hit.at).toISOString().slice(0, 16).replace('T', ' '),
            hit.uname || `uid ${hit.uid}`,
            core.humanDuration(wait),
        );
    });

    // 注册成功后记一笔，供后续判断（user 集合的兜底逻辑也同时生效）
    //
    // ⚠ 这里不能用 h.user：handler 是在「登录前」创建的，h.user 一直是游客，
    //   写到库里会变成 uid 0 / Guest。新账号的 uid 在 successfulAuth 之后
    //   才落到 session 上，所以从 h.session 取。
    ctx.on('handler/after/UserRegisterWithCode#post', async (h) => {
        if (!CFG.registerLimitEnabled) return;
        try {
            const seg = core.ipSegment(core.resolveClientIp(h.request), CFG);
            if (!seg) return;
            const sess = (h && h.session) || {};
            const uid = Number(sess.uid) || 0;
            if (!uid) {
                // 兜底：万一 session 结构变了，至少别写脏数据
                console.warn('[checkuser] 注册成功但拿不到新 uid，跳过注册 IP 段记录');
                return;
            }
            // session 里没有 uname（successfulAuth 只写了 uid），直接查一下
            const udoc = await db.collection('user').findOne({ _id: uid }, { projection: { uname: 1 } });
            const uname = (udoc && udoc.uname) || '';
            await regColl.updateOne(
                { _id: seg },
                { $set: { at: new Date(), uid, uname } },
                { upsert: true },
            );
            segCache.clear();
        } catch (e) {
            console.warn('[checkuser] 记录注册 IP 段失败：', e.message);
        }
    });

    /* ---- 路由 ---- */

    ctx.Route('checkuser_challenge', '/checkuser/challenge', CheckuserChallengeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('checkuser_status', '/checkuser/status', CheckuserStatusHandler, PRIV.PRIV_USER_PROFILE);

    /* ---- 前端注入 ---- */

    let assetVer = '1';
    try {
        const jsBuf = fs.readFileSync(path.join(__dirname, 'public', 'checkuser.js'));
        assetVer = crypto.createHash('sha1').update(jsBuf).digest('hex').slice(0, 10);
    } catch (e) {
        assetVer = String(Date.now());
    }

    ctx.inject(['server'], ({ server }) => {
        server.addServerLayer('checkuser-inject', async (c, next) => {
            await next();
            if (typeof c.body !== 'string') return;
            const type = `${(c.response && c.response.type) || ''}`;
            if (type && !type.includes('html')) return;
            if (!c.body.includes('</body>')) return;
            if (!core.createPageAction(c.path)) return;
            const tag = [
                `<link rel="stylesheet" href="/checkuser.css?v=${assetVer}">`,
                `<script>window.__checkuserCfg=${JSON.stringify({
                    minWait: CFG.verifyMinSeconds * 1000,
                    ttl: CFG.verifyTtlSeconds * 1000,
                })}</script>`,
                `<script src="/checkuser.js?v=${assetVer}" defer></script>`,
            ].join('');
            const i = c.body.lastIndexOf('</body>');
            c.body = c.body.slice(0, i) + tag + c.body.slice(i);
        });
    });
}

module.exports = { apply };
