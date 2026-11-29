# MoMo 模型服务价格披露实施计划

> **For agentic workers:** Use `superpowers:executing-plans` to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax. 本文件是实施计划；启动验证、提交或部署按实际执行授权办理。

**目标：** 已登录用户可在模型服务页查看所选钱包可用模型的 New API 当前计费规则、适用范围和观察时间。

**架构：** New API 用现有私有管理监听器按钱包读取一个模型的费率说明。平台重新核验登录权限及原生绑定后，向 Nuxt 交付严格裁剪的 DTO。说明按需请求，不参与扣费，不持久化成第二份价表。

**技术栈：** Go、GORM、原生 `billingexpr` / ratio settings、TypeScript、Zod、Nuxt UI、PostgreSQL 平台、隔离的 SQLite/MySQL/PostgreSQL 网关与生产 Nuxt 浏览器验证。

**规格：** [完整替代方案 §5.5、§6、§7、§8、§13](../specs/2026-11-21-momo-platform-enterprise-replacement-design.md)。网关规则见 `/Users/zizimutou/Protect/MoMo-gateway/AGENTS.md`、`.agents/rules/billing.md`、`pkg/billingexpr/expr.md`；控制台依照 [DESIGN.md](../../../DESIGN.md)，验证先读 [verification README](../../verification/README.md) 和 [网关管理验证](../../verification/momo-gateway-management.md)。

## 全局约束与现有证据

- 授权范围来自 `model/momo_management.go` 的 `momoWalletUser`、`MoMoAllowedModels` 和 `CreateKey`：绑定由可信 `ServiceID + external account` 解析，钱包须为启用的普通用户，模型须为其**确切当前分组**的启用 ability。MoMo 创建的原生 token 不指定 `Group`；`middleware/auth.go` 默认使用钱包用户分组。浏览器没有组、渠道、原生钱包、计费别名或路由选择权。
- `controller/pricing.go:GetPricing` 按可用分组筛选公开目录；`model/pricing.go:GetPricing` 共享约一分钟缓存、汇总渠道元数据/插件、`PricingVersion` 是写在首元素的常量。两者都不能作为本接口的授权、当前有效规则或版本来源。`model/model_pricing_config.go:GetModelPricingSnapshot` 与 `PreviewModelPricingConversion` 是管理员草稿/读 DB 的入口，会读取更广的路由或发布前设置；只复用其中纯函数和规则解析，绝不调用管理端点、遍历全目录，或给 web 端下发管理员的 `PricingValues`。
- `relay/helper/price.go:ModelPriceHelper` 先按 `resolveBillingModelName` 选账本名，再用本进程的 `GetBillingMode`/`GetBillingExpr`、`GetModelPrice`/`GetModelRatio`、原生倍率；`HandleGroupRatio` 优先 `GetGroupGroupRatio(userGroup, usingGroup)` 再回退 `GetGroupRatio(usingGroup)`。只解释 MoMo 钱包默认分组选路。`setting/billing_setting.ResolveTaskBillingExpr`、`DefaultRegistry.Generation`、上游映射等会改变可能的路径；无法核实插件/渠道特例时按动态或未知处理。
- 原生 `pkg/billingexpr` 编译器、AST 和 `UsedVars` 可以证明形状、识别上下文与计量类别，`RunExprWithRequest` 则只计算**给定调用**。Go 当前无通用可公开的价格解释器；原生 React 的 `web/src/features/pricing/lib/tier-expr.ts:tryParseVisualConfig` 属于展示解析，不是计费契约。只补严格识别器，不移植 React 解析，不在 HTTP handler 用假请求/当前时钟运行表达式来猜价，也不在 JS 计算扣款。
- 固定价格行表示已知、已乘**此钱包基准组**倍率的模型费率，而非总价。原生 token 表达式和普通按次金额以 USD 计价；旧倍率只有经原生 `legacyInputPricePerMillion` 转成 USD/百万 token 后才能标注 USD。`QuotaPerUnit` 是原生内部转换因子，余额和实际扣额度都不直接标货币。不同协议、实际用量、上下文、缓存、路由、工具附加费与原生最低额度/舍入都可改变实际账单；未知不显示 `0`，也不推断成本、毛利、售价锁定或预算。
- 工作区「售价估算」归工作区计划；网关已结算消费归 `/usage`；模型套餐是支付计划的一次性原生钱包充值包。本文不改支付/套餐接口、原生订阅、cron、托管计费策略或配置。**本功能不占迁移号**：既有预留 `0004–0008` runtime、`0009` fleet、`0010` OIDC、`0011` Cloud、`0012` payment、`0013` workspace 继续由原计划协调；以 root 集成账本为准，禁止自行补号。
- 网关 JSON 使用 `common` 封装；数据库查询兼容真实 SQLite、MySQL ≥ 5.7.8、PostgreSQL ≥ 9.6。实现时只测试隔离服务与合成凭证，不碰 live。这一步不读 `enterprise/server`。G1 recharge 并行拥有 `model/topup.go`、`main.go` 及各充值文件；本工作独立开发说明代码，修改共享管理路由/网关选项批次前协调。平台 `new-api-gateway.ts`、`billing-routes.ts`、`server.ts`、合同出口和模型页按各计划集成顺序串行合并。

## 文件与交付顺序

