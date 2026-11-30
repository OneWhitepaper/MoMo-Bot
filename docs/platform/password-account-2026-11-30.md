# MoMo 邮箱密码账号与 New API 接入

2026-11-30（Asia/Shanghai）。用户确认使用邮箱和密码登录，验证码仅用于注册和找回密码。本轮接线已完成同一源码候选的隔离联合验收，并于 15:45:21 更新服务器，随后替换并启动 macOS arm64 安装版。原 OTP 演示记录作为历史保留，不再用其证明本轮密码流程。

## 当前使用

双击 `/Users/zizimutou/Applications/启动 MoMo bot.command`，保持 SSH 转发可用。当前安装版启动后已实际看到中文独立页面：邮箱、密码、登录、注册账号、忘记密码；尚未登录时主应用不挂载，登录后进入主界面，退出后回到登录页。

控制台入口仍为 `http://127.0.0.1:13001/login`，New API 为 `http://127.0.0.1:18803`。这些地址依赖本机 SSH 转发，没有开放公网管理端口。

- 新账号在“注册账号”填写用户名、邮箱、密码和注册验证码。用户名为 3–20 个英文字母、数字或下划线，首字符为字母或数字。新密码至少 8 个 Unicode 字符，最多 72 个 UTF-8 字节；邮箱最多 50 个字符。
- 此前仅使用 OTP 的 MoMo 账号，用原邮箱在“注册账号”设置首次密码，复用原 MoMo 用户和个人钱包，不增加第二份余额。
- 日常登录只填邮箱和密码，不发送验证码。忘记密码通过验证邮箱设置新密码，不自动登录。
- 同一邮箱、密码可登录对应的原生 New API 普通用户。模型分组、可用模型、余额和实扣均属于同一个原生 User ID。零余额仍能登录，调用模型需要该用户有可用额度。

## 接线与授权

桌面独立入口通过原 preload／IPC 交给主进程。密码只在请求内存中使用；平台通过原生 New API 密码登录验证，不保存另一份密码。平台会话保留原 BetterAuth 机制，个人钱包映射保留现有唯一关系。

网关新增 `identity:read` 和 `identity:write` 管理 scope，仅在私有管理监听中使用。受管钱包绑定邮箱及设置密码时，保留原 User ID、Quota、Group 和既有 Token；事务内保留普通用户、启用状态、邮箱唯一性、MFA／Passkey 拒绝检查及原生密码策略。精确重试使用 HMAC 指纹，不保存明文密码或普通密码摘要。可重现接入源码在 `deploy/gateway/identity-overlay/`，原网关许可和授权边界保留。

注册／找回证明记录绑定邮箱、用途、短期操作 ID，成功后删除，已消费验证码不可重放。注册写入的响应丢失时，恢复后仍验证当前原生密码与额外认证要求，避免旧证明绕过后来改密。找回密码按首次操作时间撤销旧 MoMo 个人托管 Key 和平台会话，再更新原生密码；失败恢复不会撤销其后新建会话。原生密码重置同步使旧原生会话失效。

桌面旧会话失效后停止个人模型；只有重新认证为同一邮箱、平台 User ID 和个人钱包，确认撤销旧 Key 后，才保存并启用新会话。恢复记录仍使用既有加密文件。跨账号恢复拒绝，不降级明文保存。

## 同一候选实际验收

完整机器结果见 [receipt.json](../verification/evidence/momo-password-account-2026-11-30/receipt.json)。所有 36 个改动／配置输入在本轮联合前后保持相同，运行时构建复用未改动的 0.1.187。

| 流程 | 实际结果 |
| --- | --- |
| 注册与原生身份 | 临时 PostgreSQL、原生网关和实际客户端注册；原生同邮箱密码登录，User ID 等于原个人 wallet ID；零余额登录成功 |
| 模型与实扣 | 既有驱动经原生网关调用合成上游；同钱包从 1,000,000 降为 999,951，消费记录 49 点 |
| 控制台 | 生产 Nuxt 构建通过真实 Cookie 登录，读回上述同一余额；注册、中文密码、找回密码、新密码重登、退出重定向成功；浏览器无 page error |
| 桌面 | 生产 gate、组件、preload、账号控制器和实际 utilityProcess 联合完成注册、主界面、模型对话、退出、密码重登；退出后主页卸载、凭据删除、运行时模型移除 |
| 跨端重置 | 保持桌面签入和现存模型 Key，从外部重置密码；旧平台 bearer、旧桌面 Key、旧原生会话均 401，新密码通过同账号清理恢复并保留原余额 |
| 隔离与清理 | 非本地页面无账号 bridge；无桌面凭据写入为 403；临时 PostgreSQL 容器、Electron、utility、私有 HOME／运行时和 console 子进程清理 |

