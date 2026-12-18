# hydro-checkuser

Hydro 反滥用插件：**讨论区 / 工单发帖冷却** + **Cloudflare 风格人机验证** + **注册频率限制**。

面向的是「同一个 IP 段批量注册小号刷工单 / 刷讨论」这种滥用方式，所以所有计数都按
**IP 段** 记账，不按 uid、不按 cookie —— 换号、开无痕、清 cookie 都绕不过去。

---

## 一、规则

### 1. 人机验证（新建工单 / 新建讨论）

提交按钮**左侧**会出现一个 Cloudflare 风格的复选框：

- 点击后转圈，服务端强制「challenge 签发 → 提交」≥ `verifyMinSeconds` 秒（默认 3）；
- token **一次性**、绑定 `uid + IP 段 + 动作`，跨账号、跨动作、重放都用不了；
- 冷却中时，按钮上方会出现橙色倒计时提示，提交按钮被禁用。

### 2. 发帖冷却

发布成功后，按「**当前 IP 段内登录过的所有账号中的最高等级**」决定冷却时长：

| 该段内最高等级 | 用户名颜色 | 冷却 |
|---|---|---|
| LV 8 ~ 10 | 红 | 1 秒 |
| LV 5 ~ 7 | 橙 | 5 秒 |
| LV 2 ~ 4 | 绿 | 10 秒 |
| LV 1 | 蓝 | 30 秒 |
| LV 0（灰） | 灰 | **阶梯 5 ~ 10 分钟**（见下） |

**灰色档的阶梯冷却**：统计该 IP 段在 `escalateWindowHours`（默认 24 小时）内已经发过几次帖，
前 `freeCount`（默认 2）次都是 `base`（5 分钟），之后每多一次加 `step`（默认 60 秒），
封顶 `max`（10 分钟）：

| 窗口期内第几次发帖 | 1 | 2 | 3 | 4 | 5 | 6 | 7+ |
|---|---|---|---|---|---|---|---|
| 冷却 | 5min | 5min | 6min | 7min | 8min | 9min | 10min |

- 等级取自 `domain.user.level`，与 `hydro-lv` 显示的颜色是同一份数据。
- 「登录过的所有账号」取自 `user.ip` 数组（注册 IP + 每次登录 IP），是服务端权威记录。
- **新建与回复共用同一个冷却桶**：同一 IP 段内两次「发帖动作」之间必须满足冷却。
  受管动作：新建工单、新建讨论、工单回复、讨论回复、楼中楼回复。
- 发布失败（标题为空、权限不足等）会**回滚冷却**，同时把这次的时间戳从发帖记录里抽掉，
  不会让人白等，也不会把灰色档的阶梯计数白白推高一档。

### 3. 注册限制

同一个 IP 段，`registerWindowDays`（默认 1）天内只允许注册 **1 个**账号。

---

## 二、IP 段怎么算

| 类型 | 默认粒度 | 例子 |
|---|---|---|
| IPv4 | `/24` | `1.2.3.4` → `1.2.3.0/24` |
| IPv6 | `/64` | `2409:8a55:d90:a1f1:xxxx:...` → `2409:8a55:d90:a1f1::/64` |

改 `config.json` 里的 `ipv4Prefix` / `ipv6Prefix` 即可调整（改完要重启）。

> **IPv6 必须按段**：运营商普遍开启隐私地址，同一台设备的 IPv6 后缀几乎每次都在变，
> 按单个地址算等于没限制。本站实测：两个小号来自同一个 `/64` 的不同后缀。

> **IPv4 `/24` 的代价**：同一小区 / 学校 / 运营商 NAT 的用户会被算成「同一个人」。
> 如果发现误伤，把 `ipv4Prefix` 调成 `32`（按单个 IP）。

---

## 三、真实 IP 是怎么取的（重要）

**不能用 `request.ip`。** 本站走 Cloudflare，Hydro 的 `request.ip` 是
`X-Forwarded-For.split(',')[0]`，而客户端可以自带一个伪造的 XFF —— Cloudflare 会把
真实 IP **追加在链尾**，于是 `[0]` 恰好是伪造值。