| 任务 | 文件（相对其仓库） | 职责及交付边界 |
| --- | --- | --- |
| M1 | Gateway `pkg/billingexpr/price_description.go`、`price_description_test.go`；`relay/helper/price.go`、`price_test.go`；`model/model_pricing_conversion.go`；`setting/ratio_setting/model_ratio.go` | 只读规则解释、原生输入来源与单项一致读取，复用而不改运行时算法 |
| M2 | Gateway `model/momo_model_price.go`、`momo_model_price_test.go`；`model/option.go`、`passkey_option.go`、`model_pricing_conversion.go`；`controller/momo_model_price.go`、`option.go`、`pricing.go`、`setup.go`；`setting/model_setting/claude.go`、`setting/reasoning/suffix.go`；`router/momo_management.go`、`momo_management_test.go` 及必要聚焦测试 | 按钱包/模型读取和重新授权、限定快照、完整写入口同步、私有返回值和 `pricing:read` |
| M3 | Bot `packages/platform-contracts/src/model-pricing.ts`、`index.ts`；`apps/platform/src/billing-model-price.ts`、`new-api-gateway.ts`、`billing-routes.ts`；测试 `apps/platform/test/model-pricing.test.ts` | Zod 私有契约、授权与绑定、公开 DTO |
| M4 | Bot `apps/console/app/components/BillingModelPricing.vue`、`app/composables/useBillingModelPrice.ts`、`app/utils/model-pricing.ts`、`app/pages/models.vue`；`apps/console/test/billing.test.ts` | 钱包范围内的逐行披露、取消与重试、准确金额、可访问性 |
| M5 | Bot `scripts/platform-gateway/management-fixture.mjs`、`.d.mts`、`management-fixture.node-test.mjs`、`upstream.mjs`；`scripts/platform-console/fixture.ts`、`gateway-browser-qa.mjs`；新增 `docs/verification/momo-model-pricing.md`，链接自 verification README | 同一原生实例报价和消费对照，三个 DB、真实 Nuxt、发布/回退证据 |

## M1：复用原生计费解释，独立验证识别边界

- [ ] 先在 `pkg/billingexpr/price_description_test.go` 添加 `TestDescribeModelPrice` 表格：简单 `p/c/cr`；Claude `cc/cc1h` 与 OpenAI `cc/cc12h`（含原生继承）；`fixed(0.01234567)`、`fixed(0)`；上下文/时间分支；`image_count` 乘数；任意 `u()` 和插件参数；合法但不透明的算式；无效表达式；重复系数、非有限数量、过深或过长输入。断言非固定的情形没有费率值，也不返回原始条件或 tier 标签。先跑 `go test ./pkg/billingexpr -run '^TestDescribeModelPrice$'`，预期新符号尚不存在。
- [ ] 实现只读的 AST 分类接口，使用现有 `ParseExprVersion`、`parser.Parse` 与 `CompileFromCache`。先限制源大小 ≤ 4096 字节，解析后限制深度 24、256 节点；编译用于原生语法和类型验证，**未优化 AST** 才能证明不存在隐藏分支。动态条件通过有限节点类型定位；翻译为枚举和可选上下文谓词。不返回 AST、插件事实名、请求参数名、header、正则、原始代码、运营标签或内部计费别名。示意实现框架与数据形状如下：

  ```go
  type PriceTerm struct { Variable string; Rate decimal.Decimal }
  type ContextBoundary struct { Operator string; Tokens int64 }
  type PriceShape struct {
      Kind string // fixed_tokens | fixed_request | dynamic | unknown
      Terms []PriceTerm
      Dependencies []string
      ContextBounds []ContextBoundary
  }
  func DescribeModelPrice(expression string) PriceShape {
      // guard source bytes, then parse the original tree and bound its shape
      _, body := ParseExprVersion(expression)
      tree, err := parseBoundedPriceTree(body)
      if err != nil { return PriceShape{Kind: "unknown"} }
      if _, err := CompileFromCache(expression); err != nil { return PriceShape{Kind: "unknown"} }
      return describeValidPriceTree(tree.Node)
  }
  ```

  `parseBoundedPriceTree` 解析并计数节点；识别器只把单个 `tier(<string literal>, fixed(<native finite literal>))` 或单个 `tier(<string literal>, 加法树)` 归为固定。加法树叶子为 `p/c/cr/cc/cc1h/cc12h/img/img_cr/img_o/ai/ao * <native finite literal>`（可互换左右），每变量最多一次，必须显式含 `p`、`c`。用原生 `requestRuleNumber` 取数，检查 NaN/Inf/负数后 `decimal.NewFromFloat`。不得把 `UsesFixedPricing` 当恒定性的证明。其它合法式输出 `dynamic`，只抽取 `context_length`（允许 `len` 与正整数安全比较 `lt/lte/gt/gte/eq`，按表达式顺序去重后最多 4 条；文案写「存在这些条件」，不把阈值冒充报价阶梯）、`request`、`time`、`quantity`、`usage_category`、`route` 或 `other`；任意字符串条件值不披露。`u()` / realtime / image 的语义受 M2 路由证据约束，不把 task 的 `u()` 费用解释为 USD/百万 token。
