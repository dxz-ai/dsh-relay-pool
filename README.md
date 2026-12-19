# dsh-relay-pool

DSH Go 的浏览器登录型模型反代池：把网页登录得到的大模型账号，转成本机 OpenAI 兼容接口，供 DSH 模型渠道使用。

## 支持的服务商

| 服务商 | 登录方式 | 默认端口 |
| --- | --- | --- |
| WorkBuddy 国内版 | workbuddy.cn 网页登录 | 18765 |
| WorkBuddy 国际版 | workbuddy.ai 网页登录 | 18766 |
| JoyCode（京东云） | joycode.jd.com 网页登录（含扫码） | 18767 |

每个服务商独立目录、独立 API Key、独立账号池与模型列表：`~/.dsh/.relay-pool/<provider>/`。

## 功能

- 账号池：添加多个账号，轮换 / 优先 / 均衡 / 粘住 四种分配策略
- 每账号状态：可用、冷却中、已失效、已禁用
- 单账号操作：禁用、刷新、删除；每个账号独立统计请求数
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

重启引擎后，在 App 的「反代池」面板里选择服务商、添加账号并复制接入信息。

## 数据与迁移

从旧版 `local-workbuddy-cn` 升级时，`~/.dsh/.workbuddy-relay` 下的 WorkBuddy 国内版数据会自动复制到 `~/.dsh/.relay-pool/workbuddy/`，原目录保留。
