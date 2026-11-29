# MoMo platform

MoMo 的独立账号与组织服务。它使用 PostgreSQL 持久化和 Better Auth 邮箱验证码登录，为 Nuxt 控制台提供真实权限接口。平台身份、组织和设备凭据与模型网关的钱包身份分开。

## 本地开发

需要 Node.js 24+、pnpm，以及用于隔离测试的 Docker。先在仓库根目录安装依赖：

```sh
pnpm install
pnpm --filter @momo/platform typecheck
pnpm --filter @momo/platform test
```

测试会创建自己的 PostgreSQL 16 临时容器、随机 loopback 端口和内存邮件箱；结束后只清理此容器。不会读取 `.env`、连接已有数据库或发送真实邮件。

后端交互 fixture：

```sh
node --experimental-strip-types apps/platform/scripts/fixture.ts
```

此命令启动 `http://127.0.0.1:8802`，打印仅当前用户可读的临时邮件 JSON 文件。验证码与邀请邮件都写入该文件。Ctrl-C 清理其 API、数据库和邮件文件；端口占用时直接失败。

完整控制台 fixture 由根目录 `scripts/platform-console/fixture.ts` 提供。

使用独立 New API 仓库构建的管理扩展二进制运行真实接入测试：

```sh
MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY=/absolute/path/to/new-api \
  node --experimental-strip-types --test apps/platform/test/gateway-extension.test.ts
```

测试启动全新 SQLite 网关、合成模型供应商和全新 PostgreSQL 平台；网关端口仅回环可达。它检查两个钱包的实际用量归属，提交后响应丢失，确认交付响应丢失，及降权后跨平台重启的密钥撤销。额度只注入临时钱包。

## 常规服务配置

复制 `apps/platform/.env.example` 为 `apps/platform/.env`，配置独立 PostgreSQL 数据库、随机认证密钥和 SMTP transport，再启动：

```sh
pnpm --filter @momo/platform dev
```

启动时应用版本化迁移。`pnpm --filter @momo/platform migrate` 可单独应用迁移。迁移有事务、数据库锁与 checksum；已应用文件被编辑时拒绝启动。后续改表应添加新的 SQL 迁移。

| 配置 | 用途 |
| --- | --- |
| `MOMO_PLATFORM_HOST` / `MOMO_PLATFORM_PORT` | API 监听地址，默认 `127.0.0.1:8802` |
| `MOMO_PLATFORM_ORIGIN` | 浏览器看到的控制台 origin，例如 `http://127.0.0.1:3001` 或生产 HTTPS origin |
| `MOMO_PLATFORM_ALLOWED_ORIGINS` | 逗号分隔的额外精确 origin；不能使用通配符或路径 |
| `MOMO_PLATFORM_TRUSTED_PROXY_PEERS` | 可选，立即相邻代理的精确 IP 列表；禁止 CIDR、域名和通配符，默认不信任任何代理 |
| `MOMO_PLATFORM_PROXY_SECRET` | 与代理 IP 一起配置的每部署随机密钥，至少 32 字符；只保存在服务端 |
| `MOMO_PLATFORM_DATABASE_URL` | 专属 PostgreSQL 连接地址 |
| `MOMO_PLATFORM_AUTH_SECRET` | 至少 32 字符的随机密钥，重启间保持一致 |
| `MOMO_PLATFORM_GATEWAY_ORIGIN` / `MOMO_PLATFORM_GATEWAY_CREDENTIAL` | 可选，必须成对配置。独立管理入口使用精确 HTTPS origin，回环开发可用 HTTP；凭据为管理网关配置的 32 字节随机值（无填充 base64url） |
| `MOMO_PLATFORM_SMTP_URL` / `MOMO_PLATFORM_EMAIL_FROM` | SMTP transport 与邮件发件人 |

控制台应把 `/api/auth/**` 与 `/api/platform/**` 同源反向代理到平台。Cookie 变更请求必须携带允许的 Origin；原生客户端可以使用签名 Bearer token。会话超过一天刷新阈值时，平台同时续期数据库会话与返回的浏览器 Cookie。