另通过定向平台、原生 Go、客户端／IPC、DOM 检查及独立复核，修复了证明重放、恢复误撤新会话、恢复入口禁用、中文密码策略不一致等实际问题。测试数量不代替上表完整流程。

复现需已有 Docker、Electron 和网关候选。构建控制台与服务器后执行：

```sh
OMB_VERIFY_PLAYWRIGHT=/absolute/path/to/playwright/index.mjs \
OMB_VERIFY_BROWSER_CHROME=/absolute/path/to/chrome \
node --experimental-strip-types scripts/platform-runtime/personal-account-fixture.ts \
  /absolute/path/to/momo-identity-gateway --console --ui
```

截图均为合成账号：[控制台登录](../verification/evidence/momo-password-account-2026-11-30/console-login-light.png)、[窄窗口登录](../verification/evidence/momo-password-account-2026-11-30/desktop-login-dark-narrow.png)、[桌面个人模型](../verification/evidence/momo-password-account-2026-11-30/desktop-account-light.png)。不把抓帧尚未更新的登录截图记为浅色验证。

## 部署与保留边界

服务器 gateway／platform／console 已切换到 `/opt/momo/releases/account-password-20261130-1da3961a`。迁移 24 条全部复用，新增 0 条。平台、登录页和网关均实际返回 200；部署检查只读，没有创建真实测试账号、修改真实钱包或发送验证对话。`momobot` PID 17242 保持，9 个任务所在运行时未替换或重启。

私有备份在 `/var/backups/momo/account-password-20261130-1da3961a/`，含旧 unit／配置、PostgreSQL dump 和停写 SQLite。服务器启动失败分支恢复旧程序／配置；本次未触发回退。未将回退脚本复核算作真实故障演练。

Mac 安装位置 `/Users/zizimutou/Applications/MoMo bot.app`，ASAR SHA-256 为 `8a74f2c88aefb1291c43f5bb746e253240dc11d9b61a3109e14a24850cbb9110`，与已检查的候选一致。旧程序和 profile 归档在 `~/Library/Application Support/MoMo bot/upgrade-backups/2026-11-30-password-login/`。已实际启动完整安装版，观察到中文登录入口；真实用户的首次注册／登录仍由用户操作。

- 仅在 New API 独立预先创建、尚未绑定 MoMo 的账号不会按邮箱自动导入或替换钱包。管理员账号同样不转成普通 MoMo 账号；安全导入需单独实现。
- 原生 MFA／Passkey 用户的简化流程拒绝，不绕过额外认证；本轮未实现其 MoMo 交互页面。历史短密码及超过 72 字节的独立原生账号不属于本轮导入范围。
- QQ SMTP 的实际收件复用同日独立记录。本轮联合使用合成邮箱、合成充值和假模型上游，没有证明 OmniFlow 当前可用或实际充值闭环。
- 系统 safeStorage 的独立账号验收继续暂缓；合成存储通过不代替 OS 专项。安装包仍未签名、公证。
- 桌面账号与个人服务器设备配对仍是两种权限，登录不自动取得另一工作区的访问权。
- 企业自主替代、企业托管、支付和新版连续 24 小时观察的原有状态不变。

## 邮箱与旧用户名冲突修复

2026-11-30 17:33:45（Asia/Shanghai）完成用户确认的冲突修复。原生登录使用 `username = 输入 OR email = 输入` 查询：旧用户 4 的用户名恰好等于注册邮箱、email 为空，新 MoMo 用户 5 的 email 为该邮箱，导致登录先命中旧用户；空 email 响应又被平台误报为“额外验证”。这不是要求在其他入口重复注册。

保留已绑定 MoMo 的用户 5 及其钱包；旧用户 4 仅改为独立用户名，账号及全部数据保留，没有合并或删除钱包。线上只读检查确认该邮箱现唯一命中用户 5，未代替用户进行真实登录。

平台解析原生登录响应时，现仅将明确的 `require_verification: true` 或 `require_2fa: true` 识别为登录挑战；空 email、未知成功响应及非 401／429 的 HTTP 错误返回服务不可用，保留原生额外认证要求。当前 platform 使用 `/opt/momo/releases/account-login-fix-20261130-a7d30771`，gateway 和 console 仍使用 `/opt/momo/releases/account-password-20261130-1da3961a`。

隔离联合流程、同邮箱与旧用户名冲突复现，以及 30 条定向回归已通过。修复与检查记录见 [receipt.json](../verification/evidence/momo-account-login-collision-2026-11-30/receipt.json)。上述结果不代替用户三端实际登录确认。

