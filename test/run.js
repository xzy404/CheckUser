'use strict';

/* 纯逻辑单测：node test/run.js（不需要 hydrooj / mongo） */

const assert = require('assert');
const core = require('../lib/core');

let pass = 0;
const failures = [];

function t(name, fn) {
    try {
        fn();
        pass += 1;
    } catch (e) {
        failures.push(`${name}: ${e.message}`);
    }
}

const CFG24 = { ipv4Prefix: 24, ipv6Prefix: 64 };

/* ---------------- IPv4 ---------------- */
t('parseIPv4 正常', () => assert.deepStrictEqual(core.parseIPv4('1.2.3.4'), [1, 2, 3, 4]));
t('parseIPv4 越界', () => assert.strictEqual(core.parseIPv4('1.2.3.256'), null));
t('parseIPv4 非 IP', () => assert.strictEqual(core.parseIPv4('abc'), null));

/* ---------------- IPv6 ---------------- */
t('expandIPv6 完整', () => assert.deepStrictEqual(
    core.expandIPv6('2409:8a55:d90:a1f1:b550:8964:7bcb:21a2'),
    [0x2409, 0x8a55, 0x0d90, 0xa1f1, 0xb550, 0x8964, 0x7bcb, 0x21a2],
));
t('expandIPv6 ::', () => assert.deepStrictEqual(core.expandIPv6('::'), [0, 0, 0, 0, 0, 0, 0, 0]));
t('expandIPv6 ::1', () => assert.deepStrictEqual(core.expandIPv6('::1'), [0, 0, 0, 0, 0, 0, 0, 1]));
t('expandIPv6 压缩', () => assert.deepStrictEqual(
    core.expandIPv6('2409:8a55::1'),
    [0x2409, 0x8a55, 0, 0, 0, 0, 0, 1],
));
t('expandIPv6 内嵌 IPv4', () => assert.deepStrictEqual(
    core.expandIPv6('::ffff:1.2.3.4'),
    [0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304],
));
t('expandIPv6 非法', () => assert.strictEqual(core.expandIPv6('2409:8a55:::1'), null));

/* ---------------- 归一化 ---------------- */
t('normalizeIp 去端口', () => assert.strictEqual(core.normalizeIp('1.2.3.4:5678'), '1.2.3.4'));
t('normalizeIp 方括号', () => assert.strictEqual(core.normalizeIp('[2409:8a55::1]:443'), '2409:8a55::1'));
t('normalizeIp mapped', () => assert.strictEqual(core.normalizeIp('::ffff:1.2.3.4'), '1.2.3.4'));
t('normalizeIp zone', () => assert.strictEqual(core.normalizeIp('fe80::1%eth0'), 'fe80::1'));

/* ---------------- IP 段 ---------------- */
t('ipSegment IPv4 /24', () => assert.strictEqual(core.ipSegment('1.2.3.4', CFG24), '1.2.3.0/24'));
t('ipSegment IPv4 同段', () => assert.strictEqual(
    core.ipSegment('1.2.3.4', CFG24), core.ipSegment('1.2.3.200', CFG24),
));
t('ipSegment IPv4 跨段', () => assert.notStrictEqual(
    core.ipSegment('1.2.3.4', CFG24), core.ipSegment('1.2.4.4', CFG24),
));
t('ipSegment IPv4 /32', () => assert.strictEqual(
    core.ipSegment('1.2.3.4', { ipv4Prefix: 32, ipv6Prefix: 64 }), '1.2.3.4/32',
));
t('ipSegment IPv4 /16', () => assert.strictEqual(
    core.ipSegment('1.2.3.4', { ipv4Prefix: 16, ipv6Prefix: 64 }), '1.2.0.0/16',
));
t('ipSegment IPv6 /64', () => assert.strictEqual(
    core.ipSegment('2409:8a55:d90:a1f1:b550:8964:7bcb:21a2', CFG24), '2409:8a55:d90:a1f1::/64',
));
t('ipSegment IPv6 同 /64', () => assert.strictEqual(
    core.ipSegment('2409:8a55:d90:a1f1:b550:8964:7bcb:21a2', CFG24),
    core.ipSegment('2409:8a55:d90:a1f1:e1b4:c789:1709:8446', CFG24),
));
t('ipSegment IPv6 跨 /64', () => assert.notStrictEqual(
    core.ipSegment('2409:8a55:d90:a1f1:0000::1', CFG24),
    core.ipSegment('2409:8a55:d91:a1b1:0000::1', CFG24),
));
t('ipSegment IPv6 /56', () => assert.strictEqual(
    core.ipSegment('2409:8a55:d90:a1f1::1', { ipv4Prefix: 24, ipv6Prefix: 56 }),
    '2409:8a55:d90:a100::/56',
));
t('ipSegment mapped 归到 IPv4 段', () => assert.strictEqual(
    core.ipSegment('::ffff:1.2.3.4', CFG24), core.ipSegment('1.2.3.4', CFG24),
));
t('ipSegment 空值', () => assert.strictEqual(core.ipSegment('', CFG24), ''));
t('ipSegment 垃圾值', () => assert.strictEqual(core.ipSegment('not-an-ip', CFG24), ''));