默认认证限流只信任直连 socket IP。部署 Nuxt 代理时，必须在平台显式配置精确的立即相邻代理 IP 与每部署随机 secret，并在控制台私有 `NUXT_PLATFORM_PROXY_SECRET` 设置同一个值。控制台先删除来自调用者的 `x-momo-client-ip` 和 `x-momo-proxy-secret`，再把自身 socket 的远端地址作为单一 `x-momo-client-ip`，把服务端 secret 放进 `x-momo-proxy-secret`。平台只有在 socket peer 命中列表且 secret 常量时间校验通过时，才采用该客户端 IP；其他请求全部回退到 socket IP。可信代理提交无效 IP 或多个 IP 时返回 400。代理 secret 在传给认证库前会被剔除。

两项平台代理配置必须同时提供，否则启动失败。不会信任任意 `Forwarded`、`X-Forwarded-For`、`X-Real-IP`。这样不同客户端拥有独立的验证码限流额度。Nuxt 前再增加负载均衡器需要单独定义、验证下一层信任边界；当前协议只覆盖 Nuxt 直接接收客户端连接的部署。

登录验证码的发送与验证按邮箱使用 PostgreSQL advisory 会话锁，跨进程串行处理。协调连接池独立于正常认证池（最多 4 个连接、32 个待处理操作、连接等待 2 秒、锁等待 5 秒）。该请求的全部认证 SQL 固定使用持锁的同一条连接；连接中断时，锁和在途数据库操作一起失效，后续写入不能换一条连接继续。失败连接会被丢弃，请求返回失败，平台进程继续服务。数据库迁移保证每个登录邮箱仅保留一条当前验证码记录，重发替换旧挑战，错误验证重试不能把已被替代的验证码写回。

验证码邮件在数据库操作完成、锁和连接释放后才等待 SMTP 投递，慢邮件不占用验证码验证容量。投递失败返回 503，用户可重新申请验证码；已经被重发替换的旧邮件即使稍后到达，旧验证码也不能登录。邀请邮件继续在邀请事务提交后发送。

API 不打印验证码、邀请 token、设备凭据、SQL 错误或供应商响应。生产数据库需由部署系统负责备份、TLS、访问控制和恢复演练。

## 平台运营与软件权益

平台运营者首先使用邮箱验证码登录并在「设置」查看自己的账号 ID。由持有目标数据库维护权限的人员通过下面的命令授予或撤销运营权限。`--database-url-file` 必须是当前系统账号拥有的常规文件，使用绝对路径和 `0600` 或 `0400` 模式；文件内只放目标数据库连接 URL。

```sh
node --experimental-strip-types apps/platform/scripts/platform-operator.ts grant \
  --database-url-file /absolute/path/to/private-platform-db-url --user-id <已验证账号ID>
```

撤销时换用 `revoke`，参数保持一致。重复命令不重复记录审计。控制台中的组织角色不授予平台运营权限，实际操作每次由平台重新检查。运营者在「软件套餐」发布版本，为指定组织的具体工作区发放；组织成员可在「设置」查看自己有权访问的工作区权益，模型余额仍由 New API 单独管理。隔离验收见[软件套餐验证](../../docs/verification/momo-software-plans.md)。

## 企业登录（OIDC）

OIDC 可选。提供方文件和状态密钥均不配置时，沿用邮箱验证码登录；仅配置一项会拒绝启动。平台运营配置可信身份提供方；组织所有者在控制台确认后才能启用。