## 个人钱包零额度提示修复

2026-11-30 19:21:29（Asia/Shanghai）更新并重新打开桌面端。已登录账号在钱包额度不足 1 quota 时，显示“模型额度不足”及“账号已登录，但模型额度不足。请补充额度后点击刷新。”，保持原界面布局。此前通用连接失败提示误把零额度描述为需要刷新重试；此分支尚未请求模型目录或申请模型凭据。

额度检查与运行时停用保留；零额度不会得到模型授权。现有隔离桌面流程确认零额度状态正确显示，测试钱包补充合成额度后，同一账号刷新、实际 utilityProcess 对话及同钱包扣费成功；其他连接故障继续显示原失败提示。线上仅只读确认用户 5 的额度为 0、模型 Key 为 0，没有为真实钱包补额或发送测试对话。

当前 macOS 安装版 ASAR SHA-256 为 `3c4c9527fecd038138c87920ebf610465a3cca6bccfbd6d57364682e2d9154a2`。原安装版保存在 `~/Library/Application Support/MoMo bot/upgrade-backups/2026-11-30-quota-message/`；安装操作未修改桌面 profile。此次未变更服务器程序。验收及安装记录见 [receipt.json](../verification/evidence/momo-account-quota-message-2026-11-30/receipt.json)。

## 注册用户名与三端同步

2026-11-30 20:45（Asia/Shanghai）完成用户名候选的服务器更新和 macOS 安装版替换、重启。最新证据见 [receipt.json](../verification/evidence/momo-registration-username-2026-11-30/receipt.json)。上文组件路径、安装摘要和额度读数保留为各次操作当时的历史记录。

桌面与控制台注册均必填用户名，去除首尾空白，保留大小写；用户名遵循 `^[A-Za-z0-9][A-Za-z0-9_]{2,19}$`。注册会同步原生 New API 的 `username`、`display_name` 及平台的用户名称，保持同一个原生用户和钱包。桌面设置显示该名称与邮箱。日常 MoMo 登录仍用邮箱和密码；原生 New API 可用同一账号的用户名或邮箱登录。找回密码不修改用户名，已有账号不自动改名。

用户名占用或与其他账号邮箱别名冲突会明确拒绝。注册证明绑定第一次提交的用户名；需要换名时重新获取验证码，不放宽身份检查。成功前不写入已完成注册标记，避免用户名冲突后无法重新注册。网关找回密码操作保持原有四元素重试指纹，只有注册指纹加入用户名，保留部署前未完成操作的兼容性。

同一源码候选完成隔离联合验收：桌面注册与用户名显示、原生用户名／邮箱登录命中同一用户、控制台读取同钱包、模型对话实扣、跨端重置、退出与凭据清理。合成钱包从 1,000,000 降为 999,951，扣除 49 点；此结果不证明实际付款或外部模型渠道当前可用。注册截图见 [registration.png](../verification/evidence/momo-registration-username-2026-11-30/registration.png)。32 个本地改动源码输入在联合验收前后相同；平台、控制台、桌面构建和 Linux bundle 启动通过，独立复核发现的问题均已修复并回归。Go 三数据库与最后指纹兼容修复的 SQLite 回归范围分别保留，不合并成未执行的最终三数据库全量复测。

服务器 gateway、platform、console 当前使用 `/opt/momo/releases/account-username-20261130-717185a7`，私有备份为 `/var/backups/momo/account-username-20261130-717185a7`。24 条迁移未变化，新增 0 条；三服务及本机 SSH 转发健康检查返回 200。个人运行时 `momobot` PID 17242 保持，真实用户、钱包和模型未用于验证。

当前安装版 ASAR SHA-256 为 `a6777da494edaca677eb832ac00a78bbd94cff3a59942f1032bb00677f8e565a`，与检查过的候选一致；旧程序保存在 `~/Library/Application Support/MoMo bot/upgrade-backups/2026-11-30-registration-username/`。安装未修改 profile。完整安装版已启动；真实注册和登录由用户操作，系统 safeStorage、签名公证及其他暂缓项范围不变。

## 旧账号用户名显示与设置导航

2026-11-30 20:57（Asia/Shanghai）修复账号卡片和设置左侧入口的用户名显示。旧账号的平台名称可能为空，而导航原先只保留邮箱。现在个人账号会话从当前用户的密码身份、个人账务账号和网关钱包的精确绑定中，只读取得 New API 用户名；再核对原生外部账号、钱包和邮箱。网关不可用或身份不匹配时回退原名称。OIDC 名称、用户 ID、权限、钱包及本机个人资料不变；此读取不改数据库，不自动重命名已有原生账号。

