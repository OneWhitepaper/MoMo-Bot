# MoMo bot 用户控制台

独立运行的 Nuxt 4 / Vue 3 / Nuxt UI 控制台。桌面端继续使用现有 React 界面。

## 运行

在仓库根目录安装工作区依赖后，先启动平台服务，再运行：

```sh
pnpm --filter @momo/console prepare
pnpm --filter @momo/console dev
```

控制台默认监听 `http://127.0.0.1:3001`。服务端代理默认连接 `http://127.0.0.1:8802`；通过 `NUXT_PLATFORM_BASE_URL` 修改目标。平台的外部认证地址应配置为控制台地址，保证同源 Cookie 和邮件中的登录/邀请链接一致。生产环境使用 HTTPS。

```sh
pnpm --filter @momo/console typecheck
pnpm --filter @momo/console build
node apps/console/.output/server/index.mjs
```

Nuxt 服务必须能访问平台服务；浏览器只访问控制台的 `/api/auth/*` 和 `/api/platform/v1/*` 同源代理。平台凭据不放入客户端配置。

将 `NUXT_PLATFORM_PROXY_SECRET` 与平台的 `MOMO_PLATFORM_PROXY_SECRET` 配置为相同的随机密钥，并在平台的 `MOMO_PLATFORM_TRUSTED_PROXY_PEERS` 中填写控制台连接平台时使用的精确 IP，平台才会信任控制台传递的用户 IP 并按用户 IP 限流。密钥仅在 Nuxt 服务端运行时读取。控制台覆盖浏览器传入的代理身份头，用户 IP 来自直接连接的 socket，不采信任意 `X-Forwarded-For`。若控制台前方还有负载均衡器或 CDN，需要另外设计并验证可信代理链；当前不能直接启用该部署方式来获得真实用户 IP。

## 当前范围

- 邮箱验证码登录、会话恢复、退出。
- 创建及切换组织、概览。
- 成员角色与邀请管理、邀请接受。
- 工作区登记及状态展示。登记成功并不代表云服务器已经创建。
- 当前用户设备列表和撤销。
- 显式选择个人或组织计费账户，授权管理者可启用模型服务；未启用、启用处理中、网关不可用和就绪分别展示。
- 网关原生 quota、已用额度、精确换算比例和允许模型；不推断币种，不把无法读取当作零。
- 密钥创建、操作恢复、创建者临时领取、复制后确认交付，以及待确认/已确认撤销。普通组织成员只读。
- 已结算用量分页和当前页面 CSV 导出，标明网关来源并防护电子表格公式。
- 工作区设置、同步状态及按 UTC 月冻结的运行用量和完整 CSV。工作区售价估算与网关实扣分别展示。
- 平台运营目录、软件套餐和授权、品牌模板及审计。品牌归档保留历史版本，应用时选择一个组织、一个工作区和一个模板版本。
- 可选的充值订单历史和详情，分别显示已核实的收款和模型额度到账状态。暂不提供发起支付、继续支付或购买套餐。

接口类型来自 `@momo/platform-contracts`。任何验证写入都必须使用独立数据库、邮件接收器和浏览器会话，遵守仓库 `docs/verification/README.md`，不得对用户的实际账号或数据进行测试。

金额按十进制字符串直接格式化，展示最多四位小数，恰好一半时向远离零的方向舍入；不把余额转为 JavaScript 浮点数。显示舍入不修改接口中的原始金额。非十进制输入显示为不可读取。

密钥创建请求在当前浏览器会话中按用户 ID 和计费账户 ID 保存非秘密的操作意图，网络响应不明时复用同一操作 ID。密钥明文只放在领取组件内存中，不进入 Nuxt 共享状态、持久存储、URL 或提示消息；切换账户、退出或离开页面后清除。复制失败不确认交付，确认响应丢失可以重试。通用交付不可用不会被误报为已确认或已过期。

新增模型服务页面使用 `/api/platform/v1/billing-accounts` 契约；额度保留完整十进制字符串，页合计用整数运算。显示的 quota / 计价单位比例不代表任何已确认币种。

时间戳统一显示 UTC，并在每个时间后标明 `UTC`，保证服务端渲染与浏览器时区不同时仍得到一致的首屏内容。创建密钥的日期输入继续明确使用本地时间，再转换为 ISO 时间提交。

## 充值订单

订单页面与控制台代理默认关闭。部署已经提供只读订单接口的平台后，可同时在平台设置 `MOMO_PLATFORM_RECHARGE_RECEIPTS=1`，在控制台设置 `NUXT_PUBLIC_RECHARGE_RECEIPTS_ENABLED=true`。个人账户所有者和组织所有者或管理员可在「账单 → 查看充值订单」访问；平台校验实际权限与订单归属。

控制台只读取订单数据。支付返回页只导航到同源订单详情；支付方在浏览器 URL 中附带的状态不会用于确认收款或额度到账。此开关不启用支付或额度变更。

在仓库根目录运行隔离验证：

```sh
pnpm --filter @momo/console build
pnpm --filter @momo/console test:proxy
node --experimental-strip-types apps/console/test/recharge-browser-qa.mjs /absolute/path/to/new-evidence-directory
```

代理和浏览器验证使用上面的生产构建。可通过 `OMB_VERIFY_PLAYWRIGHT` 指定已安装的 Playwright 模块，通过 `OMB_VERIFY_BROWSER_CHROME` 指定 Chrome 可执行文件。

## 来源

使用 Nuxt UI Dashboard 组件组合与官方 Dashboard 模板的布局模式。模板 MIT 许可保留在 `LICENSE.template`。MoMo 品牌、页面、接口及业务行为在本应用独立实现。