1. 将平台的 `MOMO_PLATFORM_ORIGIN`、`MOMO_PLATFORM_CONSOLE_ORIGIN` 和 Nuxt 的私有配置 `NUXT_PLATFORM_OIDC_CONSOLE_ORIGIN` 设为同一个公开 HTTPS origin。为 Nuxt 与平台配置精确的相邻代理地址及同一部署密钥。入口必须保留正确的 `Host`、拒绝其他 authority；不能靠转发的 `Host` 或 `Proto` 声明替代。确认入口、反向代理与 APM 对 `/api/auth/momo-oidc/callback/` 不记录查询参数、请求 Cookie、授权头和 `Location` 值。
2. 向 IdP 注册 confidential Web client，逐字登记回调 `https://console.example.com/api/auth/momo-oidc/callback/<provider-uuid>`。启用授权码 `code`、PKCE `S256` 和 `client_secret_basic`，发送 `openid email` 的 ID token。签名算法为 `RS256` 或 `ES256`。签发方地址按发现文档原样配置，包括末尾斜杠；确保 ID token 包含稳定 `sub`、正确 `aud`、有效期及 nonce，关联时还要有当前 `auth_time` 与匹配 MoMo 邮箱的 `email_verified=true`。提供方额外域名需事先由运营核准；限制平台出站网络只到可信公开提供方，禁止访问私网、回环、链路本地与云元数据地址。
3. 设置 `MOMO_PLATFORM_OIDC_PROVIDERS_FILE` 为私有 JSON 文件的绝对路径。文件需为常规文件、权限 `0600` 或更严、最大 32 KiB。数组中每个组织最多一项，共最多 64 项；字段为 `id`（提供方 UUID）、`organizationId`（现有组织 UUID）、`label`、`issuer`、`clientId`、`clientSecret`、`signingAlg`、`endpointOrigins`（额外的精确 HTTPS origin，默认 `[]`）。再单独生成 32 字节随机密钥并以无填充 base64url 保存到 `MOMO_PLATFORM_OIDC_STATE_KEY`。所有平台副本同时使用一致的配置、认证密钥和状态密钥。文件、密钥和包含账号关联的数据备份须限制给相应管理员；不放入源码、前端变量、日志或验收记录。
4. 所有者使用邮箱验证码重新登录，在五分钟内打开对应组织的「设置 → 企业登录」，核对提供方名称和签发方，再启用。员工先接受邀请并验证邮箱，再在同一设置页显式关联其企业账号。后续可使用所有者共享的 `/login?oidc_org=<organization-uuid>` 或手工输入组织代码。每个关联匹配精确签发方与 `sub`；登录不会注册用户、添加成员或变更角色。

企业登录只显示该组织的工作区，并允许进入已授权工作区的独立审批。账单、设备、运营、账号关联和组织管理继续使用邮箱验证码。控制台退出只使当前平台会话失效；IdP 以及之前单独获得的工作区会话继续由各自的授权约束。要撤销工作区会话，请按现有工作区或组织成员管理流程移除授权；解除账号关联或停用 OIDC 只撤销对应企业登录会话与流程。

轮换前保持一个通过 OTP 验证的组织所有者。IdP 的 JWKS 签名密钥可在同一可信签发方内按供应商流程轮换；平台在每次换码时获取验证所需的当前签名密钥。变更 client secret、客户 ID、算法、issuer 或额外域名时，先以 OTP 停用并核对旧会话被拒绝，再同时更新各副本。更换 issuer 时为其分配新的提供方 UUID 并重新登记回调。状态密钥轮换会使在途流程失效，需统一更换并请用户重新发起。配置变更后由所有者重新启用，成员通过 OTP 重新关联。账号、邀请、组织成员与独立工作区授权不因轮换而更改。

回退时先逐组织通过 OTP 停用，确认新的企业登录和旧 Cookie 均被拒绝、OTP 与组织权限仍可用，再移除企业登录配置。保留新增的数据库结构、审计和身份归属记录。降级至无法识别 OIDC 会话的旧二进制前，暂缓流量切换，确认 `momo_oidc_approvals` 无 `enabled=true` 行，并核对以下查询为 `0`。如仍有残留，在受控维护事务内只删除符合此条件的会话，复核后再切换。这样可避免旧程序误把组织限定会话当成普通登录。

```sql
SELECT count(*) FROM "session" WHERE "oidcLinkId" IS NOT NULL OR "oidcEpoch" IS NOT NULL;
```

本地隔离验证步骤见 [OIDC 验收](../../docs/verification/momo-oidc.md)。

## API

邮箱认证由 Better Auth 的 `/api/auth` 路由提供：

| 方法与路径 | 输入或返回 |
| --- | --- |
| `POST /api/auth/email-otp/send-verification-otp` | `{email,type:"sign-in"}`；8 位验证码，10 分钟有效 |
| `POST /api/auth/sign-in/email-otp` | `{email,otp}`；创建验证邮箱账号或登录，设置 session Cookie；`set-auth-token` 响应头提供签名 Bearer |
| `POST /api/auth/sign-out` | `{}`；使当前 session 失效 |

以下路径统一前缀 `/api/platform/v1`，除设备自检外均要求已验证邮箱的账号登录：

