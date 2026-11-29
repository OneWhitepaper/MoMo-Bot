# 个人常驻演示独立复核

复核日期：2026-11-30。仅检查本轮脚本与已保存的脱敏证据；未访问远程主机、发起模型请求或修改产品代码。本次结论无新增阻断项。

## 已读证据

- `runtime-flow.json`
- `fixed-file-result.json`
- `desktop-offline-confirmation.json`
- `offline-approval-wait.json`
- `offline-scheduled-confirmed.json`
- `process-crash-recovery.json`
- `process-recovery-scheduled-result.json`
- `host-reboot-before.json`
- `host-reboot-after.json`
- `restore-final-events.json`
- `restore-content-readback.json`
- `observation-start.json`
- `real-upstream-blocker.json`

## 支持的交付范围

- 独立桌面退出后，服务器上的合成模型文本任务由定时器实际触发并完成。等待工具授权的记录保留为等待／取消，未计为无人值守完成。
- 服务进程更换 PID、systemd 重启计数增加后，新定时任务实际完成。主机重启前后 boot ID 不同，六项服务启用并运行，工作区身份及已有历史保留；停机期间到期的任务恢复后由调度器完成。
- 最终恢复使用持久独立目录 `/var/lib/momo-runtime/momo-personal-restore-zU8fz6`：导出、预览、重启恢复、六项任务全部暂停、重新接入目标模型凭据、显式仅启用指定任务，其后产生新的定时完成记录；目标监听已停止。
- 补充读回核对了两个线程中的七条原消息及三个 Markdown 样例文件。原消息 ID、角色、时间及正文一致，样例文件字节与摘要一致。最初消息差异已定位为恢复后新任务 `3a4156b7-3de8-45e7-bb50-043503e377cf` 发布的新报告 `1622c31c-0062-4c04-9bc9-ccb1c2404ed6`；按该任务的 `report.messageId` 识别新增行后，七条原消息逐项一致。
- 固定文件工具的实际落盘有独立证据；该文件位于工作区外，不计作备份恢复样例。

最终 `restore-isolated.mjs` SHA-256：`327d9c62111dfbdd262759fb2019563fbb51b45e911854d7c11d70c2352a4584`。当前脚本将恢复目录建立在 `/var/lib/momo-runtime/momo-personal-restore-` 前缀下。

## 未完成与限制

- 正式持续观察始于北京时间 **2026-11-30 00:49:12**，最早 **2026-12-01 00:49:12** 满 24 小时；届时仍须核对实际运行记录，当前不能计为通过。
- 真实 OmniFlow `gpt-5.4-mini` 调用返回限流错误，真实模型可用性未通过。上述成功流程使用明确标记的合成模型。
- 邮件、钱包和密钥接线属于隔离演示配置；本次证据不证明正式 SMTP、付款或充值成功。
- 本次恢复结论限于个人工作区及已核对样例，不包含 New API SQLite、平台 PostgreSQL、私有部署配置的联合恢复，也不构成企业功能替代或 macOS 系统加密验收。
