# MoMo 工作区用量读取验证

控制台报表从当前绑定的运行端读取原始用量账本。平台不保存租户账本、不代扣模型额度，也不把运行时售价估算当作 New API 的已结算金额。

平台账号的每次读取会生成 15 秒、单用途、一次性的读取票据。运行端以已有运行凭据向固定平台 HTTPS 地址兑换；兑换和返回报表前都重新检查原账号会话、组织权限、工作区状态及当前绑定。数据库只保存票据摘要。普通登录 Cookie、安装凭据和模型凭据不能兑换票据。

生产平台需开启 `MOMO_PLATFORM_RUNTIME_SNAPSHOTS=1` 并配置独立运行密钥；`MOMO_PLATFORM_RUNTIME_PROBE_SUFFIX` 指定专用于运行实例的域名后缀，`MOMO_PLATFORM_RUNTIME_PROBE_PORTS` 指定 HTTPS 端口（默认 443）。未配置读取目标策略时，控制台用量接口返回不可用。目标只取已登记的绑定 origin；发送前检查全部 DNS 结果并固定选定地址，保留原 TLS 主机名校验，不跟随重定向、不发送 Cookie、不自动重试。部署网络还应禁止平台读取服务向私有、保留和链路本地地址出站。测试中的定向传输只在代码内接受明确列出的临时运行实例。

共享控制台域名的部署需要将以下精确机器接口转发到平台，并保持其凭据检查、无 Cookie/Origin 约束及请求大小限制：

- `GET /api/platform/v1/runtime/self`
- `POST /api/platform/v1/runtime/self/applied`
- `POST /api/platform/v1/runtime/self/console-probes/redeem`

`POST /api/internal/momo/workspace-console` 仅位于已绑定运行实例，不能由控制台代理。运行端要求当前未过期的运行配置、固定 Host，正文不超过 4 KiB，整个请求最长 8 秒，最多同时处理 4 个请求。

报表按 UTC 月读取最近 12 个月。读取前清空同一数据目录的待写队列，固定月文件身份和字节边界，并拒绝符号链接、文件替换、缩短、损坏和不完整行。单次最多扫描 32 MiB、100,000 条、2 秒，单行最多 128 KiB。报表最多 5,000 组，最多同时扫描 2 次；保留最多 4 份五分钟快照。读取超限返回 422，不返回部分报表；快照过期返回 410。

报表只含日期、驱动、模型、Token 及费用汇总，排除人员、Bot、会话、追踪和消息字段。金额用十进制整数系数计算并以字符串传输；已报告成本、估算成本、未知成本、售价估算分别保留。CSV 使用固定字段、公式防护和固定下载名；非 USD 的售价不会填入兼容的 `billable_usd` 列。分页和 CSV 使用同一冻结快照，重新读取才按当前已应用价格重算。

所有命令仅启动临时 HOME、临时账本、独立 PostgreSQL、合成账号和本地 TLS 端点：

```sh
pnpm --filter @momo/platform exec node --experimental-strip-types --test --test-concurrency=1 test/runtime-probe-transport.test.ts test/workspace-runtime-probe.test.ts test/workspace-usage.test.ts
pnpm exec vitest run server/platform/workspace-console-probe.test.ts server/platform/workspace-usage-report.test.ts server/prices.test.ts server/usage-ledger.test.ts server/usage-ledger-api.test.ts
pnpm exec vitest run --disableConsoleIntercept server/platform/runtime-settings.e2e.test.ts
```

2026-11-22：运行端报表 25 项、票据处理 5 项通过；原价格与账本相关回归 27 项通过。平台兑换、HTTP 报表及定向 TLS 传输各 3 组通过。限流测试中的两个 `clock_timestamp()` 相差微秒会违反夹具 TTL 约束，已改为同一语句时间并通过重跑。扩展后的运行配置整机测试通过：实际假引擎产生的账本经一次性兑换读取，CNY 售价估算与 CSV 相符；浏览器凭据拒绝、失联后读取关闭，临时目录已清理。控制台浏览器和独立复核继续验收，不能据此宣称全部工作区功能完成。

