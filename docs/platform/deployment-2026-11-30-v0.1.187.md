# MoMo 0.1.187 桌面与个人服务器部署

2026-11-30（Asia/Shanghai）。产品源码为 `f8ec05bf6461757835a798edce5201a652468581`，分支 `codex/upstream-v0.1.187`。本记录承接[上游兼容同步](upstream-sync-2026-11-30.md)，记录实际安装、启动和服务器切换，不将部署成功扩展为所有外部服务验收通过。

## 实际运行结果

| 部分 | 部署结果 |
| --- | --- |
| macOS arm64 桌面 | 已安装并启动 `/Users/zizimutou/Applications/MoMo bot.app`，版本 0.1.187；完整打包主程序与嵌入服务实际运行 |
| 桌面界面 | 实际观察新版设置版本、账号邮箱验证码表单和原有会话；恢复简体中文，未向日常会话发送验证消息 |
| Linux 个人服务 | `momobot.service` 于 12:27:18–12:27:26 切换至 `/opt/momo/releases/personal-0.1.187-f8ec05bf`，固定 Node 24.13.0，账号 `momo-runtime` |
| 数据保留 | 工作区仍为 `/var/lib/momo-runtime/personal-demo`；9 个任务、1 个启用任务及任务定义摘要保持；切换前后 179 条 messages、41 条 thread_state、40 条 assignments、164 条 assignment_events 保持，SQLite quick_check 通过 |
| 运行检查 | 两端 health 均返回 0.1.187，Doctor problems 为空；六个服务器服务均 active、enabled，控制台首页、模型页、New API 首页及平台 `/healthz` 可访问 |
| 访问控制 | 无会话的浏览器特征请求访问两端 `/api/bots`、`/api/routines` 均为 401，外站 Origin 为 403；无浏览器特征的本机命令行使用原 loopback owner 规则，不将其 200 误记为浏览器放行 |

桌面安装后重新通过内容检查：365 个 ASAR 文件、2,343 个服务器文件；ASAR SHA-256 为 `1db181dcc37199a271217a653a5505782d9e9f5433c1207511a49741162258b2`，与原冻结候选一致。桌面目前使用自己的本地工作区；查看服务器任务仍需打开已配对的服务器工作区，桌面账号登录不等同服务器设备配对。

## 启动与连接

双击 `/Users/zizimutou/Applications/启动 MoMo bot.command`。脚本先检查 SSH 通道，需要时在终端提示服务器密码，再带上 MoMo 账号和模型服务地址打开桌面。脚本不保存密码；直接从 Finder 打开 `.app` 不保证带上这些环境配置。部署时仍使用测试邮箱；同日后续已接通 QQ SMTP 并确认真实收件，见[SMTP 接入记录](smtp-2026-11-30.md)。

本轮 SSH ControlPath 为 `/tmp/momo-upgrade-20261130-ssh.sock`；主机校验继续使用原固定 known_hosts。转发仅绑定 Mac 回环地址：18799 → Linux 8799、18802 → 8802、18803 → 8803、13001 → 3001。服务器端口没有作为公网管理入口开放。当前桌面本地服务使用 28799，这是本次启动选择的空闲端口，不是固定启动约定。

原 `/Applications/OpenMausBot.app` 进程与其 8799 服务未操作。旧 MoMo 开发进程已退出，旧源目录 `/Users/zizimutou/Protect/MoMo-bot` 保留。

## 隔离功能验证与复用范围

Linux amd64 新包 SHA-256 为 `85e0bfb8e104c24255f0ebafa0b82c317db44cf059fa1387d2c4f24cfbe1d9e1`。现有构建脚本装配当前 UI、server、skills 及同版 native 依赖，没有新增产品运行基础设施。

同一固定包先在非 root、只读程序树、禁网的独立容器中运行，再以服务器实际 Node 24.13.0、`nobody` 账号和临时 HOME／数据目录验证：native 依赖实际加载，合成对话完成，一次性任务自动到期完成（`manual: false`），重启后同一会话与任务运行保留，格式为 2。确切容器、两个服务器 fixture 目录与所属子进程已清理。准备阶段失败及原因保留在原始日志，没有算作通过。

此前同一源码候选的 Electron 账号 → 平台 → New API → 合成模型 → 扣量 → 退出撤权流程继续复用；本轮实际日常桌面只做启动、界面和只读健康观察，不在用户日常数据里再创建测试对话。

平台后端与迁移产物经当前源码构建，与现役版本逐字节一致；Nuxt 浏览器资源及代理模块一致，完整 SSR 输出因生成标识等并不逐字节相同。平台、控制台和独立 New API 没有本次功能差异，复用现役部署，没有无必要地重装或迁移数据库。

## 备份与回退

切换前分别停止目标进程，保存完整停写数据及原服务配置。备份均在私有目录，归档权限 0600；未加入 Git。

| 备份 | 路径与 SHA-256 |
| --- | --- |
| Mac 工作区 | `/Users/zizimutou/Library/Application Support/MoMo bot/upgrade-backups/2026-11-30-v0.1.187/workspace-before.tar.gz`；`eadd3d80b6398a701c3e859dfd76c928a89e40dce51e564b7bfd592f106f7294` |
| Mac 桌面 profile | 同目录 `profile-before.tar.gz`；`08965deb44e6951179dc0c5a9011f284d1373fe95bb6e2794b3788d27888a856` |
| Linux 工作区及 unit | `/var/backups/momo/20261130-v0.1.187-f8ec05bf/`；`workspace-before.tar.gz` 为 `e10684a2685f3fc3e867c5833f3b3fdc2c4a25b50ea3dc5f500aef20689c1926`，同目录保留原 unit、drop-in 和收据 |

旧 Linux 程序仍在 `/opt/momo/releases/personal-20261130-843ffa3`。新数据格式已由 1 升为 2；回退到旧程序时必须停止新服务，先保留新数据，再成套恢复升级前数据和原服务配置。Mac 同样需要成套恢复旧工作区、profile 和旧程序，不能只换程序或降低格式标记。

本轮一次性运维脚本经独立复核，失败分支能保存失败数据并恢复旧程序／数据；实际成功切换未触发回退。通用 npm 升级器、整机掉电及脚本被强杀后的自动恢复未在本轮验收。

## 仍未完成的验收

- 真实 OmniFlow 模型历史返回 429／502，本轮未重试付费上游；合成模型验证不证明真实模型渠道可用。
- 部署阶段 SMTP 未验收，后续 QQ 接入另有记录；支付、企业托管身份服务和有效 admin 许可证仍缺或未验收。没有绕过既有审核拒绝或授权校验。
- 完整打包主程序已实际启动；OS safeStorage 独立专项、签名、公证、麦克风及屏幕录制授权仍未验收。
- 旧版本从 00:49:12 开始的观察保留为历史；0.1.187 于 12:27:26 完成切换，不能把跨版本记录拼成新版连续 24 小时通过。新版完整观察最早到 2026-12-01 12:27:26 后再核对实际运行记录。
- 企业自主替代与移除 `enterprise/` 继续延期，上游自动更新仍关闭。

机器收据见 [receipt.json](../verification/evidence/deployment-2026-11-30-v0.1.187/receipt.json)。原始部署、隔离结果及独立复核保存在工作区 `.omb-scratch/live-upgrade-2026-11-30/`；其中没有将日常会话或私有备份作为公开证据。