- [ ] 抽出并测试原生共享只读输入：在 `relay/helper/price.go` 导出既有 `ResolveBillingModelName`，将 `HandleGroupRatio` 计算部分提取为 `ResolveGroupRatio(userGroup, usingGroup string) hosttypes.GroupRatioInfo`；relay 仍处理 `auto_group` 再调用它。将 legacy getter 和 TTL 倍率取值抽成 `ReadLegacyTextPriceInputs(billingName string) LegacyTextPriceInputs`，使 `ModelPriceHelper` 和披露都用同一输入。`LegacyTextPriceInputs` 同时保留显式配置有效性、缺项与原生 fallback 的区别及原生 float 值；relay 保持既有 `AcceptUnsetRatioModel`/预扣/返回语义。提取 `model.LegacyInputPricePerMillion`（仅重命名现有 helper 或在现有文件保留调用兼容），controller 组合，不令 `model` 反向依赖 `relay/helper`。

  ```go
  func ResolveGroupRatio(userGroup, usingGroup string) hosttypes.GroupRatioInfo {
      if ratio, ok := ratio_setting.GetGroupGroupRatio(userGroup, usingGroup); ok {
          return hosttypes.GroupRatioInfo{GroupRatio: ratio, GroupSpecialRatio: ratio, HasSpecialRatio: true}
      }
      return hosttypes.GroupRatioInfo{GroupRatio: ratio_setting.GetGroupRatio(usingGroup), GroupSpecialRatio: -1}
  }
  ```

  不修改 `builtin_billing.go`、表达式运行环境/优化器、计费模式优先级、缓存 token 归一化、价格快照、扣费或舍入。测试加原生按次、输入/输出、读取/写入倍率、特定组覆盖与普通组回退输出。读写分类处理缺项和继承；对于原生 fallback TTL，说明从 `service/tiered_settle.go:BuildTieredTokenParams` 使用的 `hosttypes.ClaudeCacheCreation1hMultiplier` / `OpenAICacheCreation12hMultiplier` 派生，禁止写第二份系数。`cache_read` 或 write 未显式分列时，只有 native normalizer 把它计入输入的已核实分支才标 `includedInInput`；未经核实留空。不要把空数组翻译成「没有缓存计费」。
- [ ] 跑 `go test ./pkg/billingexpr ./relay/helper ./service ./relay/channel/openai ./common`。至少保持：固定价合法叶/零价格/无效叶/不支持 realtime/task；context `len` 边界、cache 归一化、预扣至实际结算变档、请求条件 trace；组选路重试、工具附加费、image quantity 与 JSON/SSE 计数、上游断连；负值/溢出 clamp 与预扣拒绝。无运行时算法改动；任何行为偏差停在本任务修复。不要重复大规模循环。

## M2：钱包范围的原生私有价格接口

**Producer 合同：** `GET /internal/momo/v1/accounts/{account}/model-price?model=<one native catalog ID>`，沿用 `MOMO_MANAGEMENT_LISTEN`/TLS、服务 ID 与 Bearer，新增显式 `pricing:read`。无 `models:read` 或账号写权限的隐式授予；不开新监听，公开 Gin 不映射该 namespace。`model` 使用 query 以安全支持斜线、`:` 等现有模型 ID；英文大小写、Unicode、字节和查库一律按目录中可复制的 ID。严格只收一个非空 `model`（≤255 字节，使用 `momoModelNameValid`），拒绝重复参数、未知参数、非法编码、GET body、`HEAD`。`401/403` 为现有服务安全错误；不存在、非授权模型、钱包停用、换组导致本次授权失效统一 `404 not_found`；无储存、读取超时、重复不确定快照 `503 unavailable`；可用但无法安全解释的模型返回 `200 kind=unknown`。`Cache-Control: no-store`，JSON ≤16 KiB。

```json
{"binding":{"external_account_id":"fixture-account-a","wallet_id":"37"},"price":{"model_id":"fixture-text","kind":"fixed_tokens","currency":"USD","group_multiplier":"1.25","rates":[{"category":"input","unit":"per_million_tokens","amount":"2.5"},{"category":"output","unit":"per_million_tokens","amount":"7.5"}],"included_in_input":[],"dependencies":[],"context_bounds":[],"reason":null,"snapshot":{"source":"gateway_model_pricing","version":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","observed_at":"2026-11-21T04:05:06.123Z"}}}
```

