# MoMo 桌面个人账号登录

同日后续已升级并部署独立邮箱密码入口，验证码仅用于注册与找回密码。最新完整联合结果、原生同一用户与钱包及跨端密码重置见[邮箱密码接入记录](../platform/password-account-2026-11-30.md)。下文为较早 OTP 候选的历史验收；其“正式 SMTP 尚未配置”等限制仅描述当时状态。

2026-11-30（Asia/Shanghai），按用户选择使用测试账号完成隔离演示。个人账号复用现有平台邮箱验证码、个人钱包和 New API 接口，不依赖 `enterprise/`、组织许可证或企业托管登录。

## 已接通的流程

首次引导中的“登录 MoMo 账号”会打开现有账号设置页。输入邮箱和八位验证码后，桌面显示平台确认的账号、个人钱包余额、可用模型和运行时就绪状态；无余额时仍可登录，模型保持不可用。补充测试额度后刷新即可使用模型。

账号会话只交给 Electron 主进程。主进程通过个人钱包接口取得限定模型、额度和期限的单独模型 Key；运行时只收到该模型能力，通过现有 OpenAI-compatible 驱动访问 New API。界面、浏览器存储和工作区配置不接收账号 bearer 或模型 Key。凭据保存成功后才确认一次性交付，运行时加载完成并经私有 utility 消息确认后才显示模型就绪。

正常账号刷新会重验身份、钱包和模型权限，同时保留同一有效 provider 和正在进行的调用。退出、取消、失效或模型权限不可用时停止对应个人模型；退出再撤销远端 Key、结束平台会话并删除本地凭据。远端清理未确认时保留加密清理记录，阻止混入另一个账号。

## 本轮实际验收

最终同一候选运行结果及源码绑定见 [receipt.json](evidence/momo-desktop-account-2026-11-30/receipt.json)。

| 流程 | 实际结果 |
| --- | --- |
| 邮箱验证码 → 个人钱包 | 真实平台和临时 PostgreSQL 完成签名会话；全新测试账号零余额仍登录成功 |
| 钱包 → New API → 模型响应 | 原生网关、现有 registry 和驱动返回合成上游的准确响应；钱包从 1,000,000 降至 999,951，实际消费记录为 49 点 |
| Electron 账号页 → 私有运行时 → 对话 | 生产组件、preload、账号主进程控制器与实际 utilityProcess 联合运行，完成一轮已落库的对话 |
| 退出与权限边界 | 个人运行时模型移除、凭据文件删除，原模型 Key 请求得到 401；远程页面没有账号 bridge，无桌面凭据的运行时写入得到 403 |
| 正常刷新不打断任务 | 使用真实客户端与 PersonalDesktopModels 的定向回归确认同一 provider、未中断的在途生成和后续完成；无效状态仍停止模型 |
| 原生推送与验证码输入 | push-before-invoke 的验证、取消及重新发码不保留旧验证码；错误验证码可继续修正 |
| 清理 | Electron、utility、网关及平台监听进程退出；精确 PostgreSQL 容器删除，私有 HOME、凭据和运行时副本移除 |

演示使用的邮箱为 `desktop-electron@example.test`。[账号页截图](evidence/momo-desktop-account-2026-11-30/connected.png)和[窄窗口截图](evidence/momo-desktop-account-2026-11-30/connected-narrow.png)来自最终候选。邮件收件箱、测试钱包加额、模型上游和 AES 存储适配器为合成依赖；测试钱包额度不是实际付款，合成响应不证明 OmniFlow 实际渠道可用。

本轮先修复真实联调暴露的固定 Origin 请求头和密钥交付窗口语义问题；独立复核再修复正常刷新中断任务、原生状态推送后旧验证码残留。相应定向测试、类型和 lint 检查通过，最后重新执行整轮 Electron／平台／网关联调。UI、客户端和运行时均完成独立只读复核及对应修复复核。

## 安装版接线

部署时由主进程的可信环境固定设置两个独立 origin：

```sh
MOMO_ACCOUNT_ORIGIN=http://127.0.0.1:18802
MOMO_MODEL_ORIGIN=http://127.0.0.1:18803
```

第一个是 MoMo 平台，第二个是 New API 原生模型中转；不能使用 New API 管理接口，也不接受路径、用户信息、查询或片段。使用 HTTPS 或准确的 HTTP loopback 地址。以上回环端口需要[个人常驻连接说明](../personal-always-on.md)中的 SSH 转发；界面不允许自行指定服务地址。

个人登录入口仅对配置有效的本地安装版启用；普通 Vite 开发窗口没有 Electron 拥有的运行时，不开放此桥接。主进程复用系统加密存储，独立保存为 `momo-account.bin`，系统加密不可用时拒绝保存，不降级明文。

本轮已构建本地 arm64 `.app` 候选，并用现有桌面内容检查器确认 ASAR、独立 UI、服务器资源和许可文件。准确位置和 ASAR 摘要见收据。候选未签名、未公证，也没有启动完整打包主程序；实际 Electron 验收使用生产账号组件和主进程控制器，不将其冒认为完整安装包启动验收。

## 复现

需要本机 Docker、已接受的原生网关 fixture 可执行文件和 Electron。先构建当前服务器，然后运行独立夹具：

```sh
pnpm build:server
MOMO_FIXTURE_ELECTRON=/absolute/Electron.app/Contents/MacOS/Electron \
  node --experimental-strip-types scripts/platform-runtime/personal-account-fixture.ts \
  /absolute/accepted-native-gateway --ui
```

脚本创建新的临时数据库、个人钱包、HOME、桌面 profile、网关和假上游，输出证据目录；`--ui` 使用真实生产 preload／组件／控制器和构建后的 utility 运行时，不操作日常应用或已部署的 24 小时观察进程。

需要亲自操作时，将 `--ui` 换为 `--interactive`。该模式直接展示独立的中文账号页，预填 `desktop-electron@example.test`，不自动发送或提交验证码。点击发送后，演示专用系统提示显示临时邮箱实际收到的八位验证码；手动验证成功后，夹具为该测试钱包补充一次合成额度并刷新模型状态。窗口标题为“MoMo bot · 测试账号登录演示”，关闭窗口后清理本次临时资源。该模式记录交互启动与关闭，不将启动成功记为自动流程验收通过，也不替换普通开发窗口或完整安装版。

## 保留的限制

- 用户选择本轮暂用测试账号。正式 SMTP 投递尚未配置。
- macOS 独立账号和真实系统加密专项按用户要求继续暂缓；合成 AES 通过不能代替 OS safeStorage 验收。
- 真实模型上游的可用性与完整安装包启动尚未在本轮验证；此前 OmniFlow 上游失败的记录不改写为通过。
- 本轮不改变个人服务器普通配对协议，不实施企业托管认证、支付或企业代码替代，也不重启现有 24 小时观察候选。
