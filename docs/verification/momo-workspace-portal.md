# MoMo 工作区成员与 Slack 管理验证

使用隔离 PostgreSQL、合成账号、内存邮件箱和回环网络。夹具通过生产 Nuxt 控制台和 MoMo 平台完成账号登录、工作区连接审核、授权兑换、Slack 申请、运营配置和组织成员撤销。工作区和外部管理入口使用临时 HTTPS 夹具。夹具中的工作区只对一个预置 Bot 返回编辑权限，外部管理入口主动要求重新登录。

```sh
pnpm console:build
node --experimental-strip-types scripts/platform-console/fixture.ts --workspace-portal
```

在另一个终端，使用启动器打印的 `evidence` 目录中的 `fixture.json`。测试需要 Playwright 和 Chromium；可用 `OMB_VERIFY_PLAYWRIGHT` 和 `OMB_VERIFY_BROWSER_CHROME` 指定已安装的工具路径。

```sh
node scripts/platform-console/workspace-portal-browser-qa.mjs /absolute/path/to/fixture.json
```

| 场景 | 通过条件 |
| --- | --- |
| 成员入口 | 邮箱验证码登录后回到旧入口；平台确认授权后才打开成员列表。重复查询参数会被拒绝。 |
| 组织与工作区权限 | 将 People 或 Slack 链接发给其他组织的账号不会暴露成员数据。未获得工作区角色的组织所有者无法进入 Slack 管理。 |
| Slack 工作区登录 | 只有已有工作区角色的账号看到单独登录入口。审批和兑换走平台生产实现。对当前会话允许的 Bot，未申请配置时没有外部入口。 |
| Slack 配置 | 工作区管理员发出申请，运营人员从预先批准的名单中选择外部入口。成员再次读取状态，主动点击后进入目标；目标只收到作用域标识，并要求自己的登录。 |
| 撤销 | 组织所有者通过平台移除成员。成员重新读取时，工作区成员列表与 Slack 入口均不可访问。 |

独立 HTTP 测试还验证分离源的固定跳转、同账号的新旧会话隔离、回包前撤销、管理目标删除与绑定变更。运行端单测检查 Bot 权限和精确授权，控制台代理拒绝非规范路径、Bearer 凭据和超出限制的请求。

```sh
pnpm platform:check
pnpm console:check
pnpm --filter @momo/platform exec node --experimental-strip-types --test --test-concurrency=1 \
  test/workspace-portal-links.test.ts test/workspace-slack.test.ts test/workspace-slack-config.test.ts
pnpm exec vitest run server/platform/workspace-slack-access.test.ts server/platform/workspace-console-probe.test.ts server/hosted-slack.test.ts
pnpm --filter @momo/console test:proxy
```

2026 年 11 月 22 日：隔离浏览器 5 组、平台 HTTP/配置 4 项和生产控制台代理 18 项通过。浏览器结果保存在 `workspace-portal-browser-qa.json`，并附有手机视口的 Slack 页面截图。结束启动器后，临时数据库、运行端和外部管理夹具均会关闭。

此验证覆盖门户与平台协作。尚需在真实托管工作区对多租户 Bot 权限、运行端会话撤销、外部管理服务的独立授权和部署入口做整体验收。浏览器夹具不启用生产托管权限，也不接入真实 Slack。

## 平台工作区成员管理

2026-11-23 新增平台显式成员管理。组织所有者和管理员可添加已有组织成员、调整工作区角色或移除授权；只有工作区管理员身份的组织成员仍只读。平台操作使用当前账号、Origin、事务内权限复核、预期角色比较和持久请求回执；最后一位显式管理员不可移除。降权或移除沿用 C1 授权与 handoff 撤销，回执只表示历史平台操作，不表示主机配置已经同步。

生产 Nuxt 页面在发送前保存精确操作标识，响应不明时刷新仍能重试同一操作。收到历史回执后重新读取当前列表，后续角色变更不会被旧操作覆盖。权限拒绝会刷新账号权限；无法确认时管理控件保持禁用。添加候选会逐页排除已有工作区成员。

```sh
pnpm --filter @momo/console build
node --experimental-strip-types --test apps/platform/test/workspace-member-mutations.test.ts
node --experimental-strip-types --test apps/console/test/workspace-member-intent.test.ts apps/console/test/workspace-member-proxy.test.ts
MOMO_MEMBER_CONSOLE_EVIDENCE=/absolute/new-evidence-directory \
  node --experimental-strip-types --test scripts/platform-console/workspace-member-browser.node-test.mjs
```

浏览器命令要求事先创建空的证据目录，并使用已有 Playwright／Chromium。可通过上文两个 `OMB_VERIFY_*` 环境变量指定位置；脚本自行启动和清理独立 PostgreSQL、邮件箱、平台、Nuxt 与浏览器。没有使用日常应用数据。

最终浏览器候选树为 `495d6004ab1b39a45b3b348f7ff93a981a28418895ec6278aa80fd921f1bab1c`，同轮实测添加／提升／移除、提交后丢响应再刷新重试、保留后续新角色、跨租户拒绝、末位管理员冲突、真实组织降权后只读，以及超过50名成员的分页排重。1440px 明色与390px 暗色截图、数据库结果和精确清理记录在[执行证据](../../.superpowers/sdd/2026-11-23-momo-workspace-member-console/verification.json)。[后端复核](../../.superpowers/sdd/2026-11-23-momo-workspace-member-mutations/independent-review.md)与[控制台复核](../../.superpowers/sdd/2026-11-23-momo-workspace-member-console/independent-review.md)均接受限定范围。存储不可用、权限读取故障和 scope 取消经过源码审查，未逐项浏览器驱动。

本轮不证明本地 allow-list 同步、真实 Fleet 或托管会话组合，不改变 C2 审核未通过和生产托管关闭的状态。
