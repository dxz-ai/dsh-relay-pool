# dsh-relay-pool

DSH Go 的登录型模型反代池：把登录得到的大模型账号，转成本机 OpenAI 兼容接口，供 DSH 模型渠道使用。

## 支持的服务商

| 服务商 | 登录方式 | 默认端口 |
| --- | --- | --- |
| WorkBuddy 国内版 | workbuddy.cn 网页登录 | 18765 |
| WorkBuddy 国际版 | workbuddy.ai 网页登录 | 18766 |
| JoyCode（京东云） | joycode.jd.com 网页登录（含扫码） | 18767 |
| AutoClaw 国内版（智谱） | 手机号 + 短信验证码登录（也可粘贴 Token） | 18768 |
| AutoClaw 国际版（智谱） | Google / z.ai 网页 OAuth（也可粘贴 Token） | 18769 |
| ZCode（智谱） | Z.ai / Z.ai 国内 / BigModel 网页登录，或粘贴 GLM Coding Plan API Key | 18770 |
| Trae 国内版（字节） | trae.cn 网页授权（个人 / 企业版） | 18771 |
| Trae 国际版（字节） | trae.ai 网页授权（个人 / 企业版） | 18772 |
| Qoder（阿里） | 网页授权登录，或粘贴 Personal Access Token | 18773 |
| Qoder 国内版（阿里） | 网页授权登录，或粘贴 Personal Access Token | 18774 |

每个服务商独立目录、独立 API Key、独立账号池与模型列表：`~/.dsh/.relay-pool/<provider>/`。

## 功能

- 账号池：添加多个账号，轮换 / 优先 / 均衡 / 粘住 四种分配策略
- 粘住策略按对话固定账号，同一对话始终落到同一个号；账号不可用时自动换绑
- 每账号状态：可用、冷却中、已失效、已禁用
- 单账号操作：禁用、刷新、删除；支持一键启用全部禁用账号
- 统计：面板顶部显示可用账号数、累计请求、累计 Tokens；每个账号显示请求数、Tokens 和最近使用时间，可一键清零
- 积分（WorkBuddy 国内版 / 国际版）：从官方计费接口读取每个账号的套餐积分、额外积分与预付费余额（企业账号走企业用量接口）；面板顶部汇总剩余积分，账号列表显示 `积分 已用/总量`，选中账号可看套餐、额外积分和重置时间；每 5 分钟自动刷新，也可点「刷新积分」
- AutoClaw（国内版 / 国际版）：国内版在面板填手机号和短信验证码登录；国际版选 Google / z.ai 后打开网页 OAuth，本机回调完成登录；两个版本都支持粘贴 accessToken / refreshToken 导入；积分从钱包接口读取余额，账号列表显示 `积分 余额`；发聊天请求前会按上游要求改写 system 提示和禁用字段
- ZCode / Trae / Qoder：移植 Magpie 社区插件的协议实现（放在 `lib/vendor/`），支持网页登录、模型列表、聊天转发和额度查询；ZCode 走 Anthropic Messages 接口并在本地转换成 OpenAI 兼容格式；Qoder 支持 Personal Access Token；Trae 支持个人与企业版登录
- 稳定性优化：按服务商限制并发请求；429 读取 `Retry-After` 并指数退避；区分模型级额度冷却与账号级冷却；保留上游 4xx 状态码；按账号合并模型列表并优先选支持该模型的账号；请求取消时中止上游；每 10 分钟自动刷新模型列表；面板记住上次选择的服务商
- 失败自动换号：401/403 先续期重试，429 冷却 60 秒，5xx 与网络错误直接换下一个账号
- 401 自动续期重试；遇到明确吊销会标记失效，不再反复消耗刷新令牌
- 面板显示完整接入信息（Base URL、API Key、模型 ID），一键复制 JSON

## 安装

```sh
# 从 GitHub 安装
dsh plugin --profile web add github:dxz-ai/dsh-relay-pool

# 或从本地目录安装
dsh plugin --profile web add /path/to/dsh-relay-pool
```

仓库：<https://github.com/dxz-ai/dsh-relay-pool>

重启引擎后，在 App 的「反代池」面板里操作。

## 使用步骤