- [ ] 写 `TestMoMoManagementPricing` 与 `TestMoMoPricingReadRaces`；复用 `router/momo_management_test.go` 的 `MOMO_TEST_SQLITE_PATH`、`MOMO_TEST_SQL_DSN` 机制，另外做断点式测试：在读价格中途删 ability、换用户组、禁用钱包、更换 native binding、改变候选路线、批量切换 legacy/expression 与组选项。覆盖大小写不等同于授权、具有斜线的 ID、交叉服务/钱包、私有前缀在公开路由不能挂上、原 scope 配置向后兼容、未知/重复 query、错误无内部数据、禁读凭证不能读。断点用 channel/barrier，禁止靠 sleep 猜先后。运行 `go test ./router ./model -run 'TestMoMo(ManagementPricing|PricingReadRaces)$'`，预期缺少 route/函数而失败。
- [ ] 在 `model/momo_model_price.go` 增加 `ReadMoMoModelPriceScope(ctx, serviceID, external, modelID string) (MoMoModelPriceScope, error)`。复用 `momoWalletUser` 和启用普通用户检查；先按 `commonGroupCol + " = ? AND enabled = ? AND model = ?"` 读取精确范围的能力记录和有限渠道投影，按 byte 相等再验 **group 与 model**（MySQL collation 不作为授权）。查询最多 65 候选并有稳定顺序；超过 64 路线、发现混同项或没有可证据化的启用路线时，绝不根据任何截断结果算固定价。若 exact enabled ability 不存在返回标准 `NotFound`；若存在但渠道缺失/未知，进入 `unknown`/`dynamic`。授权检查只需有匹配记录，不依赖显示的路线能力。合并时优先用现有 SQL 字段约定和小片投影，绝不读取 `Channel.Key`、BaseURL、完整 settings 或 parameter/header override 内容；只需原生 `type/status` 与空/非空 route flags（数据库可便携的 `CASE WHEN ... IS NULL OR ... = '' THEN 0 ELSE 1 END`），输出仅枚举且内部使用 route IDs 比较授权稳定性。`model_id` 最终必须对应已授权的原始目录 ID；内部原生定价别名不可成为 API lookup bypass。
- [ ] 在 `model/option.go` 将现有 `modelPricingMutationMu` 的锁约束扩展到**批量应用路径**，让读取不会看见半套 mode/expr/ratio：`LoadOptionsFromDatabase` 在现有 request-policy/passkey 锁之后、`AllOption` 之前取得它，直到 options 应用完；`UpdateOptionsBulk` 在已有 request-policy 锁之后、DB 写前取得它，仅包住包含定价相关项的批次（`IsModelPricingOption`、组倍率/组特例、原生 model reasoning 计费名/自用设置）；`mutateModelPricingOptions` 继续用原锁。一次个别 `UpdateOption` 已经在 `OptionMapRWMutex.Lock` 下完整应用。为说明读提供 `model.WithMoMoModelPriceOptions(func())`，只在 `modelPricingMutationMu` → `common.OptionMapRWMutex.RLock` 中拷贝**单模型和单组**所需的原生 getter 返回值，调用者不得在回调里查 DB、取 channel/pricing cache 锁、调用管理员快照、重新拿任一锁、编译表达式或执行价格计算。

  ```go
  func WithMoMoModelPriceOptions(read func()) {
      modelPricingMutationMu.Lock()
      defer modelPricingMutationMu.Unlock()
      common.OptionMapRWMutex.RLock()
      defer common.OptionMapRWMutex.RUnlock()
      read()
  }
  ```

  审计是否存在 `updatePricingLock → OptionMap` 反向路径；此路由不调用 `GetPricing`、`RefreshPricing`、`GetModelSupportEndpointTypes`，也不在任何锁下修改 cache-owned map。`modelPricingMutationMu` 现有写端会进入 pricing/channel cache 刷新；不扩展这部分锁顺序。差异化批量应用与 race 不能用 mock 回避；如果发现原生同步路径未被该顺序覆盖，收紧该路径后重测，不允许读取混合值。说明是**响应节点已加载**的规则观察；跨节点 options 传播依赖现有同步，时间戳不冒充提交时间或下一次扣款保证。

  `UpdateOptionsBulk` 遇到 passkey 字段会提前委派 `UpdatePasskeyDomainOptions`，该函数也写入同批非 passkey 字段。必须在它已持有的 `passkeyOptionMutex` 之后、数据库事务之前，为含定价项的混合批次取得同一 `modelPricingMutationMu`，持有至整批本地应用结束。不得在提前委派之前反向取得 pricing 锁。保持既有 loader 的 request-policy → passkey → pricing → OptionMap 顺序及各写端的相容子序列。`controller/option.go` 的 Image/Audio/AudioCompletion/CreateCache 倍率处理只能做纯验证，真实变更经同步的 model 写入口；`controller/pricing.go` 的 reset 不得在 `model.UpdateOption` 返回后再次无锁应用 ModelRatio。保留验证与错误语义，不更改价格算法。补真实混合批次和这些 HTTP 写入口的确定性并发覆盖。

  `controller/setup.go` 对 `SelfUseModeEnabled` 也只通过其既有 `model.UpdateOption` 调用生效，去掉之前的重复直接赋值；不扩展到 DemoSite 或重做 setup 流程。这使原生 fallback 的 self-use 接受位遵循同一配置应用边界。

  定价相关批次判定除 `IsModelPricingOption` 外，明确包含 `GroupRatio`、`GroupGroupRatio`、`group_ratio_setting.group_ratio`、`group_ratio_setting.group_group_ratio`、`SelfUseModeEnabled`、`QuotaPerUnit`、`global.thinking_model_blacklist`、`global.effort_tail_model_ids`、`claude.thinking_adapter_enabled` 和 `gemini.thinking_adapter_enabled`；读取快照也在同一边界捕获实际使用的 `QuotaPerUnit`。不能只同步 mode/expr 而遗漏倍率别名、转换因子或计费名配置。允许在 M1 的 `model/model_pricing_conversion.go` 提取纯 `LegacyInputPricePerMillionWithQuota(ratio,quotaPerUnit)`，既有 wrapper 仍传原全局值并保持验证、错误和 decimal 运算；M2 在锁外使用捕获因子，不能在计算时重读实时全局值。

  原生计费名 resolver 可继续使用 ratio map 和 thinking blacklist 自己的原生锁；禁止的是在读取回调内再次获取外层 pricing/OptionMap 锁、channel/pricing cache 锁、数据库操作和计费表达式编译/价格计算。现有 blacklist regex 缓存未发现反向获取 OptionMap 的路径。另为 Claude 的 `ThinkingAdapterEnabled` 提供纯标量 getter，令 `setting/reasoning/suffix.go` 的两处 resolver 调用使用它；不得为读取该标量调用会补写 `DefaultMaxTokens` map 的 `GetClaudeSettings()`。保留既有 resolver 规则、值和原 getter 对其他调用方的兼容性，测试 resolver 不补写 map。