账号卡片优先显示用户名并保留邮箱，左侧“你的账号”入口优先显示用户名。旧账号仍可能显示系统生成的 `mm_…` 用户名，本机个人资料昵称为独立字段。隔离回归和联合流程实际覆盖平台名称为空后的刷新、同用户及同钱包、跨端登录与模型扣费、用户名推送更新和退出清理；身份不匹配及网关暂不可用不泄漏其他账号名称。证据见 [receipt.json](../verification/evidence/momo-account-display-2026-11-30/receipt.json)。

平台当前路径为 `/opt/momo/releases/account-display-20261130-ce2fc9e8`，仅重启平台，gateway、console 和 `momobot` PID 保持。平台 bundle SHA-256 为 `ce2fc9e8d439a4f7d2d3a801bdce63ad4ef2e26bd0bd1bd080e4578fd7e20955`。桌面安装版已替换并重新启动；本轮 UI 在 ASAR 外，已逐项核对安装版 UI 内容与候选相同，且与上轮 UI 有变化。旧程序保存在 `~/Library/Application Support/MoMo bot/upgrade-backups/2026-11-30-account-display/`。真实账号未用于验证请求。

## 修改用户名并同步三端

2026-11-30 21:40（Asia/Shanghai）完成服务器 gateway／platform 更新和 macOS 安装版替换、正常退出及重新启动。设置 → 你的账号 → MoMo 账号现提供“修改用户名”：输入新用户名和当前密码，保存后同步原生 New API 的 `username`／`display_name` 与 MoMo 平台 `user.name`，桌面卡片及左侧账号入口更新；已打开的控制台、New API 页面刷新后读取新名称。用户名规则与注册一致，保留大小写；本机“你的名字、照片和关于你”仍为独立个人资料，不随账号用户名修改。

平台只接受当前会话的用户名与当前密码，从已认证用户的密码身份、个人账务账号、网关钱包精确绑定定位原生用户，不接受前端指定其他用户或钱包。先通过原生登录验证当前密码及同一原生 ID／邮箱，再核对私有身份接口的账务账号、钱包与邮箱。改名和找回密码按邮箱串行协调。网关事务仅更新用户名和显示名称，复用现有用户名占用锁；与其他用户名或邮箱登录别名冲突时拒绝，保留普通用户、启用状态及额外认证限制。改名已执行而响应丢失时，同名重试仍须复核当前密码，再补齐平台名称。

同一候选的隔离流程已完成：桌面表单改名、零额度改名、已接通模型后的改名、原生新用户名登录、旧用户名拒绝、原有原生会话继续有效、平台名称与原钱包一致、控制台密码登录及同钱包、实际 utilityProcess 对话、跨端密码重置和退出清理。改名本身不改变密码、邮箱、用户 ID、钱包、模型 Key 或额度。联合中合成模型显式调用扣除 49 点，剩余 999,951；桌面启用模型还可能产生现有后台模型调用，因此表单改名前后余额断言在零额度阶段执行，已接通模型后的独立客户端仍验证原凭据与额度保持。未修改真实账号名、真实钱包或使用真实模型做测试。

最新证据见 [receipt.json](../verification/evidence/momo-username-rename-2026-11-30/receipt.json)，编辑界面见[截图](../verification/evidence/momo-username-rename-2026-11-30/desktop-username-editor.png)。最终 34 个改动源码输入在联合前后保持一致；网关 SQLite／MySQL 8.4.13／PostgreSQL 18.6、定向平台与桌面回归、类型、lint、国际化检查、构建和独立复核通过。隔离数据库容器和 Electron／utility 进程已确认清理。

服务器 gateway／platform 当前使用 `/opt/momo/releases/account-rename-20261130-0523e98b`，私有备份为 `/var/backups/momo/account-rename-20261130-0523e98b`，含旧 unit／配置、PostgreSQL dump 和停写 SQLite。24 条迁移与配置保持；console PID 21136 和个人运行时 `momobot` PID 17242 保持。三个本机转发入口只读检查均为 200，未把部署健康检查算作真实用户改名验收。

macOS 安装位置仍为 `/Users/zizimutou/Applications/MoMo bot.app`，ASAR SHA-256 为 `722a622133e5a8c62dccda634b7097414e1d4b6ccff0155173320163f022bb43`；安装版 ASAR、独立 UI 与服务器资源完整清单均匹配已检查候选。旧程序保存在 `~/Library/Application Support/MoMo bot/upgrade-backups/2026-11-30-username-rename/`，安装器未改写 profile。完整安装版已打开账号设置并确认中文“修改用户名”按钮可见，真实账号的新名称由用户自行填写。系统加密独立账号验收、签名公证及既有企业功能暂缓项保持原状态。
