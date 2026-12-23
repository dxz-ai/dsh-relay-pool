# dsh-relay-pool

[![npm](https://img.shields.io/npm/v/dsh-relay-pool?color=blue)](https://www.npmjs.com/package/dsh-relay-pool)
[![license](https://img.shields.io/github/license/dxz-ai/dsh-relay-pool?color=green)](LICENSE)
[![release](https://img.shields.io/github/v/release/dxz-ai/dsh-relay-pool)](https://github.com/dxz-ai/dsh-relay-pool/releases)

DSH Go 的登录型模型反代池：把 WorkBuddy、JoyCode、AutoClaw、ZCode、Trae、Qoder、商汤小浣熊、MiniMax Code、CodeArts、Loomy、小米 MiMo 等平台账号，转成本机 OpenAI / Anthropic 兼容接口，并提供一个统一网关（默认端口 `18760`）。数据只保存在本机。

- 多账号池：轮换 / 优先 / 均衡 / 粘住四种策略，失败自动换号与自动续期
- 统一网关：OpenAI `/v1/chat/completions` + Anthropic `/v1/messages`，模型名用 `供应商/模型`
- 模型回退链：主模型无可用账号、额度用尽或连续 5xx 时自动切到备选模型（可跨供应商）
- 积分与签到：查询账号余额 / 积分，支持每日自动签到与签到记录
- 原生面板：输入框上方「反代池」胶囊进入，手机窄屏适配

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
| 商汤小浣熊（商汤） | 网页登录（本机回环回调），或粘贴回调链接 / Token | 18775 |
| MiniMax Code（MiniMax） | 设备码登录 | 18776 |
| MiniMax Code 国际版（MiniMax） | 设备码登录 | 18777 |
| CodeArts 码道（华为云） | 华为云网页登录 | 18778 |
| Loomy（讯飞） | 短信验证码登录 / 粘贴 session / 只更新网页会话 | 18779 |
| 小米 MiMo（小米） | 小米账号登录 | 18780 |

每个服务商独立目录、独立 API Key、独立账号池与模型列表：`~/.dsh/.relay-pool/<provider>/`。

## 功能

- 账号池：添加多个账号，轮换 / 优先 / 均衡 / 粘住 四种分配策略
- 粘住策略按对话固定账号，同一对话始终落到同一个号；账号不可用时自动换绑
- 每账号状态：可用、冷却中、已失效、已禁用
- 单账号操作：禁用、刷新、删除；支持一键启用全部禁用账号
- 统计：面板顶部显示可用账号数、累计请求、累计 Tokens；每个账号显示请求数、Tokens 和最近使用时间，可一键清零
- 积分（WorkBuddy 国内版 / 国际版）：从官方计费接口读取每个账号的套餐积分、额外积分与预付费余额（企业账号走企业用量接口）；面板顶部汇总剩余积分，账号列表显示 `积分 已用/总量`，选中账号可看套餐、额外积分和重置时间；每 5 分钟自动刷新
- AutoClaw（国内版 / 国际版）：国内版在面板填手机号和短信验证码登录；国际版选 Google / z.ai 后打开网页 OAuth，本机回调完成登录；两个版本都支持粘贴 accessToken / refreshToken 导入；积分从钱包接口读取余额，账号列表显示 `积分 余额`；发聊天请求前会按上游要求改写 system 提示和禁用字段
- ZCode / Trae / Qoder / 商汤小浣熊 / MiniMax Code / CodeArts / Loomy / 小米 MiMo：移植 Magpie 社区插件的协议实现（放在 `lib/vendor/`），支持网页登录、模型列表、聊天转发和额度查询；ZCode 与 MiniMax Code 走 Anthropic Messages 接口并在本地转换成 OpenAI 兼容格式；Qoder 支持 Personal Access Token；Trae 支持个人与企业版登录；商汤小浣熊支持网页登录（本机回环回调）、粘贴回调链接 / Token、模型目录与积分额度查询；MiniMax Code 设备码登录；CodeArts 华为云网页登录；Loomy 支持短信验证码登录、粘贴 session 和网页会话；小米 MiMo 小米账号登录
- 统一网关（`127.0.0.1:18760`）：只暴露一个地址和 Key；`/v1/models` 汇总可用供应商模型为 `供应商/模型`；`/v1/chat/completions` 和 `/v1/messages` 自动转换格式并路由到对应本机 relay，支持流式响应与工具调用；`x-api-key` 和 Bearer 鉴权都支持
- 模型回退链：在面板「回退链」里按模型配置备选模型（逗号分隔、按顺序，最多 8 个，可跨供应商）；主模型无可用账号、额度用尽（429）或连续 5xx / 网络错误时自动切到下一个，响应头 `x-relay-model` 标明实际落到的模型；请求本身错误（400 参数错误）不触发回退
- 模型别名：可在 `~/.dsh/.relay-pool/gateway/config.json` 的 `aliases` 里配置「别名 → 供应商/模型」
- 自动签到：支持 WorkBuddy 国内/国际版、AutoClaw 国内/国际版、ZCode、Trae 国内/国际版、Qoder/Qoder 国内版每日自动签到；按北京时间每天每账号一次，失败 30 分钟后重试；面板可开关自动签到、查看今日签到状态和手动「立即签到」；每个账号保存最近 60 天签到记录
- 稳定性：按服务商限制并发请求；429 读取 `Retry-After` 并指数退避；区分模型级额度冷却与账号级冷却；保留上游 4xx 状态码；按账号合并模型列表并优先选支持该模型的账号；请求取消时中止上游；每 10 分钟自动刷新模型列表；面板记住上次选择的服务商
- 失败自动换号：401/403 先续期重试，429 冷却 60 秒，5xx 与网络错误直接换下一个账号
- 面板显示接入地址、Key、模型 ID 和统一网关信息，可一键复制接入 Key / 网关 Key；支持展开「模型 ID」和「回退链」

## 安装

```sh
# 从 GitHub 安装
dsh plugin --profile web add github:dxz-ai/dsh-relay-pool

# 或从本地目录安装
dsh plugin --profile web add /path/to/dsh-relay-pool
```

也可以从 npm 安装：`dsh plugin --profile web add dsh-relay-pool`。

重启引擎后，在 App 的「反代池」面板里操作。

## 使用步骤

1. 打开 App 的 **插件** 页，点 **反代池**（输入框上方的「反代池」胶囊也有入口）。
2. 在「服务商」里选择要用的平台：WorkBuddy 国内版 / 国际版、JoyCode、AutoClaw 国内版 / 国际版、ZCode、Trae 国内版 / 国际版、Qoder / Qoder 国内版、商汤小浣熊、MiniMax Code、CodeArts、Loomy、小米 MiMo。
3. 按平台登录：
   - WorkBuddy / JoyCode：点 **添加账号**，在打开的登录页完成网页登录（JoyCode 支持扫码）；回来后点 **刷新**。
   - AutoClaw 国内版：填手机号 → **发送验证码** → 填验证码 → **登录**。
   - AutoClaw 国际版：选 Google 或 z.ai → **网页登录**，在浏览器完成授权后回面板。
   - AutoClaw 两个版本也可以直接粘贴 accessToken / refreshToken 后点 **导入 Token**。
   - ZCode：选 Z.ai / Z.ai 国内 / BigModel → **网页登录**；或粘贴 GLM Coding Plan API Key 后点 **导入 API Key**。
   - Trae：点 **网页登录**（个人或企业版），在浏览器完成授权后回面板。
   - Qoder：点 **网页登录** 在浏览器授权；或粘贴 Personal Access Token 后点 **导入 PAT**。
4. 登录成功后，面板会显示模型数和接入信息；需要时点 **刷新** 更新状态、模型和积分。
5. 打开 App 的 **设置 → 模型**，添加自定义模型，推荐直接用统一网关：
   - **Base URL**：`http://127.0.0.1:18760/v1`（Anthropic 客户端填 `http://127.0.0.1:18760`，接口为 `/v1/messages`）
   - **API Key**：面板里的 **网关 Key**（点「复制网关 Key」）
   - **模型 ID**：`供应商/模型`，例如 `workbuddy/glm-4.6`；展开「模型 ID」可以查看当前可用列表
6. 如果某个模型用不了，展开「**回退链**」填主模型和备选模型并保存，网关会在主模型不可用时自动切换。
7. 需要多个账号时，重复第 3 步；账号池会自动按所选策略分配。点列表里的账号可以 **禁用 / 启用 / 刷新 / 删除**。

说明：

- 统一网关和各供应商 relay 只监听 `127.0.0.1`，不会暴露到局域网；账号凭据与 API Key 存在 `~/.dsh/.relay-pool/`，权限 `0600`。
- 默认端口：统一网关 `18760`；WorkBuddy 国内版 `18765`、国际版 `18766`、JoyCode `18767`、AutoClaw 国内版 `18768`、国际版 `18769`、ZCode `18770`、Trae 国内版 `18771`、国际版 `18772`、Qoder `18773`、Qoder 国内版 `18774`、商汤小浣熊 `18775`、MiniMax Code `18776`、MiniMax Code 国际版 `18777`、CodeArts 码道 `18778`、Loomy `18779`、小米 MiMo `18780`；端口被占用时插件会重试几秒后报错，不会静默换端口。
- 登录态由各平台自己维护，插件只在本机转发请求；使用前请自行确认对应平台的账号与使用条款。

## 数据与迁移

从旧版 `local-workbuddy-cn` 升级时，`~/.dsh/.workbuddy-relay` 下的 WorkBuddy 国内版数据会自动复制到 `~/.dsh/.relay-pool/workbuddy/`，原目录保留。

账号数据、模型列表、网关配置都在 `~/.dsh/.relay-pool/` 下，删除该目录即可完全重置。

## 链接

- GitHub：<https://github.com/dxz-ai/dsh-relay-pool>
- npm：<https://www.npmjs.com/package/dsh-relay-pool>
- DSH Go 插件市场：在 App 的插件市场搜索「反代池」或 `dsh-relay-pool`
- 开源协议：MIT
