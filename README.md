# qoder-sub-2api

**想让 Qoder 订阅里的模型帮 Codex 干活，读文件、跑命令、改代码的权限仍由 Codex 掌握。**

假设你让 Codex「读一下 package.json，告诉我怎么跑测试」。Qoder 里的模型决定调用 `read_file`。这时候，谁来打开文件？如果 Qoder 的 Agent 已经自己读完了，Codex 里的工具审批、沙箱和执行记录还能管到这次操作吗？

这个项目的做法是把一个**会等待的工具**交给 Qoder。模型调用它时，适配器把工具名和参数发回 Codex，结束这次 HTTP 响应。与此同时，Qoder SDK 里的工具回调仍然停在 `await`，直到 Codex 在下一次请求里送回结果。

**两次 HTTP 请求，接续同一次 SDK 推理任务。** 如果你手上也只有一个带工具执行能力的 Agent SDK，却想把它接进另一个已经有审批和执行机制的客户端，这部分代码可能对你有用。

> 个人项目，已退役。这里保留最后使用的有状态实现和一版无状态实验。只想研究设计，可以直接看[调用时序](#一次读文件如何跨过两次请求)和[离线测试](test/bridge.test.ts)，无需 Qoder 账号。

## 为什么做这个小项目

我买了 Qoder 订阅，还有一批没用完的 Credits。平时写代码，我更习惯在 Codex 里开任务、看工具调用、审批命令，再让子智能体分担工作。为了用掉这些额度，每次都要把任务和上下文搬到另一个客户端，实在有点费劲。

当时我的 Codex 已经接了一个本地路由网关。它能把子任务交给不同的模型，我只缺一个能接收 Responses 请求的 DeepSeek-Flash 服务。于是我把目标定得很窄：一个人、一个账号、一个模型，沿用原来的 Codex 工作流。模型路由和故障转移留给已有网关，适配器只管把这次推理接起来。

这也解释了项目为什么会退役。用完手头的额度，最初的需求就结束了。值得留下来分享的是两个 Agent 系统怎样分工，以及分工之后遇到的那些问题。

## 为什么选 Agent SDK

调研时我也想过直接向上游发 HTTP 请求。已有项目展示了这条路线，例如 [winter-maple/qoder2api 的请求构造代码](https://github.com/winter-maple/qoder2api/blob/47099ac22c4cc40af2e773622a30c1a1658df27a/qoder_body_builder.py) 会自己组装 Qoder 推理请求。对想了解上游请求格式的人，这类实现很有参考价值。

我在意的是另一件事。既然官方 SDK 已经能认证、查到账号可用的 DeepSeek-Flash、接收模型事件，我能不能把上游通信交给它，只写跟 Codex 有关的部分？这样就不用为一个短期项目持续跟进客户端内部协议的变化。

试下来，真正要解决的是**工具调用的控制权**。Responses 客户端习惯收到调用后自己执行，下一次请求再交结果。Agent SDK 则可以在一次查询里调用工具、等结果、继续推理。直接把一边的文本流转给另一边，工具请求就没有地方交接。

转机来自 SDK 的[进程内 MCP 自定义工具](https://docs.qoder.com/cli/sdk/tools)。工具的回调由注册者编写，所以可以让它做三件事：传出调用、等待客户端、返回结果。我们关闭 SDK 自带的执行工具和外部 MCP 配置，将客户端声明的函数注册进去。这个回调没有读写项目文件的实现，真正的工具仍在 Codex 一端。

| 谁 | 负责什么 |
| --- | --- |
| Codex | 管理任务历史，按本地策略审批、执行工具，提交结果 |
| 本地适配器 | 把函数声明注册为 MCP 工具，让每个结果回到正确的等待者，把 SDK 事件转成 Responses 流 |
| Qoder Agent SDK | 处理上游认证和通信，运行模型查询，拿到工具结果后继续推理 |

MCP 只在适配器进程内使用。Codex 侧看到的是 HTTP 和 SSE，无需连接额外的 MCP 服务。原来的私有路由网关没有打包进仓库，其他客户端也可以直接测试下面的本地接口。

为了避免两个 Agent 各自操作同一份工作区，[SDK 配置](src/sdk.ts) 使用临时目录和空工作目录，关闭内置工具、技能、插件及外部 MCP 配置。会话启动时还会核对实际工具列表。这些措施限制了工具执行范围，模型要分析的文件内容仍会随工具结果发给 Qoder。

## 一次读文件如何跨过两次请求

下面用一个简化的 `read_file` 函数说明。实际工具名和参数来自客户端。

```mermaid
sequenceDiagram
    participant C as Codex
    participant B as 本地适配器
    participant Q as Qoder Agent SDK
    C->>B: POST ① 任务、历史、read_file 声明
    B->>Q: 注册进程内工具，启动 Query
    Q->>B: 调用 read_file("package.json")
    B-->>C: SSE ① function_call，call_id=A，响应结束
    Note over B,Q: MCP 回调等待结果，Query 保持打开
    C->>C: 按本地权限检查并读取文件
    C->>B: POST ② 完整历史、原调用、function_call_output(A)
    B-->>Q: 唤醒 A 对应的回调，返回文件内容
    Q-->>B: 同一个 Query 继续生成答案
    B-->>C: SSE ② 输出测试命令，响应结束
```

关键的几行在 [Session.invoke 和 Bridge.submit](src/bridge.ts)。下面是省略校验、超时和清理后的示意代码。

```ts
// 请求 ① 中，SDK 调用我们注册的工具
async function onToolCall(session, call, out) {
  const wait = Promise.withResolvers()
  pending.set(call.call_id, { session, reply: wait.resolve })
  out.finish(call)                // Codex 现在可以收到调用并执行
  return await wait.promise       // SDK 仍在等这次工具的返回值
}

// 请求 ② 由另一个 HTTP 处理函数接收
function onToolResult(item, nextStream) {
  const p = pending.get(item.call_id)
  pending.delete(item.call_id)
  p.session.attach(nextStream)    // 先接好本轮输出
  p.reply(item.output)            // 再让上面的 await 返回
}
```

先接好第二条流再唤醒回调，模型接下来生成的内容才有地方发。实际实现还会核对线程归属、调用 ID 和工具名。模型如果还要读另一个文件，就再走一轮。每次响应只交出一个调用。

## 从能聊天，到能完成一个子任务

一条「回复 OK」只能验证文本通路。实际用 Codex 跑任务后，最花时间的是下面几种情况。

| 现场遇到的问题 | 我们怎么处理 | 从哪里看 |
| --- | --- | --- |
| 工具已经返回，Codex 又在后面追加了时间提醒或主智能体指令。只看最后一条消息会漏掉工具结果。 | 按 `call_id` 找结果，把新指令单独送入会话，避免把指令混进工具输出。 | [回填与追加消息测试](test/bridge.test.ts) |
| 工具已经写了文件，回传结果后的推理却断了。重新发起工具可能重复写入。 | 对尚未开始输出的部分错误，短期记录线程、调用和结果的摘要，允许匹配的续接重试一次。已经开始输出就不自动重放。客户端仍需防止重复执行。 | [continuationDigest 与恢复逻辑](src/bridge.ts) |
| 截图既可能在用户消息中，也可能夹在前几轮的工具结果里。 | 保留图文顺序，把图片作为原生图片块传给 SDK。请求过大时返回 `context_length_exceeded`，由掌握历史的客户端决定怎样压缩。 | [图片校验](src/content.ts) · [错误映射](src/protocol.ts) |
| 账号还有 Credits，推理却返回了 403。 | 优先识别 SDK 业务码。实测 `110` 表示当日用量达到上限，不能仅凭 403 就要求用户更换密钥。 | [脱敏诊断](src/diagnostics.ts) · [官方错误码](https://docs.qoder.com/zh/cli/sdk/errors) |

### 为什么还留着无状态版本

让回调等待的代价是进程必须活着。假如服务恰好在 Codex 执行工具时重启，下一次请求带回了正确结果，原来的等待者却已经消失了。这就是一类 `409 tool_session_missing` 的由来。

我们因此试过[无状态方案](src/stateless.ts)。一旦交出工具调用就关闭 Query，下一次用完整历史新建 Query。隔离测试里，第一个进程交出随机数工具调用后完全退出，第二个进程只靠历史和结果也能答对。这解决了跨进程续接，但每一步都要重新构造上下文，工具循环越长，新建的 Query 越多。

无状态版也曾接过真实流量。那段时间遇到了每日用量限制，但没有足够证据证明上游按 Query 计数，也没有可靠的费用对照。最后我们切回有状态版，让同一轮工具循环复用已有会话。**能确认的是两种实现对进程生命周期的要求不同，哪一种更省额度仍是未知数。**

如果你正在做类似的适配，建议先测三个场景：结果后面还有新指令、写入成功后连接中断、工具执行期间服务重启。它们比一次正常对话更容易暴露谁保存了状态、谁有权重试、谁可能重复执行操作。

## 安装与验证

**使用边界**　仅供学习和获授权的本机单用户场景。不要将端口公开、提供共享访问或未经授权中转服务。输入、历史、图片和工具输出会发给 Qoder，可能消耗 Credits。使用前请确认自己的权限及 [Qoder 服务条款](https://qoder.com/product-service)、[模型使用规则](https://docs.qoder.com/qoder/model-selector)和 [SDK 认证说明](https://docs.qoder.com/cli/sdk/authentication)。本仓库仅按 [MIT](LICENSE) 授权项目原创代码，不含账号、服务授权或第三方运行库。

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
