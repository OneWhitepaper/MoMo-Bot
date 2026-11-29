# MoMo 工作区运行设置和用量验证

使用隔离启动器。它创建一次性 PostgreSQL、内存邮件箱，以及两套独立的工作区运行环境。每套都有自己的临时 HOME、配置和绑定凭据，只允许访问隔离平台。运行环境由真实 `server/index.ts` 启动，关闭受限扩展，只配置假引擎。HTTPS 中转与工作区回读端点只绑定回环地址；Node 只在相应夹具中信任生成的证书。

```sh
pnpm console:build
node --experimental-strip-types scripts/platform-console/fixture.ts --workspace-console
```

在第二个终端使用启动器打印的 `evidence` 目录中的 `fixture.json`。需要 Node 24+、Docker、OpenSSL 和 Playwright/Chromium。如有本机安装路径，可用 `OMB_VERIFY_PLAYWRIGHT`、`OMB_VERIFY_BROWSER_CHROME` 指定。

```sh
node scripts/platform-console/workspace-console-browser-qa.mjs /absolute/path/to/fixture.json
```

| 浏览器场景 | 验证内容 |
| --- | --- |
| 登录及角色 | OTP 返回真实设置深链，并按平台确认的归属选择组织。所有者可编辑；已分配的普通成员只看到同步状态；未分配成员和外部组织不能读取设置。 |
| 表单 | 工作区初始 HTML 使用 MoMo 名称；无效品牌输入有错误和焦点；HTTPS 图片需要主动预览且无 Referrer。预算和售价保存为独立配置，包含带斜杠的模型名称与零费率。 |
| 两套运行环境 | 暂停甲方运行环境拉取。平台保存后显示待应用，运行环境仍提供原品牌。恢复拉取后检查真实回执及甲方运行环境 API/HTML；乙方单独保存并应用其品牌。 |
| 并发和丢响应 | 真实并发更新触发 409，无自动重提。冲突保留草稿，比较后合并未冲突的修改。丢失已提交的 PATCH 响应时读回核对；只发送一次写入。 |
| 组织切换 | 故意延迟旧设置请求，并切换到无权限的组织；旧响应不得把设置重新显示出来。切回原组织后可重新读取。 |
| 布局 | 1440 × 1000 和 390 × 844 的明暗外观均保留费率表键盘焦点和容器内滚动，没有页面横向溢出或意外浏览器错误。 |

独立 HTTP 和单测覆盖权限、当前权益、回执旋转和过期、最大品牌图片及两层限流：

```sh
pnpm platform:check
pnpm console:check
pnpm --filter @momo/platform exec node --experimental-strip-types --test test/workspace-console-settings.test.ts
pnpm --filter @momo/console test
pnpm --filter @momo/console test:proxy
```

2026-11-22：隔离浏览器 10/10，通过上述 6 项设置检查和以下 4 项用量检查：

- 甲乙两套真实运行环境分别经过 Nitro 共享代理和平台直连兑换读取票据。普通成员和其他租户不能读取用量。
- 同一快照完成两页读取和完整 CSV，期间运行账本新增一行；冻结报表始终是 52 行，刷新后为 53 行。核对 CNY 售价报价、字节数、敏感字段和 CSV 公式处理。
- 报表快照过期或下载被截断时不保存文件；切换月份取消在途下载。
- 工作区 HTTPS 入口在兑换票据之前返回 503 时，控制台显示暂不可用，不展示用量和下载按钮；恢复后刷新可正常读取。两个视口的明暗外观保留表格焦点。

证据位于本机 `/var/folders/d8/tb_9ybdj5xzg_l5451f5209c0000gn/T/momo-console-fixture-EZbUY2/`：`workspace-console-browser-qa.json` 保存结果、设置版本、行数和浏览器错误；`workspace-*.png` 是截图；`momo-runtime-usage-2026-11.csv` 是合成账本的完整导出。启动器结束后删除其临时 HOME（含独立控制台构建快照）和数据库。

平台票据和用量真实 HTTP 共 8 项通过，涵盖兑换前故障、重新授权、客户端断连和 CSV 边界。生产代理 15 项通过，含从 Nitro 传递断连和两个代理请求上限。独立 [OIDC 浏览器回归](momo-oidc.md) 验证企业登录仅能访问对应组织目录和连接审批。

此流程覆盖 W2、W3 的控制台代理、W4 和 W7。没有验证 Linux fleet 生命周期、自动任务预算、People/Slack、软件套餐和完整企业替代验收。
