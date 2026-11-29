# 个人常驻演示证据

本目录只记录同一固定候选在专用服务器与测试数据上的结果。模型为合成上游；真实 OmniFlow 调用失败，24 小时观察尚未结束。

| 文件 | 对应结论 |
| --- | --- |
| `manifest.json` | 固定候选、各 JSON 回执和两轮独立复核的字节数与 SHA-256 |
| `desktop-offline-confirmation.json`、`offline-scheduled-confirmed.json` | 精确桌面进程退出，以及随后真实到期完成的文本任务 |
| `offline-approval-wait.json` | 需要文件工具授权的任务等待，未放宽审批；与自动完成样例分别记录 |
| `process-crash-recovery.json`、`process-recovery-scheduled-result.json` | systemd 自动恢复，以及恢复后的实际到期执行 |
| `host-reboot-before.json`、`host-reboot-after.json` | boot ID 改变、六服务自启、同环境与历史保留、停机到期任务补跑 |
| `restore-final-events.json` | 最终持久目录恢复、任务全暂停、重新接入模型后显式启用并实际到期完成、目标停止 |
| `restore-content-readback.json` | 两线程七条原消息和三份样例文件一致；识别恢复后新任务生成的报告消息 |
| `fixed-file-result.json` | 一次 MCP 实际写入的外部样例文件；此路径不包含在工作区备份内 |
| `real-upstream-blocker.json` | 真实 OmniFlow 限流错误；不能认定真实模型接入成功 |
| `observation-start.json`、`observation-first-result.json` | 24 小时观察开始和首条成功记录；不是满时长结果 |
| `unpaired-access-denied.json` | 同一转发的未配对浏览器请求 bots/routines 均为 401 |
| `sample-task-success.json`、`sample-fixture-initial-failure.json` | 真实文件读取、一次授权、合成汇总、两条网关消费记录共记 6 点（无钱包余额前后对账）和原会话报告；首次 fixture 解析失败单列保留 |
| `inflight-recovery-before.json`、`inflight-recovery-after.json`、`inflight-recovery-completed.json` | 实际模型请求中途 SIGKILL，经 systemd 恢复同 run/thread，恢复后首次请求该次读取的 Ask 授权，获准后完成；不保证任意外部副作用恰好一次 |
| `recovery-semantics.json`、`openai-tools-regression.json` | 未改动冻结源码的既有隔离测试范围及原始日志摘要；超 12h Missed 使用测试时间构造 |
| `observation-desktop-disconnect.json`、`observation-desktop-reconnect.json`、`observation-service-recovery.json`、`observation-window-progress.json`、`observation-closeout-progress.json` | 正式窗口内的离线、恢复和实际到期记录，以及截至快照时间的进度；不是 24h 结束结果 |
| `sample-fixture-cleanup.json` | 临时样例 provider 已停止，专用任务/MCP/渠道/Key 停用；主服务和原观察仍运行 |
| `real-model-authorized-probe.json`、`real-model-502-diagnosis.md` | 用户解除本轮费用上限后的单次真实请求返回502；网关关联日志与只读诊断，真实模型仍未通过 |
| `observation-authorized-closeout-progress.json` | 06:42同候选约5.885h，12/12自动Scheduled完成，无漏跑/重复；不是满24h结果 |
| `real-model-catalog.json` | 同凭据模型清单读取 200；不代表真实推理可用 |
| `runtime-flow.json` | 本轮 bot、thread 与 routine 标识；旧失败或取消记录不算作通过 |
| `ui-created-routine.json` | Electron 原界面保存的一次性任务，真实到期完成；未调用立即运行 |

[首次独立复核](independent-review.md)和[合成样例与恢复复核](closeout-independent-review.md)分别保留其复核时点的结论；后者指出的审批与记账措辞已修正，新增回执已纳入清单。

原始备份、恢复密码、模型密钥、SMTP 邮件及会话 Cookie 保留在服务器私有目录，不在本目录中。首次 `/tmp` 恢复目录已随主机重启清理；最终验收采用 `restore-final-events.json` 指向的持久目录，不拼接两个恢复运行的结果。

[授权与502追加复核](authorized-closeout-review.md)核对了费用授权更新、单次502和06:42观察快照；真实模型、满24h读回及最终复核仍保持开放。追加复核提出的内部进度历史措辞已经明确标注为06:35历史状态。