## HTTP caller cancellation (2026-11-22)

The platform now ties the request signal to an unfinished HTTP response
connection. A disconnected CSV caller aborts the pending runtime read rather
than waiting for the eight-second deadline. A real loopback HTTP regression
first failed before this change, then passed; the frozen report can still be
retried. Ten platform probe/usage/CSV tests passed, including cleanup of their
owned listeners and databases. Cancellation across the separate Nitro proxy
hop still requires the console fixture's evidence.

## Nuxt 实页及 CSV 复核（2026-11-23）

本轮从当前控制台、共享协议源码建立私有 Nuxt production 构建，使用独立 PostgreSQL、临时 HOME、合成 OTP 账号和两个真实运行端；未运行共享构建，也未连接日常应用。候选全部源码散列在验收结束时仍与工作区一致。完整结果及可重放脚本见 [E5/A08 专项记录](../../.superpowers/sdd/2026-11-21-momo-migration-release/task-e5-a08-nuxt-report-2026-11-23.md)。

- 真实设置表单保存价格并等待运行端确认后，页面与分页依次验证 `driver/model → model → default`：整月售价为 `51.05 → 57.8 → 69.3 USD`，其中指定模型为 `4.85 → 11.6 → 23.1 USD`。缓存输入按独立费率折算。三种报价下渠道报告成本始终 `0.25 USD`、估算成本 `0.125 USD`、已知合计 `0.375 USD`。
- CNY 报价、显式零费率、缺价分开显示：售价合计 `2.5 CNY`，零价行为 `0`，缺价行为 `—`，未知售价调用 `50`。成员的 JSON/CSV 均返回 403，其他组织均返回 404；另一个运行端只返回自己的数据。
- 浏览器实际下载 USD、CNY 两份 52 行 CSV，分别为 4,817、4,699 字节，与服务端声明一致；17 个固定字段、同一快照时间、公式前缀、隐私字段排除均通过。CNY 的 `billable_usd` 全为空。运行账本新增后，原快照 CSV 保持 52 行。浏览器注入截断正文及 410 的负例均不产生下载。
- 1440×1000、390×844 的明暗主题页面有有效内容、可聚焦的表格和受控横向滚动，无框架覆盖层及意外浏览器错误。现有报表/价格回归 28 项与控制台读取回归 3 项通过。

最终夹具的四个进程均退出，六个已记录监听关闭，临时 HOME 删除，独立 PostgreSQL 容器按完整 ID 确认不存在；前两次准备夹具也已逐项清理。证据保存在 `.superpowers/sdd/2026-11-21-momo-migration-release/E5-A08-nuxt-report-2026-11-23/`。

该记录覆盖本地隔离 Nuxt 页面与运行时报表估算，不证明真实渠道结算、生产部署、macOS 系统凭据存储或整个替代方案完成。跨 Nitro 的连接取消未在这轮重新验收。真实下载使用一个空白前缀 `=` 公式样例；单测另含 Tab、Unicode 引号及缓存上限，其他公式起始字符未逐项实测。

## 跨 Nitro 的 CSV 取消（2026-11-23）

用先前已绑定源码的私有 Nuxt production 产物重跑。脚本逐项校验构建的 539 项清单及软链接，将产物复制到独立临时目录后启动；测试通过真实 Nitro、真实平台、独立 PostgreSQL 和挂起请求的合成运行端。平台默认单测不需要 Nuxt 预构建。保留原候选及构建清单、使用本机 Docker 和缓存的 `postgres:16-alpine` 时，可从仓库根目录重放：

```sh
node apps/platform/test/run-workspace-usage-nitro.mjs /absolute/new-evidence-directory
```

