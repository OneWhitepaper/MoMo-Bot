# MoMo 个人常驻演示：连接与操作

本轮使用普通个人工作区、原有定时任务和个人模型密钥，不依赖 `enterprise/`。Linux 上运行任务服务；Mac 上的独立演示窗口用于查看和操作。企业托管登录、Fleet、多租户、支付及企业代码替代不属于本轮交付。

## 连接服务器

服务器：`root@101.200.154.169:22`。当前通过 SSH 交互认证，没有新增私钥；密码仅在 SSH 提示中输入。主机指纹固定保存在：

```text
/Users/zizimutou/Protect/MoMo-bot/.superpowers/sdd/2026-11-30-personal-deploy/known_hosts
```

已有 SSH 通道可先检查：

```sh
ssh -S /tmp/momo-upgrade-20261130-ssh.sock -O check root@101.200.154.169
```

没有通道时，在 Mac 终端建立转发，并保持该终端运行：

```sh
ssh -N \
  -o UserKnownHostsFile=/Users/zizimutou/Protect/MoMo-bot/.superpowers/sdd/2026-11-30-personal-deploy/known_hosts \
  -o StrictHostKeyChecking=yes \
  -o ControlMaster=auto \
  -o ControlPath=/tmp/momo-upgrade-20261130-ssh.sock \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -L 127.0.0.1:18799:127.0.0.1:8799 \
  -L 127.0.0.1:18803:127.0.0.1:8803 \
  -L 127.0.0.1:13001:127.0.0.1:3001 \
  -L 127.0.0.1:18802:127.0.0.1:8802 \
  root@101.200.154.169
```

主机指纹不匹配时，先核对云主机身份，再更新固定记录。服务仅监听 Linux 回环地址；本机 HTTP 通过 SSH 加密传输，不是公网 HTTP 上线。

| 入口 | Mac 地址 | 用途 |
| --- | --- | --- |
| 个人工作区 | `http://127.0.0.1:18799` | 对话、任务、运行记录、工作区设置 |
| New API | `http://127.0.0.1:18803` | 模型渠道和原生钱包管理 |
| MoMo 控制台 | `http://127.0.0.1:13001` | 测试账号、个人钱包、平台管理的密钥及用量 |

平台 API 转发为 `http://127.0.0.1:18802`，通常由控制台访问。日常 Mac 应用的 `8799` 保留给原应用。

当前桌面已升级至 0.1.187 并启动。日常请双击 `/Users/zizimutou/Applications/启动 MoMo bot.command`，它会检查 SSH 转发，再带账号和模型服务配置打开 `/Users/zizimutou/Applications/MoMo bot.app`；需要认证时在终端输入服务器密码，脚本不保存密码。直接打开 `.app` 不保证带上这些配置。桌面默认是本地工作区，查看 Linux 任务仍需连接已配对的服务器工作区。

原独立 Electron 演示窗口的启动命令仍保留：

```sh
node /Users/zizimutou/Protect/MoMo-bot/.superpowers/sdd/2026-11-30-momo-personal-always-on/desktop-demo/launch.mjs http://127.0.0.1:18799
```

该窗口使用本轮独立演示资料目录。关闭窗口、退出客户端或断开 SSH 后，任务服务仍在 Linux；重新查看时需要恢复 SSH 通道和配对连接。

此前独立窗口已重新连接同一工作区并展示定时结果；控制台可查看平台测试密钥和实际测试用量，New API 首页可打开。离线调度、进程退出恢复、主机重启后续跑及独立目录备份恢复的记录见 [个人方案验收](verification/momo-personal-always-on.md)，本次新版切换的实际验证范围见[部署记录](platform/deployment-2026-11-30-v0.1.187.md)。

## 当前演示账号与模型

2026-11-30 已接入 QQ SMTP，用户已确认实际收件。随后已部署邮箱密码登录、注册和找回密码，见[当前账号操作与联合验收](platform/password-account-2026-11-30.md)。现用桌面与控制台使用同一 New API 用户的模型和余额；验证码仅用于注册和找回密码。此前仅 OTP 的 MoMo 账号用原邮箱在“注册账号”设置首次密码，保留原钱包；隔离验证邮件不能用于现役登录。

