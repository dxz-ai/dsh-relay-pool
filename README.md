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
