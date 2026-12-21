# qoder-sub-2api

A retired, unofficial TypeScript reference for bridging a streaming Responses client to the Qoder Agent SDK. Local, single-user use only.

这是一个已退役的个人项目。它展示了如何在本机把 Responses 请求交给 Qoder Agent SDK 推理，同时让客户端保留工具审批和执行权。项目固定使用 SDK 1.0.62 和 DeepSeek-Flash，不承诺适配后续版本。

**使用边界**　仅供学习和获授权的本机单用户场景。不要将端口公开、提供共享访问或未经授权中转服务。输入、历史、图片和工具输出会发给 Qoder，可能消耗 Credits。使用前请确认自己的权限及 [Qoder 服务条款](https://qoder.com/product-service)、[模型使用规则](https://docs.qoder.com/qoder/model-selector)和 [SDK 认证说明](https://docs.qoder.com/cli/sdk/authentication)。本仓库仅按 [MIT](LICENSE) 授权项目原创代码，不含账号、服务授权或第三方运行库。

## 先读哪部分

1. [HTTP 服务](src/server.ts) 只监听 `127.0.0.1:8787`，校验本地密钥、请求大小和图片。[协议转换](src/protocol.ts) 负责 Responses SSE 事件和错误分类。
2. [SDK 配置](src/sdk.ts) 选用 Worker 运行库，使用临时配置目录，关闭内置工具和外部 MCP 配置。[会话桥接](src/bridge.ts) 将客户端声明的函数注册为进程内 MCP 工具。
3. 模型请求工具时，适配器返回 `function_call` 并结束该次 SSE，SDK 回调继续等待。客户端审批、校验参数并执行，再以同一 `thread-id` 提交完整历史、原调用和带相同 `call_id` 的 `function_call_output`。适配器把结果交回正在等待的回调，继续推理。每轮只交出一个工具调用。
4. [无状态实验](src/stateless.ts) 每次重新创建 Query，靠历史还原任务。它没有启用。重建会话对计费次数和缓存的影响尚未确认。

可直接阅读 [工具回填与异常测试](test/bridge.test.ts) 和 [无状态测试](test/stateless.test.ts)。无需私有网关、账号或实际推理即可跑离线测试。

## 安装与验证

开发环境为 Windows、PowerShell 7、Node.js 24 和 npm。SDK 的安装脚本需要联网下载 Worker 运行库，请先核对依赖和安装脚本。无需另装 Qoder Desktop 或全局 CLI。

```powershell
npm ci
npm run typecheck
npm test
```

如有授权运行服务，在 PowerShell 中配置两个不同的密钥。上游 PAT 只给 SDK，本地客户端只使用独立密钥。请用密码管理器生成并保存一串至少 32 位的随机字母数字作为本地密钥。

```powershell
$env:QODER_ACCESS_TOKEN = Read-Host 'Qoder PAT' -MaskInput
$env:QODER_LOCAL_API_KEY = Read-Host 'Local API key' -MaskInput
npm run models
npm run balance
npm start
```

等服务显示 Ready 后，在另一个 PowerShell 终端输入相同的本地密钥。最后一条请求会消耗实际推理额度。测试结束后，在服务终端按 Ctrl+C 退出。

```powershell
$env:QODER_LOCAL_API_KEY = Read-Host 'Local API key' -MaskInput
Invoke-RestMethod http://127.0.0.1:8787/healthz -NoProxy
$headers = @{ Authorization = "Bearer $env:QODER_LOCAL_API_KEY"; 'thread-id' = [guid]::NewGuid().ToString() }
Invoke-RestMethod http://127.0.0.1:8787/v1/models -Headers $headers -NoProxy
$body = @{ model = 'deepseek-flash'; stream = $true; input = 'Reply OK' } | ConvertTo-Json
(Invoke-WebRequest http://127.0.0.1:8787/v1/responses -Headers $headers -Method Post -ContentType 'application/json' -Body $body -NoProxy).Content
```

## 协议边界与排错

- 仅实现流式 Responses 子集。请发送完整历史，不支持 `previous_response_id`、Chat Completions 或托管工具。历史角色以带标签的文本传给 SDK，图片走原生图片输入。客户端需自行转换命名空间和自定义工具。
- [config.json](config.json) 控制默认推理等级、上下文窗口和本地并发数。启动时核对账号模型目录。请求可用 `reasoning.effort` 覆盖默认值，实际可用等级由账号决定。
- 仅支持 PNG、JPEG、WebP 的内联 data URL。单图上限 8 MiB、3200 万像素，请求上限 64 MiB。请求过大时返回 `context_length_exceeded`，由调用方精简历史。
- 等待工具最多 10 分钟。进程重启或会话过期后可能返回 409。先确认工具是否已执行，避免重复写入。流开始后请同时检查 `response.failed` 和 `response.completed`。
- SDK 错误 110 表示每日用量达到上限，可能仍有 Credits。详见 [SDK 错误码](https://docs.qoder.com/zh/cli/sdk/errors)。健康检查只反映本地状态。排错可查看 `.runtime/logs/errors.jsonl`，分享前请检查隐私。

## Windows 登录启动（可选）

使用此方式前先退出手动运行的实例。登录任务读取 Windows 当前用户环境变量，需要单独设置用户级 `QODER_ACCESS_TOKEN`。安装脚本可自动创建用户级 `QODER_LOCAL_API_KEY`。用户环境变量不提供加密存储，请评估本机访问权限。

`npm run install:startup` 安装并启动，`npm run status` 查看状态，`npm run restart` 重启，`npm run stop` 停止，`npm run uninstall:startup` 停止并移除任务。先确认健康检查中的 inFlight、sessions 和 pending 均为零。卸载不会删除用户环境变量。