原控制台测试邮箱 `momo-demo@example.test` 保留为历史演示账号。`momo-mail` 仍只在回环 `2525` 保存旧测试收件，不再作为现役登录的发信服务；切换后的 `.test` 账号不能接收真实验证码。新邮箱不会自动继承演示账号的测试钱包、密钥或管理员权限。

测试个人钱包 ID 为 `6866e506-f718-401f-a2ac-1ebef6954c71`。演示额度是测试额度，不代表付款或充值成功。平台密钥已通过原账号登录、创建、交付和确认接口生成，私有交付文件为 `/etc/momo/platform-runtime-key.json`；密钥内容不写入文档、URL 或截图。控制台只展示通过平台创建并登记的密钥，直接在 New API 中创建的旧测试密钥不会自动进入该列表。

当前观察密钥只允许 `gpt-4o`，到期日为 2026 年 12 月 7 日。持续观察任务每 30 分钟调用一次合成模型；如需延长观察，应通过原平台流程创建并交付新密钥，再核对任务配置。

当前可演示的确定性模型使用合成上游，仅用于证明调度、转发和用量归属。真实 OmniFlow 渠道历史曾返回 `429`；用户解除本轮测试费用上限后，06:40 经 New API 的一次真实请求返回上游 `502 / Upstream request failed`。真实模型可用性尚未验收，需要依据 OmniFlow 关联错误诊断解除阻塞后完成真实任务。合成回复不能作为真实模型质量或业务可用性的证明。

## 配置任务和查看结果

1. 打开上述个人工作区，确认连接的是 Linux 演示实例，在模型设置中选择已授权的演示模型。
2. 在任务页创建任务，设置明确的执行内容和时间，时区使用 `Asia/Shanghai`。先对服务器上的专用样例资料运行一次，再启用日常安排。
3. 外部工具、文件路径、MCP 和 API 必须在 Linux 上可用；Mac 本地文件与授权不会自动同步。遇到授权提示，在工作区中处理；需要授权的任务不应记为执行成功。
4. 在任务页和 **Run logs** 查看开始时间、完成状态、结果与失败原因，并查看对应对话。可手动运行、暂停、调整时间后重新启用。
5. 关闭独立演示窗口，再重新连接核对到期记录。把计划时间与实际运行时间一并记录，不能仅凭服务存活判断任务完成。

## 已完成的资料任务演示

独立桌面中选择 **MoMo 资料汇总助手（合成模型）**，在自动化页打开 **读取专用样例资料并保存摘要（合成模型）** 的最近执行。已完成的运行会显示三条资料、合计 29.5、sampleId 和来源 SHA-256；另一次执行在模型响应前中断；同一运行恢复后首次请求本次读取授权，获准后完成。

样例通过只读 MCP 实际读取 `/var/lib/momo-personal-demo/sample-task/input.json`，经 New API 转发后保存到原会话与 Run logs。它使用独立合成 provider 做固定汇总，不能当成真实智能模型摘要。Ask 卡片的“允许一次”只适用于本次操作，后续缺少授权仍会等待；保持原权限，不开全局 Full Access。

样例 provider 是本轮临时验收进程，不属于开机服务；验收后已停止，并暂停样例任务、停用其 MCP、测试渠道和 Key，成功结果仍可查看。重新运行此隔离样例需重新启用这些专用连接；不要只点“立即运行”。日常使用应接入可用真实模型，再用自己的专用资料和批准的工具配置任务。不要把临时演示模型选为真实日常业务渠道。

## 服务和固定版本

在 SSH 登录后的服务器终端执行：

```sh
systemctl status momobot momo-gateway momo-platform momo-console momo-mail momo-synthetic-model --no-pager
systemctl is-enabled momobot
journalctl -u momobot -n 100 --no-pager
systemctl restart momobot
systemctl stop momobot
systemctl start momobot
```

`momobot` 为个人任务服务。其余服务分别提供 New API、业务后端、Nuxt 控制台、测试邮件收件箱和合成模型。