- [ ] 在 `controller/momo_model_price.go` 编排快照，路由中用现有 scope 机制注册 `controller.MoMoManagement.ModelPrice`，并只给这个新路径开放 query。读两次授权（第一次和固定描述生成后、写出前），重新比较钱包 ID、原生组、有效 ability 和投影；已取消仍不输出。对 mode/expressions/factors 本地输入也再采一次并比较；原生规则变动时最多重采一次，新视图仍不一致就 `503`；已移除/失权马上 `404`。授权与定价集合进入版本，但不会跨主机给 IM/浏览器承诺同一时刻的全局原子性。

  ```go
  in := readScopeAndPriceInputs(ctx, h.ServiceID, external, modelID)
  price := describeWalletModelPrice(in)
  if err := verifyScopeAndPricingInputs(ctx, h.ServiceID, external, modelID, in); err != nil {
      // map withdrawn scope to 404, retry a changed read once, otherwise 503
  }
  // stable version before adding observed_at; render only the declared DTO
  ```

  `readScopeAndPriceInputs` 先取授权和 route flags，随后在上述选项读取锁里调用 `ResolveBillingModelName`、`GetBillingMode/Expr` 或 `ReadLegacyTextPriceInputs`、`ResolveGroupRatio(group, group)`；保留表达式源的 digest，resolver 结果和完整内部证据仅用于比较和版本。普通固定费率的第一版 hard guard：`group != "auto"`、存在同一计价语义的普通文本渠道、无带路由影响的映射/参数/header overrides、严格已核实的 OpenAI/Anthropic 文本路径或独立原生固定 HTTP 工具路径；遇到 plugin/custom、非文本多用量、视频、realtime、供应商音频差异、回退组选路来源不明、混合分支或不能证明同质性的候选，一律 `dynamic/route`（存在可验证的变化）或 `unknown/unverified_route`。为控制规模可在第一版只定量支持原生 OpenAI/Anthropic 的普通文本保守白名单，图片/工具额外计费模型保持非固定；没有被验证的协议不从公共目录补猜。路由判断中除了 channel type 使用 `common.GetEndpointTypesByChannelType`，不能把它当结算模式证明；原生 `ModelPriceHelperPerCall` 本身就和普通文本分支不同。

  - `tiered_expr`：使用 M1 AST 形状、原生 mode 优先级和 `UsesFixedPricing` 适用性限制，按已验证路线附缓存适用类别；无法证明混合类别归一化即 `dynamic/usage_category`。普通合法 `fixed()` 只表示一个成功请求，SSE 不按 chunk；文本基准费率不包括工具附加费。
  - legacy：仅当 `GetModelPrice` 确认配置时显示 base request；旧倍率用原生输入转换加既有结算倍率（输入、输出、cache read、cache write 和已证实的 1h/12h）。同价且 native 纳入输入的类别可以按 `included_in_input` 说明。禁止把 `GetModelRatio` 的无配置 fallback 37.5 当作已配置价。单位和 currency 在网关明确附上，绝不采用支付币种、钱包余额显示币种、`priceSetting` 或 vendor 成本。
  - 对 `QuotaPerUnit`（旧换算）、组选因子、各 rate/ratio 先验证有限和正值；负值、非有限、缺项或超出 DTO 精度界时整条未知，不发部分貌似完整的价格。乘组使用 `shopspring/decimal`，只在网关做一次；legacy 换算须确认原生分子能被内部转换因子精确表达在输出限制内，通过反乘原生同一因子核对，不能报告四舍五入成零的数字。`group_multiplier` 必须正；组零暂 `unknown/invalid_rate` 且 multiplier `null`。金额 `"0"` 只在显式 `fixed(0)` 或该类别显式零且经对应原生结算回归证实**该基准费率**确实为零时允许；第一版未证实的 legacy 零走未知。含零项的固定说明不意味着整笔免费。
  - version 用可排序的小型 struct（完整已分组说明、观察语义版本 `1`、组选源和值、授权原生组和路由投影、有限原生设置/表达式 digest）做 `common.Marshal`，由现有服务凭证的域分离 HMAC-SHA256 产生 64 位 hex；`observed_at=UTC time.Now()` 在最终校验后赋值，时间不参与 hash。签名 key 从 router 现成凭证 digest 派生，字段不参与对外合同且不记录；不承担授权凭证功能。给定同一服务凭证和输入可复现，改变组倍率、配置/上下文或适用路线必须改变版本，即使屏幕上的「动态」不变，凭证轮换也可改变版本。`model/pricing.go` 的缓存常量没有参与。
- [ ] 跑 `go test -race ./pkg/billingexpr ./model ./relay/helper ./router -run 'Test(MoMo|DescribeModelPrice|ResolveGroupRatio)'`；检查 `TestMoMoManagement` 原模型列表/密钥权限/usage 未变化。M5 验证跨数据库，M2 部署前不把其当 JSON 契约已通过。带 `pricing:read` 新值只有部署兼容网关后方可配置；旧值仍有效但返回不可用。回滚先从 scope 配置撤去新值，再换回旧 binary。