1. 打开 App 的 **插件** 页，点 **反代池**（输入框上方的胶囊也有入口）。
2. 在「服务商」里选择要用的平台：WorkBuddy 国内版 / 国际版、JoyCode、AutoClaw 国内版 / 国际版、ZCode、Trae 国内版 / 国际版、Qoder / Qoder 国内版。
3. 按平台登录：
   - WorkBuddy / JoyCode：点 **添加账号**，在打开的登录页完成网页登录（JoyCode 支持扫码）；回来后点 **刷新状态**。
   - AutoClaw 国内版：填手机号 → **发送验证码** → 填验证码 → **登录**。
   - AutoClaw 国际版：选 Google 或 z.ai → **网页登录**，在浏览器完成授权后回面板。
   - AutoClaw 两个版本也可以直接粘贴 accessToken / refreshToken 后点 **导入 Token**。
   - ZCode：选 Z.ai / Z.ai 国内 / BigModel → **网页登录**；或粘贴 GLM Coding Plan API Key 后点 **导入 API Key**。
   - Trae：点 **网页登录**（个人或企业版），在浏览器完成授权后回面板。
   - Qoder：点 **网页登录** 在浏览器授权；或粘贴 Personal Access Token 后点 **导入 PAT**。
4. 登录成功后，点 **刷新模型**；面板底部会显示 **接入地址**、**接入 Key**（默认掩码）、**模型 ID**。
5. 点 **复制接入信息**（复制整套 JSON）或 **复制 Key**（只复制 Key）。
6. 打开 App 的 **设置 → 模型**，添加自定义模型（OpenAI 兼容）：
   - **Base URL**：面板里的接入地址，例如 `http://127.0.0.1:18765/v1`
   - **API Key**：面板里的接入 Key
   - **模型 ID**：面板「模型 ID」里列出的任意一个
7. 需要多个账号时，重复第 3 步；账号池会自动按所选策略分配。点列表里的账号可以 **禁用 / 启用 / 刷新 / 删除**。

说明：

- 网关只监听 `127.0.0.1`，不会暴露到局域网；账号凭据与 API Key 存在 `~/.dsh/.relay-pool/`，权限 `0600`。
- 默认端口：WorkBuddy 国内版 `18765`、国际版 `18766`、JoyCode `18767`、AutoClaw 国内版 `18768`、国际版 `18769`、ZCode `18770`、Trae 国内版 `18771`、国际版 `18772`、Qoder `18773`、Qoder 国内版 `18774`；端口被占用时插件会重试几秒后报错，不会静默换端口。
- 登录态由各平台自己维护，插件只在本机转发请求；使用前请自行确认对应平台的账号与使用条款。

## 数据与迁移

从旧版 `local-workbuddy-cn` 升级时，`~/.dsh/.workbuddy-relay` 下的 WorkBuddy 国内版数据会自动复制到 `~/.dsh/.relay-pool/workbuddy/`，原目录保留。
- 自动签到：支持 WorkBuddy 国内/国际版、AutoClaw 国内/国际版、ZCode、Trae 国内/国际版、Qoder/Qoder 国内版每日自动签到；按北京时间每天每账号一次，失败 30 分钟后重试；面板可开关自动签到、查看今日签到状态和手动「立即签到」；JoyCode 暂无签到接口
- 稳定性与体验优化（0.9.6）：WorkBuddy/AutoClaw/JoyCode 补齐客户端断开取消、并发上限、Retry-After 与指数退避；三家模型列表改为遍历可用账号合并；Qoder 无可用模型账号显示警告；自动签到汇总区分不可签、手动签到只跑待签、开启自动签到时立即检查、启动错开时间；新增签到与限流回归测试
- 面板 UI 优化（0.9.7）：供应商选择改为下拉菜单；登录/添加账号区默认折叠（无账号时自动展开）；分配策略改为分段按钮；整体页面更紧凑

## 反馈

