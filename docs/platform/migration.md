# MoMo 运行数据离线迁移

请使用停机时取得的、由执行用户独占的离线副本。迁移期间保持两个目录停用，不要启动运行时或编辑目录内容。工具默认只生成清单，不会寻找默认数据目录、读取 `.env` 内容、连接平台或网关，也不会修改源副本。

## 预演

准备三个目录：源副本、空目标和报告目录。使用绝对路径，不使用符号链接，目录权限为 `0700`，纳入清单的文件必须是归执行用户所有、权限为 `0600` 或更严格的普通文件。源与目标各放一个 `.momo-migration-root.json`，内容形如 `{"version":1,"id":"11111111-1111-4111-8111-111111111111"}`，两个 ID 必须不同。目标只能包含该标记。把映射文件放在两个根之外，权限为 `0600`：

```json
{
  "version": 1,
  "operationId": "33333333-3333-4333-8333-333333333333",
  "sourceId": "11111111-1111-4111-8111-111111111111",
  "targetId": "22222222-2222-4222-8222-222222222222",
  "mode": "local",
  "limits": {"maxFiles": 100, "maxFileBytes": 16777216, "maxTotalBytes": 134217728}
}
```

```sh
node --experimental-strip-types scripts/platform-migration/migrate.ts \
  --source /absolute/offline-source \
  --target /absolute/empty-target \
  --mapping-file /absolute/private-reports/mapping.json \
  --report-file /absolute/private-reports/plan.json
```

退出码为 `0` 时，报告记录本次检查的路径、动作和摘要；存在冲突时退出码为 `2`，若清单可以安全生成，报告会列出冲突。工具不覆盖已有报告。不要公开报告：它包含部署数据摘要和标记 ID。

工具可复制 `config.json`、`brand.json`、`usage/YYYY-MM.jsonl` 和 `usage/alerts.json`。普通运行时配置使用现有解析规则，预演不会重写其原始字节；托管配置另外核对共享的品牌、预算和售价规则。可在映射的 `runtimeAliases` 中提供本地抄录的公开地址、工作区标识和成员模式，用于核对新旧配置别名，避免填写凭据。`sessions.json`、`.env` 不复制，桌面组织的加密记录标为需重新登记；托管和 Cloud home 另标出重新绑定、重新登录和核对身份关系等适用事项。不能识别的路径会阻止预演通过。发现 `fleet.json` 时也会停止，标记 `fleet_import_required`；不要用此工具复制 Fleet 注册表。旧 Fleet v1 的系统账户、工作区数据及端口预留须由独立主机流程核对。

## 应用与续跑

核对预演报告的路径、保留条目和 `requiredActions`，记录 `planned` 后的 SHA-256。用同一版本工具、同一源副本、目标、映射和报告执行：

```sh
node --experimental-strip-types scripts/platform-migration/migrate.ts \
  --source /absolute/offline-source \
  --target /absolute/empty-target \
  --mapping-file /absolute/private-reports/mapping.json \
  --report-file /absolute/private-reports/plan.json \
  --apply --expected-plan-sha256 REVIEWED_PLAN_SHA256
```

`verified <SHA-256>` 表示该清单内的文件已复制，并核对过其身份和内容。确认前请继续停用目标；进程中断时重新执行同一命令即可续跑。工具将操作日志、目标标记备份和收据保存在目标的 `.momo-migration/` 内；不要移动或编辑这些文件。报告可能包含部署标识与摘要，目标副本可能包含有效的本地模型凭据，都应保存在私有目录。

## 回退

在目标仍离线且没有被其他进程写入时，将命令的 `--apply` 换成 `--rollback`，保留同一报告和摘要。`rolled_back <SHA-256>` 表示只移除了本次迁移写入的文件，并保留目标标记和操作收据。如果工具返回 `recovery_required` 或拒绝运行，请先保留现场和离线备份，检查是否有目录或文件变化；不要删除日志以强制重跑。运行时如果已经改动迁移文件或创建其他数据，改用独立的目标副本重新部署，或按原有备份流程恢复。回退不会恢复已撤销的账号、设备或模型凭据，也不会降级数据库。

离线收据只覆盖本次复制和回退。启动目标前，还要按报告处理身份核对、运行时重新绑定、托管重新登录和桌面重新登记等适用事项。完整工作区切换、Fleet 迁移和生产恢复须单独验收。

## 隔离运行验证

```sh
node --experimental-strip-types --test scripts/platform-migration/runtime.node-test.ts
```

此测试使用两份合成离线数据，经真实迁移 CLI 预演及应用后启动两个独立运行时。2026-11-22 的验证通过：品牌和 HTML 按工作区隔离；历史成本、售价估算与 CSV 保留；月度预算在重启前后拒绝新调用；两次实时流观察均未重复发出已有告警，告警文件不变；提高预算后收到本次假引擎的唯一回复且任务无失败；源副本不变。服务就绪必须匹配所启动子进程的 PID。测试记录每个进程的实际 close 和退出结果；进程未退出或临时目录未删除会使测试失败。

这个结果只覆盖独立运行模式，托管重新登录、Cloud 身份、桌面系统加密及 Fleet 导入仍须分别验收。
