# 真实模型 502 补充诊断

2026-11-30；仅本地只读源码核对，未读取密钥、调用模型、修改渠道或数据。

## 新证据与结论

根代理提供：New API 普通专用 key 请求 `gpt-5.4-mini` 非流式 `/v1/chat/completions`，body 使用 messages 和 `max_completion_tokens:64`；客户端收到 HTTP 502，`error.type=upstream_error`、`error.message=Upstream request failed`。New API journal 确认 channel 2 的上游返回 502；New API requestId 为 `202611292240226287424928268d9d6XW0420eT`。本复核未独立读取该 journal。

这足以将本次失败定位到 New API 后方，但不能区分 OmniFlow 内部转换/响应解析失败、OmniFlow 到供应商的网络/代理故障、供应商真实 5xx。也不能据此确定请求协议不兼容。该次不是先前 429 的等价重现，不能混算成同一原因。

## 本地源码定位

以下路径均相对于 `/Users/zizimutou/Protect/OmniFlow-API/backend/`，并非线上版本收据：

- `internal/server/routes/gateway.go:245-252` 按组平台把 chat/completions 分派给 OpenAI-compatible handler 或通用 handler；入口 URL 本身不决定供应商实际协议。
- `internal/handler/openai_chat_completions.go:180-275` 选择具备 Chat Completions 能力的账户，应用渠道模型映射，再调用 `ForwardAsChatCompletions`。
- `internal/service/openai_gateway_chat_completions.go:67-148` 按账户和协议能力选择 raw Chat Completions、Anthropic 或 Responses；234 行起可把 CC 转成 Responses，344 行构造实际上游请求。378-409 行附近对已识别的 Responses 不支持/结构化 input 拒绝提供 raw CC 回退。因此“客户端非流式 CC”不保证上游也是非流式 CC；Responses 转换路径使用上游流式再聚合。
- `internal/service/openai_upstream_transport_error.go:25,113-168` 对 DNS/TCP/TLS/代理等未收到 HTTP 响应的失败，构造恰好同形的 `upstream_error / Upstream request failed`，以 502 failover 返回；Ops 记录 `Kind=request_error`、`UpstreamStatusCode=0`。因此这个文本并不证明供应商真的返回了 HTTP 502。
- `internal/handler/openai_gateway_handler.go:3900-3936` 的 `ensureForwardErrorResponse` 在转发报错但尚未写响应时，也补写同样的 502。内部转换、解析等错误可能经此兜底失去客户端细节。
- `internal/service/openai_gateway_upstream_errors.go:679-690` 的错误透传规则默认也使用相同文本。`internal/service/openai_upstream_client_error.go:20-55` 对已识别的确定性上游 400 保留 type/code/param；本次没有这些字段，既不能定位非法参数，也不能排除其他分支掩盖了原始错误。

`max_completion_tokens:64` 是本次的诊断变量，但现有证据没有显示它被供应商拒绝；不能只根据较小 token 上限归因，也不能宣称换 Responses 端点即可修复。

## 最小下一步

先取本次时间窗口对应的 OmniFlow 脱敏 Ops/服务日志：其自身 request ID、最终账户/协议/实际路由模型、`Kind`、原始上游状态、脱敏错误类别/param、upstream request ID、failover 次数，以及 handler 的 `forward_failed` 错误。New API requestId 不能假定就是 OmniFlow requestId，需按时间、模型和渠道关联。不要导出请求 Authorization、token、账户凭据或整份未经清洗的日志。

若 `request_error/status=0`，先查网络/代理；若原始 400/404/405，则核对实际出站协议和字段；若供应商 5xx，则按供应商故障处理；若 fallback 日志显示转换/解析错误，则用同形脱敏请求在隔离假上游重现。用户已明确本轮真实验收不限制额度，但相比盲换端点/模型，先取得上述现有请求诊断最能减少不确定性。本次没有新增真实请求。