主动断开前，确认请求已到达运行端。未断开的对照请求在挂起 250 毫秒后，仍能正常完成。断开请求未发送响应头，运行端响应和 TCP 连接均在约 3.5 毫秒后关闭，低于测试的 2 秒上限。加入一行合成账本后，原快照下载仍返回 200，与对照 CSV 的 347 字节完全一致；新快照才从 1 行增至 2 行。定向端到端测试 1/1、原平台用量用例 5/5、平台类型检查及定向 lint 通过。

前后两次产物清单摘要一致。Nitro 和平台夹具进程已退出，五个回环端口拒绝连接，按完整 ID 确认 PostgreSQL 容器已删除，临时目录已清理。[运行证据](../../.superpowers/sdd/2026-11-21-momo-migration-release/E5-A08-cross-nitro-csv-final-2026-11-23/report.json)包含产物、源码、计时、CSV 摘要和清理记录。[跨服务汇总收据](evidence/momo-release-2026-11-23/isolated-workflows.json)另外记录构建与 CSV 摘要。本轮证明本机两跳在响应头发送前的取消和重试；未覆盖生产反向代理、真实运行进程终止账本扫描、传输部分正文后的断开或生产延迟。

## CSV body interruption (2026-11-23)

正文部分传输后的本地断开与冻结快照重试已补验，并通过[独立复核](../../.superpowers/sdd/2026-11-23-momo-operator-current-review/csv-actual-supplement-review.md)，复核摘要 `5632ef2571057253831030c097999a4961dea092fe1cb2d8d60df0eaac3776ed`。[实际报告](../../.superpowers/sdd/2026-11-23-momo-csv-body-resume/report.md)、[原始结果](../../.superpowers/sdd/2026-11-23-momo-csv-body-resume/run02/report.json)及[证据清单](../../.superpowers/sdd/2026-11-23-momo-csv-body-resume/evidence-manifest.json)保留操作、散列和清理。

本轮复用当前运营验收的私有 Nuxt 产物，固定5,122项源码、541个产物文件和9个内部相对链接，前后未变；没有重新构建或改产品代码。私有 Nitro 启动包装器只为明确指定的一次CSV响应加入传输替身：真实200响应使用原 `ServerResponse.write` 发送原正文前96字节，暂扣剩余正文及end，等待客户端断开，最多两秒；其他响应走原实现。运行端报表在此前已经返回，不能用本轮证明取消活动中的账本扫描。

- 真实HTTP客户端收到200和原347字节正文的前96字节后断开；记录为incomplete／aborted且无end。Nitro已发送响应头，原正文为347字节，关闭时 `writableFinished=false`，约0.866毫秒后socket关闭；没有触发finish或夹具期限。347来自报表专用声明头与原正文，未断言存在Content-Length。
- 中断不改变一行账本；显式追加才增至两行。同一快照重试仍为原347字节，SHA-256 `9c17e6845d0d97881379f63e001628cb51fdcd6038c735749d47db047ad0d584`，新报表才见两行。重试及拒绝读取期间账本散列保持。
- 普通组织成员即使显式授予工作区admin，JSON／CSV仍403；另一组织owner为404，拒绝读取不增加运行端调用。第一次夹具因漏加显式工作区成员而返回404的失败与最小夹具修正均保留，未改产品权限。

单项实际测试通过。精确数据库容器、平台与Nitro进程、五个回环端口及临时目录均已确认清理。保留冻结清单与缓存PostgreSQL镜像后可写入新目录复现：

```sh
node /Users/zizimutou/Protect/MoMo-bot/.superpowers/sdd/2026-11-23-momo-csv-body-resume/run.mjs /absolute/new-evidence-directory
```

本项仅验收上述有明确传输替身的本地HTTP中断和重试。浏览器下载恢复、生产代理、任意延迟、所有运行模式及最终A08仍开放；此前52行／17列页面验收保留在其原候选，不迁移到本轮产物。