| 配置 | 本轮路径／值 |
| --- | --- |
| Node | `/opt/momo/node-v24.13.0-linux-x64/bin/node` |
| 固定运行时 | `/opt/momo/releases/personal-0.1.187-f8ec05bf/node_modules/momobot/cli.js` |
| 运行账号／时区 | `momo-runtime` ／ `Asia/Shanghai` |
| 工作区数据 | `/var/lib/momo-runtime/personal-demo` |
| 平台 PostgreSQL 14 数据库 | `momo_platform_personal_demo` |
| New API SQLite | `/var/lib/momo-gateway/personal-demo.sqlite` |
| 私有部署配置 | `/etc/momo/momo-*.env`，保留 `0600` |

平台与控制台使用同一冻结源码的独立包；权限修正版归档 SHA-256 为 `af1d552df962ab287078ce6884e6325bbb95a480d10857dbdfcce7c7d0cc02ce`。部署包中的公共目录为 `0755`、文件为 `0644`，归属 `root:root`；私有环境文件和邮件不能套用公共构建文件权限。

2026-11-30 12:27 已完成 0.1.187 实际切换。数据已升级为格式 2，旧 0.1.174 不能直接读取；回退必须同时恢复升级前数据和程序。停写备份、实际结果及限制见[本次部署记录](platform/deployment-2026-11-30-v0.1.187.md)。

更新时先导出工作区备份，安装到新的固定版本目录，停止目标服务并修改其 `ExecStart`，执行 `systemctl daemon-reload` 后启动和核对。保留旧包及对应数据备份；切回旧程序不能自动撤销数据库迁移。不要直接安装上游 `latest`。

## 导出与恢复

本轮已在持久目录 `/var/lib/momo-runtime/momo-personal-restore-zU8fz6` 完成独立恢复、原消息与文件比对和显式启用后的实际调度；目标进程已停止。以下是后续操作步骤。

1. 在连接本次 Linux 工作区的演示窗口打开 **Settings → Import & export → Export full backup**，输入备份密码并确认，保存加密的 `.ombbackup`。先停止会直接修改工作区文件的外部程序。
2. 在持久存储中准备同一候选的新独立数据目录及恢复实例，不使用重启可能清理的 `/tmp` 保存待验收数据。在恢复实例中选择备份、输入密码并核对预览；确认目标是可替换的恢复实例后，输入 **REPLACE**。
3. 按提示重启该恢复实例，再使用 **Retry** 完成连接。导入会替换目标工作区；旧目标保留在 `.backups/safety-<restore-id>/data`，核对结束前保留此副本。
4. 核对会话、任务定义、运行历史和样例文件。重新配置模型连接、配对及所需外部授权；备份不携带模型密钥、设备配对或外部 CLI 登录。
5. 恢复的定时任务和 webhook 保持暂停。核对模型、路径、时区及工具授权后，显式重新启用一个样例任务，观察一次实际触发，确认后再启用其他任务。

工作区备份不包含 New API SQLite、平台 PostgreSQL 或 `/etc/momo` 的私有配置；这些服务的数据需要分别备份。本轮 MCP 写入的 `/var/lib/momo-personal-demo/artifacts/verification.txt` 位于工作区外，同样不在工作区备份范围；新增样例输入目录 `/var/lib/momo-personal-demo/sample-task/` 也需单独保存。详见 [工作区备份规范](verification/workspace-backups.md)。

## 尚未关闭的交付条件

- 旧版持续观察开始于 **2026 年 11 月 30 日 00:49:12（Asia/Shanghai）**；12:27:26 已切换 0.1.187。旧记录继续保留，新版连续 24 小时最早在 **2026 年 12 月 1 日 12:27:26** 后核对；不能将两个版本拼成一次通过。每 30 分钟的合成调用记录仍需在到期后核对。
- 真实模型渠道调用仍待验收。用户已明确本轮真实测试不限制额度；06:40 单次真实请求返回 `502`，New API 日志确认来自 OmniFlow 渠道。没有继续盲目重试，需要上游脱敏诊断或已确认可用的模型配置；费用授权已不是阻塞。QQ SMTP 已另行接通并确认收件，演示钱包仍是测试额度。
- 企业方案继续保留在后续计划，本轮个人演示不计作企业代码替代完成。
