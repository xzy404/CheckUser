/* hydro-checkuser 前端：Cloudflare 风格人机验证 + 冷却倒计时
 * 只在 /ticket/create 与 /discuss/<type>/<name>/create 注入。
 * 服务端才是真正的闸门，这里只负责体验。 */
(function () {
    'use strict';

    var CFG = window.__checkuserCfg || {};
    var MIN_WAIT = Number(CFG.minWait) || 3000;

    function sitePath(p) {
        var s = String(p || '/').split('?')[0].split('#')[0];
        s = s.replace(/^\/d\/[^/]+(?=\/|$)/, '');
        if (!s) s = '/';
        if (s.length > 1) s = s.replace(/\/+$/, '');
        return s;
    }

    var path = sitePath(location.pathname);
    var ACTION = null;
    if (/^\/ticket\/create$/.test(path)) ACTION = 'ticket';
    else if (/^\/discuss\/[^/]+\/[^/]+\/create$/.test(path)) ACTION = 'discuss';
    if (!ACTION) return;

    function fmtLeft(ms) {
        var total = Math.max(0, Math.ceil(ms / 1000));
        if (total < 60) return total + ' 秒';
        var m = Math.floor(total / 60);
        var s = total % 60;
        if (m < 60) return s ? m + ' 分 ' + s + ' 秒' : m + ' 分钟';
        var h = Math.floor(m / 60);
        var rm = m % 60;
        return rm ? h + ' 小时 ' + rm + ' 分' : h + ' 小时';
    }

    function findTarget() {
        var forms = document.querySelectorAll('form');
        var i;
        for (i = 0; i < forms.length; i++) {
            var b = forms[i].querySelector('button[type="submit"], input[type="submit"]');
            if (b && forms[i].querySelector('textarea')) return { form: forms[i], btn: b };
        }
        for (i = 0; i < forms.length; i++) {
            var b2 = forms[i].querySelector('button[type="submit"], input[type="submit"]');
            if (b2) return { form: forms[i], btn: b2 };
        }
        return null;
    }

    function build() {
        var target = findTarget();
        if (!target) return;

        var form = target.form;
        var btn = target.btn;
        var state = 'idle';
        var token = '';
        var timer = null;
        var cooldownEnd = 0;
        var cooldownTimer = null;
        var cooldownReason = '冷却时长按当前 IP 段内登录过的账号的最高等级计算。';

        var hidden = document.createElement('input');
        hidden.type = 'hidden';
        hidden.name = 'checkuser_token';
        hidden.value = '';
        form.appendChild(hidden);

        var wrap = document.createElement('div');
        wrap.className = 'cu-verify';
        wrap.setAttribute('role', 'checkbox');
        wrap.setAttribute('aria-checked', 'false');
        wrap.setAttribute('tabindex', '0');
        wrap.innerHTML = '<span class="cu-verify__box">'
            + '<span class="cu-verify__spinner"></span>'
            + '<svg class="cu-verify__tick" viewBox="0 0 24 24" aria-hidden="true">'
            + '<path d="M4 12.5l5.2 5.2L20 6.6" fill="none" stroke="currentColor" stroke-width="3"'
            + ' stroke-linecap="round" stroke-linejoin="round"/></svg>'
            + '<svg class="cu-verify__cross" viewBox="0 0 24 24" aria-hidden="true">'
            + '<path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="3"'
            + ' stroke-linecap="round"/></svg>'
            + '</span>'
            + '<span class="cu-verify__text">'
            + '<span class="cu-verify__title">验证您是真人</span>'
            + '<span class="cu-verify__sub">点击方框完成验证</span>'
            + '</span>';

        // 放在提交按钮左侧
        btn.parentNode.insertBefore(wrap, btn);

        var banner = document.createElement('div');
        banner.className = 'cu-cooldown';
        banner.style.display = 'none';
        var row = btn.closest('.row') || btn.parentNode;
        row.parentNode.insertBefore(banner, row);

        var titleEl = wrap.querySelector('.cu-verify__title');
        var subEl = wrap.querySelector('.cu-verify__sub');

        function render() {
            wrap.classList.toggle('is-verifying', state === 'verifying');
            wrap.classList.toggle('is-done', state === 'done');
            wrap.classList.toggle('is-error', state === 'error');
            wrap.setAttribute('aria-checked', state === 'done' ? 'true' : 'false');
            if (state === 'idle') {
                titleEl.textContent = '验证您是真人';
                subEl.textContent = '点击方框完成验证';
            } else if (state === 'verifying') {
                titleEl.textContent = '正在验证…';
                subEl.textContent = '请稍候，约 ' + Math.round(MIN_WAIT / 1000) + ' 秒';
            } else if (state === 'done') {
                titleEl.textContent = '验证通过';
                subEl.textContent = '可以提交了';
            } else {
                titleEl.textContent = '验证失败';
                subEl.textContent = '点击方框重试';
            }
        }

        function shake() {
            wrap.classList.remove('cu-shake');
            // 触发重排，让动画能重播
            void wrap.offsetWidth;
            wrap.classList.add('cu-shake');
            setTimeout(function () { wrap.classList.remove('cu-shake'); }, 500);
        }

        function start() {
            if (state === 'verifying' || state === 'done') return;
            state = 'verifying';
            render();
            var startedAt = Date.now();
            var url = '/checkuser/challenge?action=' + encodeURIComponent(ACTION);
            fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
                .then(function (r) {
                    if (!r.ok) throw new Error('http ' + r.status);
                    return r.json();
                })
                .then(function (d) {
                    if (!d || !d.token) throw new Error('bad payload');
                    // 用「本地收到响应后再等 minWait」来算，避免依赖客户端时钟
                    var wait = Math.max(0, (Number(d.minWait) || MIN_WAIT) + 400 - (Date.now() - startedAt));
                    timer = setTimeout(function () {
                        timer = null;
                        token = d.token;
                        hidden.value = token;
                        state = 'done';
                        render();
                    }, wait);
                })
                .catch(function () {
                    state = 'error';
                    render();
                });
        }

        wrap.addEventListener('click', function (e) {
            e.preventDefault();
            if (state === 'done') return;
            if (state === 'verifying') { shake(); return; }
            start();
        });
        wrap.addEventListener('keydown', function (e) {
            if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault();
                wrap.click();
            }
        });

        /* ---- 提交拦截 ---- */
        form.addEventListener('submit', function (e) {
            if (e.defaultPrevented) return;
            if (state === 'done' && token) return;
            e.preventDefault();
            shake();
            wrap.scrollIntoView({ block: 'center', behavior: 'smooth' });
            if (state !== 'verifying' && state !== 'done') start();
        });

        // Ctrl+Enter 由编辑器直接提交，可能绕过 submit 事件 —— 在捕获阶段先拦一道
        document.addEventListener('keydown', function (e) {
            if (!(e.ctrlKey || e.metaKey) || e.key !== 'Enter') return;
            if (state === 'done' && token) return;
            e.preventDefault();
            e.stopPropagation();
            shake();
            if (state !== 'verifying' && state !== 'done') start();
        }, true);

        /* ---- 冷却倒计时 ---- */
        function setBtnDisabled(off) {
            if (!btn) return;
            btn.disabled = !!off;
            btn.classList.toggle('cu-btn-disabled', !!off);
        }

        function tickCooldown() {
            var left = cooldownEnd - Date.now();
            if (left <= 0) {
                banner.style.display = 'none';
                setBtnDisabled(false);
                cooldownTimer = null;
                return;
            }
            banner.style.display = 'block';
            banner.innerHTML = '距上次发帖的冷却还没结束，还需等待 <b>' + fmtLeft(left)
                + '</b>。' + cooldownReason;
            setBtnDisabled(true);
            cooldownTimer = setTimeout(tickCooldown, 500);
        }

        function loadStatus() {
            fetch('/checkuser/status?action=' + encodeURIComponent(ACTION), {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' },
            })
                .then(function (r) { return r.ok ? r.json() : null; })
                .then(function (d) {
                    if (!d) return;
                    if (d.levelName === '灰') {
                        // 灰色档是阶梯冷却，说明一下为什么不是固定时长
                        cooldownReason = '灰色等级按近期的发帖次数递增，发得越频繁等得越久（最长 '
                            + fmtLeft(Number(d.greyMaxMs) || 600000) + '）。';
                    } else if (d.levelName) {
                        cooldownReason = '冷却时长按当前 IP 段内登录过的账号的最高等级（'
                            + d.levelName + '）计算。';
                    }
                    if (!d.cooldownLeftMs) return;
                    cooldownEnd = Date.now() + Number(d.cooldownLeftMs);
                    if (!cooldownTimer) tickCooldown();
                })
                .catch(function () { /* 状态拿不到就算了，服务端仍然会拦 */ });
        }

        render();
        loadStatus();

        window.addEventListener('beforeunload', function () {
            if (timer) clearTimeout(timer);
            if (cooldownTimer) clearTimeout(cooldownTimer);
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', build);
    } else {
        build();
    }
})();