## M3：平台服务 DTO、权限与滚动兼容

**Consumer 合同：** `GET /api/platform/v1/billing-accounts/{accountId}/model-price?model=<catalog ID>`。只读使用现有 `accountFor(pool,userId,id,false)` 权限；不增加组织成员权限，不要求具有 key 管理权。成功响应为 `BillingModelPrice` 本身；未授权账号/模型统一 `404`，未绑定/启用中 `409 billing_account_not_ready`，SQL/上游失败、scope 缺失、旧网关返回路由 `404`（以缺乏支持该价格接口的可辨识响应为准）或身份不符 `503 model_pricing_unavailable`。为了区分旧路由与真的模型未授权，M2 此 handler 的 `404` 使用 `model_price_not_found`，旧 router 的 `not_found` 不映射为模型缺失，所有原生错误正文均不透传。成功严格 `no-store`。

```ts
export type ModelPriceCategory = 'input' | 'output' | 'cache_read' | 'cache_write'
  | 'cache_write_1h' | 'cache_write_12h' | 'image_input' | 'image_cache_read'
  | 'image_output' | 'audio_input' | 'audio_output';
export type ModelPriceDependency = 'context_length' | 'request' | 'time'
  | 'quantity' | 'usage_category' | 'route' | 'other';
export type ModelPriceReason = 'unconfigured' | 'invalid_rate' | 'unverified_route' | 'unrecognized_rule';
export interface ModelPriceContextBound { operator: 'lt' | 'lte' | 'gt' | 'gte' | 'eq'; tokens: number }
export interface ModelPriceSnapshot { source: 'gateway_model_pricing'; version: string; observedAt: string }
interface ModelPriceBase { modelId: string; snapshot: ModelPriceSnapshot }
export type BillingModelPrice = ModelPriceBase & (
  | { kind: 'fixed_tokens'; currency: 'USD'; groupMultiplier: string;
      rates: { category: ModelPriceCategory; unit: 'per_million_tokens'; amount: string }[];
      includedInInput: ModelPriceCategory[]; dependencies: []; contextBounds: []; reason: null }
  | { kind: 'fixed_request'; currency: 'USD'; groupMultiplier: string;
      rates: [{ category: 'request'; unit: 'per_request'; amount: string }];
      includedInInput: []; dependencies: []; contextBounds: []; reason: null }
  | { kind: 'dynamic'; currency: 'USD' | null; groupMultiplier: string | null; rates: [];
      includedInInput: []; dependencies: ModelPriceDependency[]; contextBounds: ModelPriceContextBound[]; reason: null }
  | { kind: 'unknown'; currency: null; groupMultiplier: string | null; rates: [];
      includedInInput: []; dependencies: []; contextBounds: []; reason: ModelPriceReason }
);
```

`ModelPriceBase` does not carry organization/account/wallet IDs. 原生 `price` 与公开合同一一映射 snake_case → camelCase；唯一额外信息是顶层 `binding`，不会放进浏览器。金额与有效因子都是网关输出的规范十进制：整段 ≤48 字符，`^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$` 完全匹配，禁止前导零、末尾无意义零、科学/符号/Infinity/NaN，单独检查整串（JS 正则 `$` 可能接受终止换行）。分项最多 11 个、类别不重复、固定 token 必含输入与输出，`includedInInput` 只允许适用的缓存/输入子类、和逐项费率互斥；动态依赖 1–7 唯一、最多 4 个正安全整数（不超过原生上下文计数界限）的条件，只在 `context_length` 时允许。UTC RFC3339 毫秒严格格式，`Date.toISOString() === input`；不接受字符串长度绕过、超 16 KiB 的 body。未知无价格、货币和条件。

- [ ] 写 `apps/platform/test/model-pricing.test.ts`：测试正确 Zod 分支、精确小数不被 `Number` 舍入、body 大小、重复 rate/category 和查询、非法时间和末尾换行；两个账号/可读组织成员、跨租户、禁用账号、native `external_account_id`、`wallet_id` 和 `price.model_id` 三个不匹配分别拒绝；用 deferred native 响应后删除成员/替换 binding 验证双重核验。先用 `pnpm --filter @momo/platform exec node --experimental-strip-types --test test/model-pricing.test.ts`，预期尚无 DTO/路由。
- [ ] 把上述公开 union 放入 `packages/platform-contracts/src/model-pricing.ts` 并由 `index.ts` `export type { ... }`；`new-api-gateway.ts` 增加 `readModelPrice(accountId: string, modelId: string, signal?: AbortSignal)`。复用 `request` 的授权、HTTPS/loopback 限制、无跳转、超时和 JSON 流读取；可给 `limitedJson` 增默认 `byteLimit = responseLimit`，该请求传 16 KiB。`z.strictObject` 每层 validate，wire 金额用 `regex` 加 `!/[\s]/u` 或匹配完整字符串；用 `satisfies` 或类型赋值约束 Zod transform 结果为公开 union。明确错误表 `model_price_not_found: 404`；任何 404 但错误码非此码视为未部署/不可用，不读取公开 `/api/pricing`。构造 query 用 `URLSearchParams({ model: modelId })`。
- [ ] 接 `handleBillingRoute`，不复用只检查可读的 `readPage`（不校验前后 `wallet_id`）。`billing-model-price.ts` 负责编排，输入解析严格只收一个 `model` 并复刻已有 native ID 约束（UTF-8 字节计，不改变大小写/Unicode）。不要自动激活钱包、重复调用 `/accounts` 或做分组选择；原生回复自己携带绑定。

  ```ts
  const before = await accountFor(pool, userId, accountId);
  if (!gateway) throw pricingUnavailable();
  if (!before.wallet_id || before.activating) throw pricingAccountNotReady();
  const wire = await readBoundModelPrice(gateway, before, modelId, request.signal);
  const after = await accountFor(pool, userId, accountId);
  if (after.wallet_id !== before.wallet_id || after.activating) throw pricingUnavailable();
  return Response.json(wire.price, { headers: { 'cache-control': 'no-store' } });
  ```

  `readBoundModelPrice` 调私有 client，转换错误、验证 `wire.binding.externalAccountId === before.id && wire.binding.walletId === before.wallet_id && wire.price.modelId === modelId`，不反射绑定或响应到日志。`pricingUnavailable`/`pricingAccountNotReady` 为本模块的 `PlatformError` 工厂，`model_price_not_found` 的用户文案只说「该账户不再提供此模型」，与跨租户 404 均不给额外数据。旧平台发给旧网关的其他请求不得受影响。当前 `server.ts` 生成的 `Request` 未桥接 socket disconnect，现有 Nuxt proxy 也以 timeout 为边界；M4 明确保证浏览器取消及旧结果不可提交，平台 adapter 尊重收到的 signal/timeout。无需为此修改整个代理层；不把浏览器取消宣称为所有后端调用都立即停止。