/* ---------------- Cloudflare ---------------- */
t('CF v4 命中', () => assert.strictEqual(core.isCloudflareIp('162.158.42.1'), true));
t('CF v4 命中2', () => assert.strictEqual(core.isCloudflareIp('104.22.17.63'), true));
t('CF v4 未命中', () => assert.strictEqual(core.isCloudflareIp('106.52.239.50'), false));
t('CF v6 命中', () => assert.strictEqual(core.isCloudflareIp('2606:4700::1'), true));
t('CF v6 未命中', () => assert.strictEqual(core.isCloudflareIp('2409:8a55:d90:a1f1::1'), false));

/* ---------------- 真实 IP 提取 ---------------- */
const req = (xff, ip) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, ip });

t('XFF 伪造前缀（经 CF）', () => assert.strictEqual(
    core.resolveClientIp(req('203.0.113.7, 106.52.239.50')), '106.52.239.50',
));
t('XFF 伪造前缀 + Caddy 追加', () => assert.strictEqual(
    core.resolveClientIp(req('203.0.113.7, 106.52.239.50, 106.52.239.50')), '106.52.239.50',
));
t('XFF 多层伪造', () => assert.strictEqual(
    core.resolveClientIp(req('1.1.1.1, 8.8.8.8, 106.52.239.50')), '106.52.239.50',
));
t('XFF 直连（Caddy 覆盖）', () => assert.strictEqual(
    core.resolveClientIp(req('203.0.113.7')), '203.0.113.7',
));
t('XFF 全 CF 段时退回最后一个', () => assert.strictEqual(
    core.resolveClientIp(req('162.158.42.1, 172.71.146.104')), '172.71.146.104',
));
t('无 XFF 用 request.ip', () => assert.strictEqual(
    core.resolveClientIp(req('', '10.0.0.8')), '10.0.0.8',
));
t('XFF 带端口', () => assert.strictEqual(
    core.resolveClientIp(req('203.0.113.7, 106.52.239.50:443')), '106.52.239.50',
));

/* ---------------- 冷却分档（高等级：固定） ---------------- */
t('LV1 → 30 秒', () => assert.strictEqual(core.cooldownSeconds(1, 0, CFG24), 30));
t('LV2 → 10 秒', () => assert.strictEqual(core.cooldownSeconds(2, 0, CFG24), 10));
t('LV4 → 10 秒', () => assert.strictEqual(core.cooldownSeconds(4, 0, CFG24), 10));
t('LV5 → 5 秒', () => assert.strictEqual(core.cooldownSeconds(5, 0, CFG24), 5));
t('LV7 → 5 秒', () => assert.strictEqual(core.cooldownSeconds(7, 0, CFG24), 5));
t('LV8 → 1 秒', () => assert.strictEqual(core.cooldownSeconds(8, 0, CFG24), 1));
t('LV10 → 1 秒', () => assert.strictEqual(core.cooldownSeconds(10, 0, CFG24), 1));
t('高等级档不受发帖次数影响', () => assert.strictEqual(
    core.cooldownSeconds(8, 99, CFG24), core.cooldownSeconds(8, 0, CFG24),
));