实测（2026-11-20）：

```bash
curl -H 'X-Forwarded-For: 203.0.113.7' https://oj.xzy404.top/
# data_log 里记下的 ip 就是 203.0.113.7 —— 说明 request.ip 可被伪造
```

所以本插件改为「**从右往左取第一个非 Cloudflare 地址**」：

- 经过 CF：链尾是 CF 追加的真实 IP（Caddy 可能再追加一次），伪造值只能出现在左边 → 右侧可信；
- 直连源站：Caddy 不信任对端，会用对端地址覆盖整个 XFF → 链里只有一个真实 IP；
- 全是 CF 段（异常）时退回最后一个。

Cloudflare 段列表与 `/root/.hydro/Caddyfile` 的 `trusted_proxies` 保持一致，
换 CDN 或改 Caddyfile 时要同步改 `lib/core.js` 里的 `CF_V4` / `CF_V6`。

另外，`user.ip` 里混着大量 2026-11-11 之前记录的 CF 边缘地址（那时 XFF 没配对）。
这些**不能**当客户端 IP 段用，否则会凭空造出一堆「60 个账号共用、等级 8」的假段，
所以建索引时直接跳过了 CF 段。

---

## 四、安装

```bash
# 1) 放插件
#    目录：/home/ubuntu/hydro-addons/checkuser

# 2) 注册
sudo node -e "
const fs=require('fs');const p='/root/.hydro/addon.json';
const l=JSON.parse(fs.readFileSync(p,'utf8'));
const t='/home/ubuntu/hydro-addons/checkuser';
if(!l.includes(t)){fs.copyFileSync(p,p+'.bak');l.push(t);fs.writeFileSync(p,JSON.stringify(l,null,2));}
console.log(l.length+' addons');"

# 3) 重启
sudo pm2 restart hydrooj
```

插件会在 MongoDB 里自动建三个集合（TTL 索引会自己清理）：

| 集合 | 用途 |
|---|---|
| `checkuser.challenge` | 人机验证 token（`expireAt` 上有 TTL 索引） |
| `checkuser.rate` | 每个 IP 段的冷却状态（`_id` 就是段，如 `1.2.3.0/24`） |
| `checkuser.reg` | 每个 IP 段最近一次注册 |

---

## 五、配置

改 `config.json`，然后 `pm2 restart hydrooj`。

```jsonc
{
  "enabled": true,
  "ipv4Prefix": 24,          // IPv4 段位数
  "ipv6Prefix": 64,          // IPv6 段位数
  "verifyMinSeconds": 3,     // 人机验证最短等待秒数（服务端强制）
  "verifyTtlSeconds": 1800,  // token 有效期
  "cooldown": { "red": 1, "orange": 5, "green": 10, "blue": 30 },  // 高等级档：固定秒数
  "greyCooldown": {          // 灰色档：阶梯
    "base": 300,             // 前 freeCount 次
    "max": 600,              // 封顶
    "step": 60,              // 之后每多一次加多少
    "freeCount": 2           // 前几次不打折
  },
  "escalateWindowHours": 24, // 阶梯计数窗口（小时）
  "levelBands": { "red": 8, "orange": 5, "green": 2, "blue": 1 },  // 分档下界，与 hydro-lv 一致
  "limitCreate": true,       // 限制新建
  "limitReply": true,        // 限制回复（与新建共用冷却桶）
  "registerLimitEnabled": true,
  "registerWindowDays": 1,
  "newAccountGreyTier": false, // true = 注册不满 newAccountDays 天一律按灰色档
  "newAccountDays": 3,
  "bypassUids": [],          // 豁免的 uid（例如自己测试用）
  "cacheTtlMs": 60000        // IP段→最高等级 的内存缓存
}
```

---

## 六、目录结构