| 方法与路径 | 行为 |
| --- | --- |
| `GET /session` | 当前用户、组织和会话过期时间；不隐式创建组织 |
| `GET /organizations` | 仅当前用户所属组织 |
| `POST /organizations` | `{name}`，创建组织并原子添加 owner |
| `GET /organizations/:id/members` | 组织成员可查看成员列表 |
| `PATCH /organizations/:id/members/:userId` | `{role}`；owner/admin 管理成员，仅 owner 能修改 owner |
| `DELETE /organizations/:id/members/:userId` | 移除成员，拒绝移除最后一位 owner |
| `GET /organizations/:id/invitations` | owner/admin 查看邀请 |
| `POST /organizations/:id/invitations` | `{email,role:"admin"|"member"}`，发送 7 天有效邀请；响应不返回 token |
| `DELETE /organizations/:id/invitations/:invitationId` | owner/admin 撤销待接受邀请 |
| `POST /invitations/accept` | `{token}`；仅已验证的收件邮箱可接受，一次性消费 |
| `GET /workspaces?organizationId=...` | 当前组织工作区 |
| `POST /workspaces` | `{organizationId,name,slug}`；owner/admin 登记真实元数据，状态为 `registered` |
| `GET /installations` | 当前用户全部未撤销设备优先返回（登记配额最多 100 台），另含最近登记的最多 100 条已撤销历史 |
| `POST /installations` | `{clientInstanceId,name,platform,appVersion?}`；返回设备与仅一次展示的 90 天凭据 |
| `POST /installations/:id/credentials/rotate` | 仅拥有者可轮换；旧凭据立即失效；再次轮换需等待 60 秒 |
| `DELETE /installations/:id` | 仅拥有者可撤销，凭据立即失效 |
| `GET /installations/self` | 仅接受设备 Bearer，账号 session 不可替代；兼容 `/v1/installations/self` |
| `GET /overview?organizationId=...` | 真实成员、工作区、当前用户活跃设备数量与组织审计事件 |
| `GET /model-service?organizationId=...` | 网关适配器返回的状态、模型和余额 |
| `GET /usage?organizationId=...` | 网关适配器返回的使用记录 |
| `GET /billing-accounts` | 当前用户的个人钱包和可访问组织钱包 |
| `GET /billing-accounts/:id` | 选定账务账号的实时状态与原生额度 |
| `POST /billing-accounts/:id/activate` | 管理员显式激活钱包，返回可查询的操作 |
| `GET /billing-accounts/:id/models` | 选定钱包的授权模型，支持 `limit` / `cursor` |
| `GET` / `POST /billing-accounts/:id/keys` | 管理员分页读取密钥或提交带 UUID 的创建意图 |
| `GET /billing-accounts/:id/operations` / `GET /billing-accounts/:id/operations/:operationId` | 查询持久操作元数据 |
| `POST /billing-accounts/:id/operations/:operationId/delivery` / `POST /billing-accounts/:id/operations/:operationId/acknowledge` | 发起用户取回短期密钥并确认交付 |
| `DELETE /billing-accounts/:id/keys/:keyId` | 管理员请求可重试撤销；网关确认前返回 202 |
| `GET /billing-accounts/:id/usage` / `GET /billing-accounts/:id/usage.csv` | 选定钱包的已结算用量分页和单页 CSV 导出 |

业务错误使用 `{error:{code,message}}`。不可访问的组织或他人设备返回 404；已知组织内的角色不足返回 403。认证库的错误使用其自身协议。

平台仅公开上表的验证码发送、验证码登录、退出，以及 `GET /api/auth/get-session` 认证接口；发送验证码仅允许 `type: "sign-in"`。其他 Better Auth 插件能力没有自动公开，避免从未协调的入口修改登录挑战。

## Cloud home 操作员登记

`scripts/cloud-home.ts` 支持 `register`、`rotate`、`revoke`、`set-models`、`clear-models` 和 `status`。先应用数据库迁移；命令不会自动部署机器、创建原生钱包或启动模型转发。

```sh
node --experimental-strip-types apps/platform/scripts/cloud-home.ts status \
  --database-url-file /absolute/private/database-url \
  --input /absolute/private/cloud-home-input.json
```