- [ ] 跑 `pnpm platform:check && pnpm platform:test`（真实平台 fixture / contract tests），并核实旧 `models` 响应形状、模型列表分页、keys 管理操作和 usage CSV 无差异。

## M4：模型服务页面按需展开价格

- [ ] 在 `apps/console/test/billing.test.ts` 添加 `model price exact rendering` 用例：`"0.000000123456789"`、超 JS 安全整数的十进制文本、`"0"`、固定 tokens/按次单位、动态无费率、未知不等于零、UTC 观察时间。`app/utils/model-pricing.ts` 实现纯文本接合：`formatModelRate(amount, currency, unit)` 返回 `${currency} ${amount} / ${unit === 'per_request' ? '次请求' : '百万 Token'}`；不使用现有默认四位舍入的 `formatAmount`、`parseFloat`、指数格式或币种符号猜测。时间使用现有 `formatDate`（显式 UTC），机器值写到 `<time datetime>`。说明中「已应用账户分组倍率」后接 `×${groupMultiplier}`，浏览器不再乘一次。
- [ ] 在 `models.vue` 保留已有允许模型、搜索、分页和钥匙管理；每个可用行增加 `价格说明` 可聚焦按钮，one-at-a-time 展开在表格下一行（colspan 4），小屏保留点击/读数和现有 table scroll。按钮 `aria-expanded`、`aria-controls` 指向唯一 DOM ID（不可把原始模型名插入未编码 id），区域有独立可读标签、加载 `status`/`aria-live`、持久 `role=alert` 重试；关闭后焦点仍能回到触发按钮，Tab 按自然顺序，布局不靠只显示颜色区分状态。使用现有 Nuxt token/`ResourceState`/样式，不加全局配置或新 UI 框架。
- [ ] `useBillingModelPrice` 仅在展开且当前 session/账号/模型存在时 fetch。watched key 至少包含 `userId/accountId/modelId` 与当前 `modelQuery` 的页签名；账号选择、注销、切页、隐藏模型（筛选/刷新/模型不再在可见列表）、关闭或组件卸载调用 `abort()`，同一动作同步清空数据、旧错误和 loading 所属记录。借用 `createRequestScope` 拦截迟到 Promise；`AbortSignal` 是取消，版本核验是防止旧回包回写，两者独立。每次展开/手动重试发新请求，没有 TTL 缓存/Nuxt payload 持久价格/后台逐行预取。错误在当前展开区一直可见到用户重试或切离；`401/403` 触发 `wallet.checkAccess`，`404` 先刷新授权目录，若模型仍可见保留「模型已不可提供」信息并可手动复核。

  ```ts
  const controller = new AbortController()
  const isCurrent = scope.capture()
  const price = await request<BillingModelPrice>(accountPriceURL(accountId), {
    query: { model: modelId }, signal: controller.signal, retry: 0,
  })
  if (isCurrent() && price.modelId === modelId) data.value = price
  ```

  `accountPriceURL(id)` 用 `encodeURIComponent` 组装平台路径；每次调用持有捕获的 controller，`finally` 也先查 `isCurrent()`。渲染公式由 Nuxt 模板插值，禁止 `v-html`。固定价格区列分类、单位、分组、时间；动态说明按依赖显示例如「价格按完整输入上下文、请求内容或实际用量变化」和安全的阈值条件，若没有已识别条件则显示「具体费率取决于网关定价规则」。未知显示「暂无法确认该模型的费率」，服务故障另走重试。附短句：「网关于此时间返回该账户的模型计费规则。实际账单还受请求用量、附加费用和定价变化影响。」给出用量页面入口但不引用 workspace 售价估算或充值金额；不新增未接通的「购买/订阅」交互。
- [ ] 跑 `pnpm --filter @momo/console test && pnpm console:check && pnpm console:build`。切换账号即无旧价格文字（含旧失败信息和 aria live 元素），检查引导中的 `USD` 和 `quota` 标签未混用。M5 保留真实浏览器复核。