```
checkuser/
├── index.js              # Hydro 侧：路由、钩子、注入、错误定义
├── config.json           # 配置
├── lib/core.js           # 纯逻辑（不依赖 hydrooj，可单独测试）
│                         #   IP 解析 / IP 段归并 / CF 判定 / 真实 IP 提取 / 冷却分档
├── public/
│   ├── checkuser.js      # 前端：复选框 + 倒计时（只在两个 create 页注入）
│   └── checkuser.css
└── test/run.js           # 单测：node test/run.js
```

---

## 七、自查 / 排查

```bash
# 单测（71 项，覆盖 IP 解析、段归并、CF 判定、XFF 伪造、冷却分档、灰色阶梯、路径判定）
cd /home/ubuntu/hydro-addons/checkuser && node test/run.js

# 当前某个段是否在冷却中（posts 就是阶梯计数用的发帖时间戳）
mongo hydro --quiet --eval 'db["checkuser.rate"].find().pretty()'

# 手工解除某个段的冷却（注意：posts 不会清，阶梯计数仍然保留）
mongo hydro --quiet --eval 'db["checkuser.rate"].deleteOne({_id:"1.2.3.0/24"})'

# 看某个段内都有哪些账号、最高等级（管理员访问 /checkuser/status 会返回 segment 字段）
curl -b cookies.txt 'https://oj.xzy404.top/checkuser/status?action=ticket'
```

常见现象对照：

| 现象 | 原因 |
|---|---|
| 一直提示「冷却 10 分钟」，但用户是红名 | 该账号当前 IP 段没被记录（老账号登录 IP 被记成了 CF 地址），重新登录一次即可；或直接查 `user.ip` |
| 灰名用户第一次就被判 6 分钟以上 | 该 IP 段 24 小时内已经发过 2 次以上（阶梯计数），不是 bug |
| 提示「人机验证已失效」 | token 超过 30 分钟、或已被用过（含上一次提交失败被消费），重新勾选即可 |
| 提交后报「请先完成人机验证」 | 前端脚本没加载（CDN 缓存 / 主题覆盖了 `</body>`），检查 `/checkuser.js` 是否 200 |
| 注册被拦 | 同段 1 天内已有注册；`db["checkuser.reg"].deleteOne({_id:"..."})` 可手工放行 |

---

## 八、已知取舍

1. **人机验证只能提高成本，挡不住真人**。真正的闸门是冷却与注册限制。
2. **IPv4 `/24` 会误伤同小区/同校用户**。这是「防换 IP」与「防误伤」的取舍，可用 `ipv4Prefix` 调。
3. **不带 JS 的客户端无法发帖**（拿不到 token）。本站编辑器本来就依赖 JS，影响可忽略。
4. 冷却按「段」而不是「段 + 用户」记账，所以同一段内的人互相排队 —— 这正是需求要的效果。
5. **等级缓存是全量构建的**：每次过期（默认 60 秒，或有人登录）会把 `user` 集合的
   `ip` 数组整个读一遍，在内存里归并成「段 → 最高等级」。本站 143 个账号 / 2.6 万条 IP
   记录，一次构建约几十毫秒，完全够用。如果哪天账号数涨到几万，需要改成按段懒加载。
6. **老账号首次登录前可能被判成 LV0**：2026-11-11 之前 `user.ip` 记的是 CF 边缘地址，
   所以那些账号的当前真实 IP 段里可能查不到它。守卫里已经用
   `max(段等级, 本人等级)` 兜住了这种情况，重新登录一次也会把真实 IP 补进去。
7. **灰色档的阶梯计数是「段级」的，不区分账号**。同一段内 A 发帖会推高 B 的下一次冷却，
   这是「防同段小号轮换」的本意；代价是宿舍 / 机房这种共用出口的多人会互相影响。
   嫌重就把 `greyCooldown.freeCount` 调大，或把 `step` 调小。
8. **「注册不满 3 天」默认不单独生效**（`newAccountGreyTier: false`）：按站长此前确认的口径，
   档位只看该 IP 段的最高等级。若想「新号一律按灰色档」，把该开关改成 `true` 即可。