数据库 URL、输入 JSON、运行时加密密钥均须放在当前操作员拥有的绝对路径普通文件中，权限为 `0600`，不接受符号链接。`register` 和 `rotate` 使用 `MOMO_PLATFORM_RUNTIME_KEY_FILE` 指向的规范 32 字节 base64url 加密密钥。`register` 同时要求 `MOMO_PLATFORM_CLOUD_HOME_ZONE` 为操作员控制的 DNS 后缀，公共地址必须是该后缀或其子域的规范 HTTPS origin。`set-models` 复用 `MOMO_PLATFORM_GATEWAY_ORIGIN` 和 `MOMO_PLATFORM_GATEWAY_CREDENTIAL`，核对已启用钱包的真实模型目录。

| 命令 | 输入 JSON 的精确字段 |
| --- | --- |
| `register` | `machineId, publicOrigin, machineToken, bootstrapSecret`，个人附 `role:"home", ownerUserId`，团队附 `role:"team", organizationId, teamId` |
| `rotate` | `machineId, expectedGeneration, machineToken, bootstrapSecret` |
| `revoke` | `machineId, expectedGeneration` |
| `set-models` | `machineId, expectedGeneration, expectedModelEpoch, assignment`；assignment 使用已有模型目录、额度和 TTL 合约 |
| `clear-models` | `machineId, expectedGeneration, expectedModelEpoch` |
| `status` | `machineId` |

机器凭据由操作员安全生成，格式为 `mch_` 加 32 随机字节的无填充 base64url，登记后 90 天过期。重复登记必须匹配原始所有权、origin、机器凭据、根密钥及加密密钥。轮换须提供新机器凭据并保持原 bootstrap secret；根密钥更换需要单独协调运行时部署，此命令会拒绝直接替换。精确重放刚完成的轮换可恢复状态，其余过期版本写入返回 `cloud_home_changed`。`status` 返回公共摘要及 `modelEpoch`，不输出秘密。

撤销保留不可复用的机器记录。所有权不可转移；需要新机器 ID 和显式分配给新所有者的数据卷。组织成员移除、角色变更和接受邀请加入会在原事务内提升相关团队机器的访问/模型版本并排入已有撤销队列。模型分配清除后保留版本历史；重新分配继续递增。

Cloud home 后端还提供 `/api/cloud/momo/v1/self`、`/self/roster` 和 `/gateway/:machineId` 的模型入口。机器使用专用 `mch_` 凭据，自检返回最长 60 秒的身份租约；只有模型就绪时才附带可复用、最长 20 分钟的 `mchm_` 令牌。个人机器使用个人钱包，团队机器使用组织钱包。原生密钥由已有持久工作器统一创建、交付、续期和撤销；详情与隔离验证命令见 `docs/verification/momo-cloud-home.md`。

用户配对、运行时接入与浏览器验收仍属于后续任务。登记成功、有效机器身份或 `pending` 状态不能视为完整 Cloud home 功能已经交付。

## 当前边界

这一步完成独立平台账号、组织权限、邀请、工作区登记和设备管理的基础。工作区尚未创建服务器或容器，不会显示为已运行。设备 API 已具备凭据机制，现有桌面端的账号绑定和回调接入属于后续工作。

默认未配置模型网关时返回 `unavailable`。启用独立管理入口后，只有显式激活才会创建 New API 普通钱包。钱包 ID 与密钥 ID 的网关侧映射留在服务端。额度与用量使用 New API 的精确原生单位字符串和换算比例；未配置显示货币。组织成员可读取该组织的模型和用量，只有管理员和所有者可以激活及管理密钥。获取密钥额外绑定最初发起人，交付响应禁止缓存；平台不保存明文或密文。撤销会持久重试，直到网关确认。保持网关服务身份和数据库稳定，凭据只配置在平台进程，不传给控制台。管理入口应由私网保护且不转发到公开模型监听器。

本服务当前没有支付、订单、运行时凭据或桌面模型桥入口。原 `enterprise/` 尚未替换或删除。

The [isolated MoMo Cloud acceptance recipe](../../docs/verification/momo-cloud-home-models.md) documents the account
console handoff, machine/member revocation, native model delivery, Linux package
boundary and deployment/rollback order. Its complete qualification is required
before advertising an enrolled Cloud as ready.
