# MoMo 软件套餐与权益验证

按[隔离验证规范](README.md)使用一次性 PostgreSQL、合成账号和邮件箱。运营入口、API、权限变更命令和权益投影均走生产实现。

```sh
pnpm platform:check
pnpm console:check
pnpm --filter @momo/platform exec node --experimental-strip-types --test \
  test/platform-operator.test.ts test/software-plan-storage.test.ts test/software-plans.test.ts
```

软件套餐的迁移为 `0014_software_plans.sql`，运营者由 `0015_platform_operators.sql` 单独管理。命令读取显式的私有数据库连接文件，不使用 `.env` 或默认数据库。测试确认并发发放运营权限只记录一次实际变更；撤销后原会话无法使用运营接口；工作区发放、替换、撤销与精确重试按同一权益来源执行。当前成员用组织成员表计数。套餐版本保持不可变，工作区退役后原授权历史标为撤销。直接发放的授权来源独立，仍然生效的配置不会因套餐被替换而丢失。

若提供[已验收的本地 New API 管理扩展二进制](momo-gateway-management.md)，同一测试套件增加真实结算场景：

```sh
MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY=/absolute/path/to/new-api-fixture \
  pnpm --filter @momo/platform exec node --experimental-strip-types --test \
  test/platform-operator.test.ts test/software-plan-storage.test.ts test/software-plans.test.ts
```

该场景在隔离网关创建独立钱包和模型密钥，调用合成模型后读取实际扣费记录。发布套餐、发放、重试和撤销每一步后，读回的钱包额度、密钥和用量均与操作前完全相同。随后再次调用模型能完成扣费。夹具先等该请求对应的消费记录可见，再读钱包和密钥，检查新用量与钱包变化相符。套餐不会自行创建模型分配或密钥；有资格使用受管模型时仍需独立分配、有效凭据和网关计费。

用生产构建检查端到端浏览器体验：

```sh
pnpm console:build
node --experimental-strip-types scripts/platform-console/fixture.ts --software-plans
```

另一个终端使用启动器打印的 `fixture.json`，可用 `OMB_VERIFY_PLAYWRIGHT` 和 `OMB_VERIFY_BROWSER_CHROME` 指定本机工具路径：

```sh
node scripts/platform-console/software-plans-browser-qa.mjs /absolute/path/to/fixture.json
```

| 场景 | 通过结果 |
| --- | --- |
| 运营者与普通组织所有者 | 三个隔离浏览器上下文通过邮件验证码登录。只有运营者能看到「软件套餐」入口，普通所有者直达页面和 API 均为 403。 |
| 套餐与租户 | 运营者发布套餐的具体版本并从指定组织选择工作区。工作区所有者看到自己组织的能力、有效期和当前成员数；另一组织无权读取，即使知道标识。租户历史不显示运营者 ID。 |
| 平台组织深链接 | 单一有效组织 ID 会加载该组织的工作区清单，授权仍须选择工作区。重复的查询参数不会选中组织。 |
| 请求提交后丢失响应 | 浏览器第一次发放已在平台提交，客户端只见网络失败。刷新页面后使用原请求标识和原参数重试，取回既有结果，平台仍只记录一条发放。 |
| 撤销 | 确认弹窗展示具体工作区和套餐版本。撤销后重新查看租户页，权益消失且历史显示已撤销。 |
| 并发版本冲突 | 并发发布使旧基准失效，页面保留用户草稿并停用提交。用户明确选取新基准后，原草稿才可发布为下一版。 |
| 布局与退出 | 1440 × 1000 和 390 × 844 通过，无页面横向溢出或未捕获的浏览器错误。退出后清除浏览器会话中保存的请求。 |

2026 年 11 月 22 日本机：CLI、迁移、HTTP 与真实隔离网关用例共 **7/7** 通过；生产 Nuxt 浏览器用例 **8/8** 通过。测试仅使用自己的临时数据库、网关、邮箱和浏览器上下文，退出后关闭相应进程。浏览器报告与截图写入启动器的 `evidence` 目录。

该记录验证 W6 软件权益及运营权限，不覆盖 Fleet 实机部署、支付渠道、软件订阅或生产环境切换。