## M5：隔离原生消费与浏览器交付证据

- [ ] 沿现有 `createManagementGatewayFixture` 加 opt-in `pricing` 选项：只建临时子进程/DB/fixture mock upstream，允许的两个钱包普通组 `default` 和 `vip`，内部原生选项下发对 `vip→vip` 的特殊倍率，使其覆盖一般 vip；另设一般组不同回退。`pricing:read` 在 fixture enable 后才添加。写用于测试的 native channel/价格（例：`fixture-price-token` = `tier("base", p * 2 + c * 6 + cr * 0.25)`；`fixture-price-fixed` = `tier("request", fixed(0.00123456))`；`fixture-price-tier` = `len <= 1024 ? tier("short", p * 2 + c * 6) : tier("long", p * 4 + c * 9)`；`fixture-price-legacy` 原生 ModelRatio 和 cache override；`fixture-price-unknown` 有 ability 但无可确认价格）。合成价格只用于 fixture，不修改 New API 内置表。共享模型两组均可用，并各有一个 group-only model 供 isolation 测试。上游只接受现有 loopback auth，给上述 fixture IDs 可控的正常、缓存与确切边界 usage，不从请求头拿任意计费用量；部署路径没有测试控制 API。
- [ ] 在 `management-fixture.node-test.mjs` 新增一组有界真实消费：为两个钱包签发各自受限 key，访问同一模型以比组选倍率；调用固定请求、缓存及 `len` 界内/界外（各一例），包含至少一种 option 表写入后的读。按真实 relay `X-Oneapi-Request-Id`（以 fixture 现有 helper 观测的 header 为准）与 `listUsage` 的 `request_id` 对照，验证同一账号模型、计量、已结算额度，原生测试专用读可核对 `matched_tier`/`billing_unit`/cache 与组倍率。断言消费时确实进入原生计费，而不是对两个模拟的金额做同源比较。fixture 已知 rates 用预选整数/定点消费期望，或原生 billing helper 参照测试；实际账本测试走网关并确认没有重复扣费，不能拿新披露函数当预期计算器。反例：未知模型的合法已授权说明无金额，无权模型价格和模型存在性一起被隐藏；取消不会创建价格写记录；测试先读前后模型/钱包余额保证纯价格 GET 无 side effect。切换 override/表达式上下文时版本变化、未变则版本稳定且观察时间独立；失效 scope 没有上个钱包残留。
- [ ] 按 gateway `AGENTS.md` 跑真实 SQLite、MySQL ≥ 5.7.8、PostgreSQL ≥ 9.6 的路由/DB 用例；在隔离 fixture 使用 `MOMO_TEST_SQLITE_PATH`，另外两个单独使用仅本地临时实例的 `MOMO_TEST_SQL_DSN`：`go test -count=1 ./router -run '^TestMoMoManagementPricing$'`，再对 SQLite 做一次 `-race` 带快照竞争用例。没有新增迁移，不重复迁移矩阵；G1/其他切片同时改变 schema 时由其负责 fresh+upgrade/二次启动矩阵并提供合并证据。记录数据库版本、命令和退出状态；缺一个就标明 DB 验收欠缺。跑网关 `go build -o "$fixture_dir/new-api-fixture" .`；Bot `MOMO_VERIFY_GATEWAY_BINARY="$fixture_dir/new-api-fixture" node --test scripts/platform-gateway/management-fixture.node-test.mjs`。此处 `fixture_dir` 是本次执行独有的临时目录，不继承任何 live 配置。
- [ ] 按 `docs/verification/momo-gateway-management.md` 启动真实 Nuxt fixture：`node --experimental-strip-types scripts/platform-console/fixture.ts --gateway-binary "$fixture_dir/new-api-fixture"`，使用其打印、仅 loopback 的 origin 和 synthetic inbox；在 `scripts/platform-console/gateway-browser-qa.mjs` 追加两钱包价格案例。验证桌面宽度、窄屏约 390 px、Daylight/Midnight、键盘 Enter/Tab/关闭、快速切换钱包两次（用 Playwright route 延迟真实上一响应，不以 mock 代替正常路径）、可读成员/无权账号、清空当前页/查询、隐藏或移除模型、停 gateway 后持久可重试错误、启用后恢复。检查 GET URL 无原生 ID/secret，SSR HTML 无跨账户值，硬刷新前后在不同时区没有 hydration 差异。截图只包括假数据、不可露脸/包含 key、凭证或本地 metadata。最后准确记录被测 commit/工作目录、临时 fixture 端口和日志位置、测试 `request_id` 对照与每项结果，使复验时不用接触 live。
- [ ] 将观察范围、已证实的各类费率、动态和未知的边界、开关/无 schema 回退写进 `docs/verification/momo-model-pricing.md`；链接 verification README，必要时在 `docs/platform/implementation-status.md` 串行登记。只有 M1–M5 均验证通过才标价格说明已交付；native pricing 未启用时保持可重试不可用，目录和 key 操作可继续。部署先带新 route 的 gateway、启用 `pricing:read`，再发布平台及 Nuxt。回退顺序先移除新 scope 配置再回退 gateway；不删除 native 数据。支付 `recharge:*` 的私有 scope 仍由支付计划定义，不能用它代替此路由授权。