/* ---------------- 灰色档：阶梯 5~10 分钟 ---------------- */
t('灰 LV0 第 1 次 → 5 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 0, CFG24), 300));
t('灰 LV0 第 2 次 → 5 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 1, CFG24), 300));
t('灰 LV0 第 3 次 → 6 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 2, CFG24), 360));
t('灰 LV0 第 4 次 → 7 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 3, CFG24), 420));
t('灰 LV0 第 5 次 → 8 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 4, CFG24), 480));
t('灰 LV0 第 6 次 → 9 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 5, CFG24), 540));
t('灰 LV0 第 7 次 → 10 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 6, CFG24), 600));
t('灰 LV0 第 20 次 → 仍封顶 10 分钟', () => assert.strictEqual(core.cooldownSeconds(0, 20, CFG24), 600));
t('灰 LV0 次数异常值按 0 处理', () => assert.strictEqual(core.cooldownSeconds(0, undefined, CFG24), 300));
t('灰档上限 = 600', () => assert.strictEqual(core.greyMaxSeconds(CFG24), 600));

/* ---------------- 阶梯参数可配置 ---------------- */
const CFG_CUSTOM = {
    ipv4Prefix: 24,
    ipv6Prefix: 64,
    greyCooldown: {
        base: 120, max: 300, step: 30, freeCount: 1,
    },
};
t('自定义灰档：第 1 次 120s', () => assert.strictEqual(core.cooldownSeconds(0, 0, CFG_CUSTOM), 120));
t('自定义灰档：第 2 次 150s', () => assert.strictEqual(core.cooldownSeconds(0, 1, CFG_CUSTOM), 150));
t('自定义灰档：封顶 300s', () => assert.strictEqual(core.cooldownSeconds(0, 50, CFG_CUSTOM), 300));

/* ---------------- 文案 ---------------- */
t('humanDuration 30 秒', () => assert.strictEqual(core.humanDuration(30000), '30 秒'));
t('humanDuration 3 分钟', () => assert.strictEqual(core.humanDuration(180000), '3 分钟'));
t('humanDuration 3 分 20 秒', () => assert.strictEqual(core.humanDuration(200000), '3 分 20 秒'));
t('humanDuration 1 小时', () => assert.strictEqual(core.humanDuration(3600000), '1 小时'));
t('humanDuration 1 小时 1 分', () => assert.strictEqual(core.humanDuration(3660000), '1 小时 1 分'));

/* ---------------- 路径判定 ---------------- */
t('路径 /ticket/create', () => assert.strictEqual(core.createPageAction('/ticket/create'), 'ticket'));
t('路径 /ticket/create/', () => assert.strictEqual(core.createPageAction('/ticket/create/'), 'ticket'));
t('路径 /discuss/node/x/create', () => assert.strictEqual(
    core.createPageAction('/discuss/node/%E6%8A%80%E6%9C%AF%E9%97%AE%E9%A2%98/create'), 'discuss',
));
t('路径 /d/system/ticket/create', () => assert.strictEqual(core.createPageAction('/d/system/ticket/create'), 'ticket'));
t('路径 /discuss 不算', () => assert.strictEqual(core.createPageAction('/discuss'), ''));
t('路径 /ticket 不算', () => assert.strictEqual(core.createPageAction('/ticket'), ''));
t('路径 /discuss/abc/create 不算（少一段）', () => assert.strictEqual(core.createPageAction('/discuss/abc/create'), ''));
t('路径 /ticket/create/x 不算', () => assert.strictEqual(core.createPageAction('/ticket/create/x'), ''));

/* ---------------- 输出 ---------------- */
console.log(`\n通过 ${pass} 项，失败 ${failures.length} 项`);
if (failures.length) {
    for (const f of failures) console.log('  ✗', f);
    process.exit(1);
}
console.log('全部通过 ✓');