有问题、建议或想反馈 bug，可以发邮件到 **304892261@qq.com**。面板底部也提供了「复制反馈邮箱」按钮。
- 按模型选号（0.9.15）：WorkBuddy / AutoClaw / JoyCode 刷新模型时记录每个账号支持的模型，聊天优先选支持请求模型的账号；补充模型级冷却与 400/404/422 模型错误自动换号，4xx 状态码仍按上游返回
- 模型刷新健壮性（0.9.16）：WorkBuddy / AutoClaw 模型列表遇到 401/403 会先刷新 token 再重试，刷新失败才标失效；WorkBuddy / AutoClaw / JoyCode 多账号模型拉取改为并发限流，失败保留旧模型列表
- 统一入口网关（0.9.18）：新增 18760 端口统一网关，只暴露一个地址和 Key；`/v1/models` 汇总全部供应商模型为 `供应商/模型`，`/v1/chat/completions` 按模型前缀路由到对应本机 relay，原样透传流式响应；面板可复制网关 Key 和配置
- Anthropic Messages 兼容接口（0.9.19）：统一网关新增 `POST /v1/messages`，支持 Anthropic 格式的文本、图片、工具调用和流式 SSE，自动转换成 OpenAI 请求转发到对应 relay，再把响应转回 Anthropic 格式；鉴权继续用统一网关 Key
- WorkBuddy 渠道拦截修复（0.9.20）：国内版自动把带 Claude Code/第三方 Agent 指纹的长 system 提示搬进首条 user 的 <instructions>，system 换成中性提示，避免 400 code 11128「Illegal API invocation from an unapproved channel」；国际版补齐 X-Trace-ID 并保证首条消息是 system
- 签到历史与连签（0.9.21）：每个账号保存最近 60 天签到记录，账号行显示连续签到天数，选中账号详情显示今日签到、连续签到和近 7 天汇总
- 反馈邮箱置顶（0.9.24）：面板最上方显示反馈邮箱和「复制反馈邮箱」按钮
- 精简反馈区（0.9.25）：顶部只保留反馈邮箱文字，移除「复制反馈邮箱」按钮
- 供应商默认收起（0.9.26）：打开面板时只显示当前供应商一行，点击后再展开全部供应商
- 精简面板（0.9.27）：移除「使用步骤」区块
- 分配策略收起（0.9.28）：分配策略区块默认收起为一行「分配策略：轮换（点击切换）」，点击展开四个选项，选后自动收起
- 网关信息补充（0.9.29）：统一网关区新增 Anthropic 接口地址 `/v1/messages`，复制网关配置也包含 OpenAI/Anthropic 两个地址
- 网关信息调整（0.9.30）：面板 Anthropic 接口显示 Base URL `http://127.0.0.1:18760`，删除下方说明文字
- 网关地址单行显示（0.9.31）：OpenAI 网关和 Anthropic 接口改为整行小字显示，不再折行
- 精简复制按钮（0.9.32）：移除「复制接入信息」和「复制网关配置」按钮，只保留「复制 Key」「复制网关 Key」
- 接入信息优化（0.9.33）：接入地址整行显示；模型 ID 默认收起，点击按钮展开/收起
- 面板精简（0.9.34）：移除「登录 / 添加账号」标题；网关地址改为整行单行显示
- 账号积分展开（0.9.35）：点击账号行在账号池下方直接展开/收起该账号的积分详情，选中行带 ✓
- 账号行展开提示（0.9.36）：账号行右侧显示「展开 ▾ / 收起 ▴」提示和积分摘要
- 模型别名映射（0.9.42）：统一网关支持在面板保存/删除模型别名（客户端填别名，网关转成目标模型）；`/v1/models` 只列出当前有可用账号的供应商模型，并包含别名；聊天与 Anthropic 接口都按别名解析路由
- 面板恢复（0.9.43）：移除模型别名输入区块，面板保持之前的网关显示；别名仍可通过 `~/.dsh/.relay-pool/gateway/config.json` 的 `aliases` 配置，模型列表继续只显示有可用账号的供应商
- 反馈邮箱蓝色（0.9.44）：顶部反馈邮箱文字改成蓝色
- 反馈邮箱红色（0.9.45）：顶部反馈邮箱文字改为红色
- 简介完善（0.9.47）：插件市场与已安装插件详情页的简介统一为完整中文描述
- 修复与加固（0.9.46）：统一网关 `/v1/messages`、`/v1/models` 支持 Anthropic 标准的 `x-api-key` 鉴权；Anthropic 转换补齐 `tool_result` 图片、流式 `input_tokens`、`reasoning_content`→thinking 块，修正 `finish_reason:'stop'` 带 `tool_calls` 时 `stop_reason` 误判为 `end_turn`；`createUsageMeter.end()` 不再丢无尾换行的最后一行 usage；四家 provider 的 `stream` 默认值改回 OpenAI 规范的 false；WorkBuddy 刷新请求加 15 秒超时，401 刷新后重试 429 不再误判为登录失效；共用 refresh_token 并发刷新同步新凭据；模型冷却中的账号不再被兜底选中；流式响应客户端断开时不再挂起泄漏并发槽；插件卸载/重载时停掉监听释放端口；补 gateway / anthropic-bridge / provider 回归测试
