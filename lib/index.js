// dsh-relay-pool：浏览器登录型模型反代池。
// 目前支持：WorkBuddy 国内版/国际版、JoyCode、AutoClaw 国内版/国际版、ZCode、Trae 国内版/国际版、Qoder 国内版/国际版。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkBuddyRelay, WORKBUDDY_SITES } from './workbuddy.js'
import { createJoyCodeRelay } from './joycode.js'
import { createAutoclawRelay } from './autoclaw.js'
import { createMagpieRelay } from './magpie.js'
import { createGateway } from './gateway.js'

export const name = 'dsh-relay-pool'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const ROOT = path.join(HOME, '.relay-pool')

const PROVIDERS = [
  { id: 'workbuddy', name: 'WorkBuddy 国内版', short: '国内版', org: '腾讯', port: 18765, login: '浏览器登录' },
  { id: 'workbuddy-ai', name: 'WorkBuddy 国际版', short: '国际版', org: '腾讯', port: 18766, login: '浏览器登录' },
  { id: 'joycode', name: 'JoyCode', short: 'JoyCode', org: '京东云', port: 18767, login: '浏览器登录' },
  { id: 'autoclaw-cn', name: 'AutoClaw 国内版', short: '国内版', org: '智谱', port: 18768, login: '手机验证码' },
  { id: 'autoclaw', name: 'AutoClaw 国际版', short: '国际版', org: '智谱', port: 18769, login: '网页 OAuth' },
  { id: 'zcode', name: 'ZCode', short: 'ZCode', org: '智谱', port: 18770, login: '网页登录 / API Key' },
  { id: 'trae-cn', name: 'Trae 国内版', short: '国内版', org: '字节', port: 18771, login: '网页登录' },
  { id: 'trae-global', name: 'Trae 国际版', short: '国际版', org: '字节', port: 18772, login: '网页登录' },
  { id: 'qoder', name: 'Qoder', short: 'Qoder', org: '阿里', port: 18773, login: '网页登录 / PAT' },
  { id: 'qoder-cn', name: 'Qoder 国内版', short: '国内版', org: '阿里', port: 18774, login: '网页登录 / PAT' },
]

// 添加账号按钮里的供应商名称。
const FEEDBACK_EMAIL = '304892261@qq.com'

const ADD_ACCOUNT_NAMES = {
  workbuddy: { zh: 'WorkBuddy', en: 'WorkBuddy' },
  'workbuddy-ai': { zh: 'WorkBuddy 国际版', en: 'WorkBuddy AI' },
  joycode: { zh: 'JoyCode', en: 'JoyCode' },
  'autoclaw-cn': { zh: 'AutoClaw 国内版', en: 'AutoClaw CN' },
  autoclaw: { zh: 'AutoClaw 国际版', en: 'AutoClaw' },
  zcode: { zh: 'ZCode', en: 'ZCode' },
  'trae-cn': { zh: 'Trae 国内版', en: 'Trae CN' },
  'trae-global': { zh: 'Trae 国际版', en: 'Trae Global' },
  qoder: { zh: 'Qoder', en: 'Qoder' },
  'qoder-cn': { zh: 'Qoder 国内版', en: 'Qoder CN' },
}

// 把旧版单 WorkBuddy 插件的数据搬到新目录。
function migrateOldData() {
  const old = path.join(HOME, '.workbuddy-relay')
  const target = path.join(ROOT, 'workbuddy')
  try {
    if (fs.existsSync(old) && !fs.existsSync(path.join(target, 'config.json'))) {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 })
      for (const file of ['config.json', 'credential.json', 'models.json']) {
        const src = path.join(old, file)
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(target, file))
      }
    }
  } catch (error) {
    console.error('[dsh-relay-pool] migrate old data failed:', error?.message || error)
  }
}

migrateOldData()

const relays = {}
for (const meta of PROVIDERS) {
  const dir = path.join(ROOT, meta.id)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  relays[meta.id] =
    meta.id === 'joycode'
      ? createJoyCodeRelay({ dir, port: meta.port })
      : meta.id === 'autoclaw-cn' || meta.id === 'autoclaw'
        ? createAutoclawRelay({ dir, port: meta.port, provider: meta.id })
        : ['zcode', 'trae-cn', 'trae-global', 'qoder', 'qoder-cn'].includes(meta.id)
          ? createMagpieRelay({ dir, port: meta.port, provider: meta.id })
          : createWorkBuddyRelay({ dir, port: meta.port, provider: meta.id, site: WORKBUDDY_SITES[meta.id] })
}

const gateway = createGateway({
  dir: path.join(ROOT, 'gateway'),
  port: 18760,
  providers: PROVIDERS.map((meta) => ({ id: meta.id, name: meta.name, relay: relays[meta.id] })),
})

export function apply(ctx) {
  // 插件卸载/重载时停掉所有监听，避免端口占用（EADDRINUSE）。
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      for (const meta of PROVIDERS) {
        try { relays[meta.id].stop() } catch { /* ignore */ }
      }
      try { gateway.stop() } catch { /* ignore */ }
    })
  }
  for (const meta of PROVIDERS) {
    const r = relays[meta.id]
    r.start().catch((error) => console.error(`[dsh-relay-pool] ${meta.id} start failed:`, error?.message || error))
  }
  gateway.start().catch((error) => console.error('[dsh-relay-pool] gateway start failed:', error?.message || error))
  try {
    ctx.inject(['dshGo'], (sub) => registerUi(sub))
  } catch (error) {
    console.error('[dsh-relay-pool] dshGo bridge unavailable:', error?.message || error)
  }
}

function registerUi(ctx) {
  const uiFile = path.join(ROOT, 'ui.json')
  let selectedProvider = 'workbuddy'
  try {
    const savedUi = JSON.parse(fs.readFileSync(uiFile, 'utf8'))
    if (savedUi && typeof savedUi.provider === 'string' && PROVIDERS.some((p) => p.id === savedUi.provider)) {
      selectedProvider = savedUi.provider
    }
  } catch {
    /* keep default */
  }
  const saveUi = () => {
    try {
      fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 })
      fs.writeFileSync(uiFile, JSON.stringify({ provider: selectedProvider }, null, 2) + '\n', { mode: 0o600 })
    } catch {
      /* ignore */
    }
  }
  let selectedAccountId = ''
  let providerPickerOpen = false
  let distPickerOpen = false
  let modelsExpanded = false
  let uiLocale = 'zh'
  const drafts = {}
  const draftOf = (id) => {
    if (!drafts[id]) drafts[id] = { phone: '', code: '', vendor: 'google', access: '', refresh: '', method: '', site: 'zai', key: '', pat: '', extra: '', aliasName: '', aliasTarget: '' }
    return drafts[id]
  }
  const cut = (text, max = 40) => String(text || '').slice(0, max)
  const pickInput = (event, keys) => {
    const v = event?.value
    if (typeof v === 'string') return v
    if (v && typeof v === 'object') {
      for (const k of keys) if (typeof v[k] === 'string' && v[k]) return v[k]
      if (typeof v.value === 'string' && v.value) return v.value
      if (v.data && typeof v.data === 'object') {
        for (const k of keys) if (typeof v.data[k] === 'string' && v.data[k]) return v.data[k]
      }
    }
    return ''
  }
  const DIST_OPTIONS = [
    { label: '轮换', value: 'round-robin' },
    { label: '优先', value: 'priority' },
    { label: '均衡', value: 'balanced' },
    { label: '粘住', value: 'sticky' },
  ]
  const DIST_HINTS = {
    'round-robin': '轮换：每次请求选最久未用的可用账号',
    priority: '优先：按添加顺序使用，前面的不可用才换下一个',
    balanced: '均衡：偏向请求次数少的账号',
    sticky: '粘住：同一对话固定一个账号，不可用时自动换绑',
  }
  const metaOf = (id) => PROVIDERS.find((p) => p.id === id) || PROVIDERS[0]

  function snapshot() {
    const meta = metaOf(selectedProvider)
    const relay = relays[selectedProvider]
    const state = relay.uiState()
    const accounts = relay.accountRows()
    const selected = accounts.find((a) => a.id === selectedAccountId)
    const credits = selected && typeof relay.accountCredits === 'function' ? relay.accountCredits(selected.id) : null
    const zh = !String(uiLocale || 'zh').startsWith('en')
    const checkinSupported = typeof relay.runCheckin === 'function'
    const autoCheckin = checkinSupported && typeof relay.getAutoCheckin === 'function' ? relay.getAutoCheckin() : false
    return {
      ...state,
      provider: selectedProvider,
      providerName: meta.name,
      providerOrg: meta.org,
      providerLogin: meta.login,
      providerPort: String(meta.port),
      providerTitle: `反代池 · ${meta.name}`,
      accounts: accounts.map((a) => {
        const selected = a.id === selectedAccountId
        const lead = String(a.trailing || '').split(' · ')[0].replace(/^(积分|额度|余额)\s*/, '')
        const indicator = selected ? '收起 ▴' : '展开 ▾'
        return {
          ...a,
          ...(selected ? { title: `✓ ${a.title}` } : {}),
          trailing: lead ? `${lead} · ${indicator}` : indicator,
        }
      }),
      distribution: relay.distribution,
      distLabel: (DIST_OPTIONS.find((o) => o.value === relay.distribution) || DIST_OPTIONS[0]).label,
      distHint: DIST_HINTS[relay.distribution] || '',
      toggleLabel: selected && selected.disabled ? '启用该号' : '禁用该号',
      selectedName: selected ? selected.title : '',
      acVendor: draftOf(selectedProvider).vendor,
      mgMethod: draftOf(selectedProvider).method || (relay.loginMode === 'zcode' ? 'zai' : relay.loginMode === 'qoder' ? 'device' : 'personal'),
      mgSite: draftOf(selectedProvider).site,
      mgExtra: draftOf(selectedProvider).extra,
      selectedPlan: credits?.plan || '—',
      selectedCredits: credits?.credits || '—',
      selectedExtraCredits: credits?.extra || '—',
      selectedReset: credits?.reset || '—',
      selectedCreditsUpdated: credits?.updated || '—',
      selectedCheckin: selected?.checkinText || '—',
      selectedCheckinStreak: selected?.checkinStreakText || '—',
      selectedCheckinHistory: selected?.checkinHistoryText || '—',
      checkinSupported,
      autoCheckin,
      checkinSummary: checkinSupported && typeof relay.checkinSummary === 'function' ? relay.checkinSummary() : '',
      checkinToggleLabel: zh ? `自动签到：${autoCheckin ? '开' : '关'}` : `Auto check-in: ${autoCheckin ? 'on' : 'off'}`,
      baseURLText: zh ? `接入地址：${state.baseURL || ''}` : `Base URL: ${state.baseURL || ''}`,
      providerBaseURLText: zh ? `网关地址：${state.baseURL || ''}` : `Base URL: ${state.baseURL || ''}`,
      modelsSummary: zh
        ? `模型 ID：${state.modelCount || '0'} 个${modelsExpanded ? '（点击收起）' : '（点击展开）'}`
        : `Model IDs: ${state.modelCount || '0'}${modelsExpanded ? ' (tap to collapse)' : ' (tap to expand)'}`,
      ...(() => {
        const gw = gateway.accessInfo()
        const st = gateway.status()
        return {
          gatewayBaseURL: gw.baseURL,
          gatewayAnthropicURL: gw.anthropicBaseURL,
          gatewayOpenAIAddress: `${zh ? 'OpenAI 网关' : 'OpenAI gateway'}：${gw.baseURL}`,
          gatewayAnthropicAddress: `${zh ? 'Anthropic 接口' : 'Anthropic endpoint'}：${gw.anthropicBaseURL}`,
          gatewayKeyMasked: `${gw.apiKey.slice(0, 6)}…${gw.apiKey.slice(-4)}`,
          gatewayStatus: st.running ? (zh ? '运行中' : 'running') : (st.lastError || (zh ? '未启动' : 'stopped')),
          gatewayHint: zh ? 'OpenAI 用 /v1；Anthropic 用 /v1/messages（Base URL 填 http://127.0.0.1:18760）；模型名用 供应商/模型，例如 workbuddy/glm-4.5' : 'OpenAI uses /v1; Anthropic uses /v1/messages (Base URL http://127.0.0.1:18760); model name provider/model, e.g. workbuddy/glm-4.5',
          aliasesText: (() => {
            const list = gateway.aliases ? gateway.aliases() : []
            return list.length ? list.map((a) => `${a.alias} → ${a.target}`).join('\n') : (zh ? '暂无别名' : 'No aliases')
          })(),
          aliasName: draftOf('__gw__').aliasName,
          aliasTarget: draftOf('__gw__').aliasTarget,
        }
      })(),
    }
  }

  ctx.dshGo.panel('relaypool', {
    view: (scope, caps) => {
      uiLocale = String(caps?.locale || 'zh')
      const zh = !uiLocale.startsWith('en')
      const relay = relays[selectedProvider]
      const state = relay.uiState()
      const loginMode = relay.loginMode || ''
      const addName = ADD_ACCOUNT_NAMES[selectedProvider] || { zh: metaOf(selectedProvider).name, en: metaOf(selectedProvider).name }
      const addLabel = zh ? `添加另一个 ${addName.zh} 账号` : `Add ${addName.en} account`
      const loginLabel = zh ? '登录' : 'Sign in'
      const isAutoClaw = loginMode === 'sms' || loginMode === 'oauth'
      const isMagpie = loginMode === 'zcode' || loginMode === 'browser' || loginMode === 'qoder'
      const loginChildren = []
      let loginTip = ''
      if (loginMode === 'sms') loginTip = zh ? '输入 11 位手机号 → 发送验证码 → 填验证码 → 登录；可重复添加多个账号。' : 'Enter an 11-digit phone number, send the code, then sign in. Repeat to add more accounts.'
      else if (loginMode === 'oauth') loginTip = zh ? '选择 Google 或 z.ai 后点网页登录，在浏览器完成授权；也可以粘贴 accessToken / refreshToken 导入。' : 'Pick Google or z.ai and sign in via the browser; or paste accessToken / refreshToken.'
      else if (selectedProvider === 'zcode') loginTip = zh ? '选择登录站点（Z.ai / Z.ai 国内 / BigModel / ZCode App）后点网页登录；也可以粘贴 GLM Coding Plan API Key 并选择来源站点。' : 'Choose a sign-in site (Z.ai / Z.ai China / BigModel / ZCode App) and sign in; or paste a GLM Coding Plan API key.'
      else if (loginMode === 'browser') loginTip = zh ? '点网页登录，在浏览器完成 Trae 授权后自动回到面板；个人版和企业版分开登录。' : 'Tap Web sign-in and authorize Trae in the browser; personal and enterprise accounts sign in separately.'
      else if (selectedProvider === 'qoder-cn') loginTip = zh ? '网页登录授权；企业账号可选 VPC 或专属域并填写实例/域名；也可以粘贴 Personal Access Token。' : 'Use web sign-in; enterprise accounts can pick VPC or dedicated domain and fill the instance/domain; or paste a PAT.'
      else if (loginMode === 'qoder') loginTip = zh ? '点网页登录授权；或粘贴在 Qoder 账号设置里生成的 Personal Access Token。' : 'Use web sign-in, or paste a Personal Access Token from Qoder account settings.'
      else if (selectedProvider.startsWith('workbuddy')) loginTip = zh ? '点下方按钮打开网页登录；可重复添加多个账号（浏览器自动登录旧账号时先退出再用另一个账号登录）。' : 'Tap Add account and sign in on the web page; repeat for more accounts (sign out first if the browser reuses the old account).'
      else if (selectedProvider === 'joycode') loginTip = zh ? '点下方按钮打开 JoyCode 登录页（支持扫码）；登录成功后回到这里点「刷新状态」。' : 'Tap Add account to open the JoyCode sign-in page (QR supported), then tap Refresh here.'
      if (loginMode === 'sms') {
        loginChildren.push(
          { type: 'text', text: addLabel, tone: 'muted' },
          { type: 'textField', label: zh ? '手机号' : 'Phone', bind: 'data.loginPhone', placeholder: '13800138000', maxLength: 11, onChange: 'inputPhone' },
          { type: 'actions', items: [{ label: zh ? '发送验证码' : 'Send code', action: { id: 'acSendCode', args: { phone: { $: 'data.loginPhone' } } } }] },
          { type: 'textField', label: zh ? '验证码' : 'Code', bind: 'data.loginCode', placeholder: '123456', maxLength: 8, onChange: 'inputCode' },
          { type: 'actions', items: [{ label: loginLabel, action: { id: 'acLogin', args: { phone: { $: 'data.loginPhone' }, code: { $: 'data.loginCode' } } }, style: 'primary' }] },
          { type: 'actions', items: [{ label: addLabel, action: { id: 'acLogin', args: { phone: { $: 'data.loginPhone' }, code: { $: 'data.loginCode' } } }, style: 'primary' }] },
        )
      } else if (loginMode === 'oauth') {
        loginChildren.push(
          { type: 'text', text: addLabel, tone: 'muted' },
          { type: 'options', id: 'acVendor', options: [{ label: 'Google', value: 'google' }, { label: 'z.ai', value: 'zai' }], selected: { $: 'data.acVendor' } },
          { type: 'actions', items: [{ label: loginLabel, action: { id: 'acOAuth', args: { vendor: { $: 'data.acVendor' } } }, style: 'primary', icon: 'link' }] },
          { type: 'actions', items: [{ label: addLabel, action: { id: 'acOAuth', args: { vendor: { $: 'data.acVendor' } } }, style: 'primary', icon: 'link' }] },
        )
      }
      if (isAutoClaw) {
        loginChildren.push(
          { type: 'text', text: zh ? '或粘贴 Token 登录' : 'Or paste a token', tone: 'muted' },
          { type: 'textField', label: 'Access Token', bind: 'data.acAccess', placeholder: 'eyJ... 或 Bearer ...', maxLength: 2000, onChange: 'inputAccess' },
          { type: 'textField', label: 'Refresh Token', bind: 'data.acRefresh', placeholder: 'eyJ...', maxLength: 2000, onChange: 'inputRefresh' },
          { type: 'actions', items: [{ label: zh ? '导入 Token' : 'Import token', action: { id: 'acImportToken', args: { access: { $: 'data.acAccess' }, refresh: { $: 'data.acRefresh' } } } }] },
        )
      }
      if (isMagpie) {
        if (loginMode === 'zcode') {
          loginChildren.push(
            { type: 'text', text: addLabel, tone: 'muted' },
            { type: 'options', id: 'mgMethod', options: (relay.loginOptions || []).map((o) => ({ label: o.label, value: o.id })), selected: { $: 'data.mgMethod' } },
            { type: 'actions', items: [{ label: loginLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' } } }, style: 'primary', icon: 'link' }] },
            { type: 'actions', items: [{ label: addLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' } } }, style: 'primary', icon: 'link' }] },
            { type: 'text', text: zh ? '或粘贴 GLM Coding Plan API Key' : 'Or paste a GLM Coding Plan API key', tone: 'muted' },
            { type: 'options', id: 'mgSite', options: (relay.apiKeySites || []).map((o) => ({ label: o.label, value: o.value })), selected: { $: 'data.mgSite' } },
            { type: 'textField', label: 'API Key', bind: 'data.mgKey', placeholder: 'id.secret', maxLength: 500, onChange: 'inputMgKey' },
            { type: 'actions', items: [{ label: zh ? '导入 API Key' : 'Import API key', action: { id: 'mgImportKey', args: { key: { $: 'data.mgKey' }, site: { $: 'data.mgSite' } } } }] },
          )
        } else if (loginMode === 'browser') {
          loginChildren.push(
            { type: 'text', text: addLabel, tone: 'muted' },
            { type: 'actions', items: [{ label: loginLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' } } }, style: 'primary', icon: 'link' }] },
            {
              type: 'actions',
              items: [
                { label: zh ? `添加 ${addName.zh} 个人账号` : `Add ${addName.en} personal`, action: { id: 'mgLogin', args: { method: 'personal' } }, style: 'primary', icon: 'link' },
                { label: zh ? `添加 ${addName.zh} 企业账号` : `Add ${addName.en} team`, action: { id: 'mgLogin', args: { method: 'enterprise' } } },
              ],
            },
          )
        } else if (loginMode === 'qoder') {
          if (selectedProvider === 'qoder-cn' && (relay.loginOptions || []).length > 1) {
            loginChildren.push(
              { type: 'text', text: addLabel, tone: 'muted' },
              { type: 'options', id: 'mgMethod', options: relay.loginOptions.map((o) => ({ label: o.label, value: o.id })), selected: { $: 'data.mgMethod' } },
              { type: 'textField', label: zh ? '企业实例 / 专属域（企业登录时填）' : 'VPC instance / dedicated domain', bind: 'data.mgExtra', placeholder: 'acme 或 https://corp.example.com', maxLength: 200, onChange: 'inputMgExtra' },
              { type: 'actions', items: [{ label: loginLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' }, extra: { $: 'data.mgExtra' } } }, style: 'primary', icon: 'link' }] },
              { type: 'actions', items: [{ label: addLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' }, extra: { $: 'data.mgExtra' } } }, style: 'primary', icon: 'link' }] },
            )
          } else {
            loginChildren.push(
              { type: 'text', text: addLabel, tone: 'muted' },
              { type: 'actions', items: [{ label: loginLabel, action: { id: 'mgLogin', args: { method: 'device' } }, style: 'primary', icon: 'link' }] },
              { type: 'actions', items: [{ label: addLabel, action: { id: 'mgLogin', args: { method: 'device' } }, style: 'primary', icon: 'link' }] },
            )
          }
          loginChildren.push(
            { type: 'text', text: zh ? '或粘贴 Personal Access Token' : 'Or paste a Personal Access Token', tone: 'muted' },
            { type: 'textField', label: 'PAT', bind: 'data.mgPat', placeholder: 'pt-...', maxLength: 500, onChange: 'inputMgPat' },
            { type: 'actions', items: [{ label: zh ? '导入 PAT' : 'Import PAT', action: { id: 'mgImportPat', args: { pat: { $: 'data.mgPat' } } } }] },
          )
        }
      }
      const genericLoginControls = [
        {
          type: 'actions',
          items: [
            { label: loginLabel, action: 'login', style: 'primary', icon: 'link' },
          ],
        },
        {
          type: 'actions',
          items: [
            { label: addLabel, action: 'login', style: 'primary', icon: 'add' },
          ],
        },
      ]
      const providerRows = []
      for (let i = 0; i < PROVIDERS.length; i += 3) {
        providerRows.push({
          type: 'actions',
          items: PROVIDERS.slice(i, i + 3).map((p) => ({
            label: p.id === selectedProvider ? `✓ ${p.name}` : p.name,
            action: { id: 'provider', args: { value: p.id } },
            icon: 'model',
          })),
        })
      }
      const children = [
        {
          type: 'text',
          text: zh ? '问题反馈与建议：304892261@qq.com' : 'Feedback: 304892261@qq.com',
          style: { color: 'red' },
        },
        {
          type: 'row',
          children: [
            { type: 'metric', label: zh ? '可用账号' : 'Usable', value: { $: 'data.statsAccounts' } },
            { type: 'metric', label: zh ? (isMagpie ? '额度账号' : '剩余积分') : (isMagpie ? 'Quota' : 'Credits left'), value: { $: 'data.statsCredits' } },
            { type: 'metric', label: zh ? '累计请求' : 'Requests', value: { $: 'data.statsRequests' } },
            { type: 'metric', label: 'Tokens', value: { $: 'data.statsTokens' } },
          ],
        },
        ...(providerPickerOpen
          ? [
              { type: 'text', text: zh ? '选择服务商' : 'Choose provider', tone: 'muted' },
              ...providerRows,
            ]
          : [
              {
                type: 'actions',
                items: [
                  {
                    label: zh ? `服务商：${metaOf(selectedProvider).name}（点击切换）` : `Provider: ${metaOf(selectedProvider).name} (tap to change)`,
                    action: 'providerToggle',
                    icon: 'model',
                  },
                ],
              },
            ]),
        ...(loginTip ? [{ type: 'text', text: loginTip, tone: 'muted' }] : []),
        ...(loginMode ? loginChildren : genericLoginControls),
        {
          type: 'keyValue',
          items: [
            [zh ? '服务商' : 'Provider', { $: 'data.providerName' }],
            [zh ? '登录方式' : 'Sign-in', { $: 'data.providerLogin' }],
            [zh ? '状态' : 'Status', { $: 'data.statusText' }],
            [zh ? '账号' : 'Account', { $: 'data.account' }],
            [zh ? '模型数' : 'Models', { $: 'data.modelCount' }],
          ],
        },
        {
          type: 'text',
          text: { $: 'data.providerBaseURLText' },
          style: { size: 'caption' },
        },
        { type: 'callout', text: { $: 'data.hint' }, tone: { $: 'data.hintTone' } },
        {
          type: 'actions',
          items: [
            { label: zh ? '刷新状态' : 'Refresh', action: 'refresh' },
            { label: zh ? '刷新模型' : 'Reload models', action: 'models' },
            { label: zh ? '刷新积分' : 'Refresh credits', action: 'credits' },
          ],
        },
        { type: 'text', text: zh ? '账号池（点击账号展开/收起积分详情）' : 'Account pool (tap an account to expand/collapse credits)', tone: 'muted' },
        { type: 'list', items: { $: 'data.accounts' } },
        ...(selectedAccountId
          ? [
              { type: 'text', text: zh ? '积分详情' : 'Credit details', tone: 'muted' },
              {
                type: 'keyValue',
                items: [[zh ? '账号' : 'Account', { $: 'data.selectedName' }]],
              },
              ...(typeof relays[selectedProvider].accountCredits === 'function'
                ? [{
                    type: 'keyValue',
                    items: [
                      [zh ? '套餐' : 'Plan', { $: 'data.selectedPlan' }],
                      [zh ? '积分' : 'Credits', { $: 'data.selectedCredits' }],
                      [zh ? '额外积分' : 'Extra credits', { $: 'data.selectedExtraCredits' }],
                      [zh ? '重置时间' : 'Resets', { $: 'data.selectedReset' }],
                      [zh ? '更新时间' : 'Updated', { $: 'data.selectedCreditsUpdated' }],
                      [zh ? '今日签到' : 'Check-in', { $: 'data.selectedCheckin' }],
                      [zh ? '连续签到' : 'Streak', { $: 'data.selectedCheckinStreak' }],
                      [zh ? '近 7 天' : 'Last 7 days', { $: 'data.selectedCheckinHistory' }],
                    ],
                  }]
                : []),
              {
                type: 'actions',
                items: [
                  { label: { $: 'data.toggleLabel' }, action: 'acctToggle' },
                  { label: zh ? '刷新该号' : 'Refresh', action: 'acctRefresh' },
                  { label: zh ? '删除该号' : 'Remove', action: 'acctRemove' },
                ],
              },
            ]
          : []),
        {
          type: 'actions',
          items: [
            ...(state.hasDisabled ? [{ label: zh ? '全部启用' : 'Enable all', action: 'enableAll' }] : []),
            { label: zh ? '重置统计' : 'Reset stats', action: 'resetStats' },
          ],
        },
        { type: 'text', text: zh ? '自动签到' : 'Auto check-in', tone: 'muted' },
        ...(typeof relay.runCheckin === 'function'
          ? [
              { type: 'text', text: { $: 'data.checkinSummary' }, tone: 'muted' },
              {
                type: 'actions',
                items: [
                  { label: { $: 'data.checkinToggleLabel' }, action: 'checkinToggle' },
                  { label: zh ? '立即签到' : 'Check in now', action: 'checkinNow', style: 'primary' },
                ],
              },
            ]
          : [{ type: 'text', text: zh ? 'JoyCode 暂无签到接口' : 'JoyCode has no check-in endpoint', tone: 'muted' }]),
        { type: 'text', text: zh ? '分配策略' : 'Distribution', tone: 'muted' },
        ...(distPickerOpen
          ? [{
              type: 'options',
              id: 'dist',
              options: DIST_OPTIONS,
              selected: { $: 'data.distribution' },
            }]
          : [{
              type: 'actions',
              items: [{
                label: zh ? `分配策略：${(DIST_OPTIONS.find((o) => o.value === relay.distribution) || DIST_OPTIONS[0]).label}（点击切换）` : `Distribution: ${relay.distribution} (tap to change)`,
                action: 'distToggle',
                icon: 'settings',
              }],
            }]),
        { type: 'text', text: { $: 'data.distHint' }, tone: 'muted' },
      ]
      children.push({
        type: 'text',
        text: zh ? '接入信息：在 App 的「设置 → 模型」添加自定义模型（OpenAI 兼容）' : 'Connection: add a custom OpenAI-compatible model in Settings → Models',
        tone: 'muted',
      })
      children.push({
        type: 'text',
        text: { $: 'data.baseURLText' },
        style: { size: 'caption' },
      })
      children.push({
        type: 'keyValue',
        items: [
          [zh ? '接入 Key' : 'API key', { $: 'data.apiKeyMasked' }],
        ],
      })
      children.push({
        type: 'actions',
        items: [
          { label: { $: 'data.modelsSummary' }, action: 'modelsToggle', icon: 'list' },
        ],
      })
      if (modelsExpanded) {
        children.push({ type: 'text', text: { $: 'data.modelsText' }, tone: 'muted' })
      }
      children.push({
        type: 'actions',
        items: [
          { label: zh ? '复制 Key' : 'Copy key', action: 'copyKey' },
        ],
      })
      children.push({
        type: 'text',
        text: zh ? '统一网关：只配一次，模型名用「供应商/模型」' : 'Unified gateway: one endpoint, model name provider/model',
        tone: 'muted',
      })
      children.push({
        type: 'text',
        text: { $: 'data.gatewayOpenAIAddress' },
        style: { size: 'caption' },
      })
      children.push({
        type: 'text',
        text: { $: 'data.gatewayAnthropicAddress' },
        style: { size: 'caption' },
      })
      children.push({
        type: 'keyValue',
        items: [
          [zh ? '网关 Key' : 'Gateway key', { $: 'data.gatewayKeyMasked' }],
          [zh ? '状态' : 'Status', { $: 'data.gatewayStatus' }],
        ],
      })
      children.push({
        type: 'actions',
        items: [
          { label: zh ? '复制网关 Key' : 'Copy gateway key', action: 'copyGatewayKey' },
        ],
      })
      return { v: 2, type: 'stack', title: { $: 'data.providerTitle' }, children }
    },
    data: (scope, emit) => {
      relays[selectedProvider].refreshCredits?.(false)?.catch?.(() => {})
      const tick = () => emit(snapshot())
      tick()
      const timer = setInterval(tick, 2000)
      return () => clearInterval(timer)
    },
    actions: {
      provider: (scope, event) => {
        const raw = event?.value
        const value = typeof raw === 'string' ? raw : String(raw?.value ?? raw?.id ?? raw?.selected ?? raw?.data?.value ?? '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
          providerPickerOpen = false
          modelsExpanded = false
          saveUi()
        }
        return { refresh: true }
      },
      providerToggle: () => {
        providerPickerOpen = !providerPickerOpen
        return { refresh: true }
      },
      providerA: (scope, event) => {
        const value = String(event?.value?.value || '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
          providerPickerOpen = false
          modelsExpanded = false
          saveUi()
        }
        return { refresh: true }
      },
      providerB: (scope, event) => {
        const value = String(event?.value?.value || '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
          saveUi()
        }
        return { refresh: true }
      },
      login: async (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        try {
          const url = await relays[selectedProvider].loginStart()
          return { link: url, toast: zh ? '已打开登录链接' : 'Sign-in link opened', refresh: true }
        } catch (error) {
          return { toast: (zh ? '登录发起失败：' : 'Sign-in failed: ') + String(error?.message || error).slice(0, 80) }
        }
      },
      inputPhone: (scope, event) => {
        const value = pickInput(event, ['phone', 'value'])
        if (value) draftOf(selectedProvider).phone = value
        return undefined
      },
      inputCode: (scope, event) => {
        const value = pickInput(event, ['code', 'value'])
        if (value) draftOf(selectedProvider).code = value
        return undefined
      },
      inputAccess: (scope, event) => {
        const value = pickInput(event, ['access', 'accessToken', 'value'])
        if (value) draftOf(selectedProvider).access = value
        return undefined
      },
      inputRefresh: (scope, event) => {
        const value = pickInput(event, ['refresh', 'refreshToken', 'value'])
        if (value) draftOf(selectedProvider).refresh = value
        return undefined
      },
      acVendor: (scope, event) => {
        const value = String(event?.value?.value || pickInput(event, ['vendor', 'value']) || '')
        if (value === 'google' || value === 'zai') draftOf(selectedProvider).vendor = value
        return { refresh: true }
      },
      inputMgKey: (scope, event) => {
        const value = pickInput(event, ['key', 'value'])
        if (value) draftOf(selectedProvider).key = value
        return undefined
      },
      inputMgPat: (scope, event) => {
        const value = pickInput(event, ['pat', 'value'])
        if (value) draftOf(selectedProvider).pat = value
        return undefined
      },
      mgMethod: (scope, event) => {
        const value = String(event?.value?.value || pickInput(event, ['method', 'value']) || '')
        if (value) draftOf(selectedProvider).method = value
        return { refresh: true }
      },
      mgSite: (scope, event) => {
        const value = String(event?.value?.value || pickInput(event, ['site', 'value']) || '')
        if (value === 'zai' || value === 'bigmodel') draftOf(selectedProvider).site = value
        return { refresh: true }
      },
      inputMgExtra: (scope, event) => {
        const value = pickInput(event, ['extra', 'value'])
        if (value) draftOf(selectedProvider).extra = value
        return undefined
      },
      mgLogin: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const method = pickInput(event, ['method']) || draft.method || (relay.loginMode === 'zcode' ? 'zai' : relay.loginMode === 'qoder' ? 'device' : 'personal')
        if (typeof relay.startLogin !== 'function') return { toast: '该服务商不支持网页登录' }
        const option = (relay.loginOptions || []).find((o) => o.id === method)
        const inputs = {}
        if (option?.inputKey) {
          const extra = pickInput(event, ['extra']) || draft.extra || ''
          if (!extra) return { toast: cut('请先填写企业实例或专属域') }
          inputs[option.inputKey] = extra
        }
        const res = await relay.startLogin(method, inputs).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok && res.url) return { link: res.url, toast: cut('已打开登录页，完成后回面板'), refresh: true }
        return { toast: cut(res.message || '获取登录链接失败') }
      },
      mgImportKey: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const key = pickInput(event, ['key']) || draft.key
        const site = pickInput(event, ['site']) || draft.site || 'zai'
        if (typeof relay.importApiKey !== 'function') return { toast: '该服务商不支持 API Key 登录' }
        const res = await relay.importApiKey(key, site).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) draft.key = ''
        return { toast: cut(res.message || (res.ok ? 'API Key 已导入' : '导入失败')), refresh: true, ...(res.ok ? { patch: { mgKey: '' } } : {}) }
      },
      mgImportPat: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const pat = pickInput(event, ['pat']) || draft.pat
        if (typeof relay.importPat !== 'function') return { toast: '该服务商不支持 PAT 登录' }
        const res = await relay.importPat(pat).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) draft.pat = ''
        return { toast: cut(res.message || (res.ok ? 'PAT 已导入' : '导入失败')), refresh: true, ...(res.ok ? { patch: { mgPat: '' } } : {}) }
      },
      acSendCode: async (scope, event) => {
        const relay = relays[selectedProvider]
        const phone = pickInput(event, ['phone']) || draftOf(selectedProvider).phone
        if (typeof relay.sendCode !== 'function') return { toast: '该服务商不支持短信登录' }
        const res = await relay.sendCode(phone).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        return { toast: cut(res.message || (res.ok ? '验证码已发送' : '发送失败')), refresh: true }
      },
      acLogin: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const phone = pickInput(event, ['phone']) || draft.phone
        const code = pickInput(event, ['code']) || draft.code
        if (typeof relay.loginWithCode !== 'function') return { toast: '该服务商不支持验证码登录' }
        const res = await relay.loginWithCode(phone, code).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) { draft.code = '' }
        return { toast: cut(res.message || (res.ok ? '登录成功' : '登录失败')), refresh: true, ...(res.ok ? { patch: { loginPhone: '', loginCode: '' } } : {}) }
      },
      acOAuth: async (scope, event) => {
        const relay = relays[selectedProvider]
        const vendor = pickInput(event, ['vendor']) || draftOf(selectedProvider).vendor || 'google'
        if (typeof relay.oauthStart !== 'function') return { toast: '该服务商不支持网页登录' }
        const res = await relay.oauthStart(vendor).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok && res.url) return { link: res.url, toast: cut('已打开登录页，完成后回面板'), refresh: true }
        return { toast: cut(res.message || '获取登录链接失败') }
      },
      acImportToken: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const access = pickInput(event, ['access', 'accessToken']) || draft.access
        const refresh = pickInput(event, ['refresh', 'refreshToken']) || draft.refresh
        if (typeof relay.importToken !== 'function') return { toast: '该服务商不支持 Token 登录' }
        const res = await relay.importToken(access, refresh).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) { draft.access = ''; draft.refresh = '' }
        return { toast: cut(res.message || (res.ok ? 'Token 已导入' : '导入失败')), refresh: true, ...(res.ok ? { patch: { acAccess: '', acRefresh: '' } } : {}) }
      },
      modelsToggle: () => {
        modelsExpanded = !modelsExpanded
        return { refresh: true }
      },
      refresh: async (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        const relay = relays[selectedProvider]
        await relay.refresh(false).catch(() => {})
        if (relay.loggedIn) await relay.refreshModels().catch(() => {})
        return { toast: zh ? '已刷新' : 'Refreshed', refresh: true }
      },
      models: async (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        const relay = relays[selectedProvider]
        if (!relay.loggedIn) return { toast: zh ? '请先登录' : 'Sign in first' }
        const count = await relay.refreshModels().catch(() => 0)
        return { toast: zh ? `模型已更新（${count} 个）` : `Models updated (${count})`, refresh: true }
      },
      credits: async (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        const relay = relays[selectedProvider]
        if (!relay.loggedIn) return { toast: zh ? '请先登录' : 'Sign in first' }
        if (typeof relay.refreshCredits !== 'function') return { toast: zh ? '该服务商没有积分' : 'No credits for this provider' }
        const count = await relay.refreshCredits(true).catch(() => 0)
        return { toast: count > 0 ? (zh ? `积分已更新（${count} 个账号）` : `Credits updated (${count})`) : (zh ? '积分读取失败' : 'Failed to read credits'), refresh: true }
      },
      copy: (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        const relay = relays[selectedProvider]
        if (!relay.loggedIn) return { toast: zh ? '请先登录' : 'Sign in first' }
        return { copy: relay.accessInfo().text.slice(0, 8000), toast: zh ? '接入信息已复制' : 'Connection info copied' }
      },
      copyEmail: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        return { copy: FEEDBACK_EMAIL, toast: zh ? '反馈邮箱已复制' : 'Feedback email copied' }
      },
      copyKey: (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        const key = relays[selectedProvider].accessInfo().apiKey
        if (!key) return { toast: zh ? '没有 Key' : 'No key' }
        return { copy: key, toast: zh ? 'Key 已复制' : 'Key copied' }
      },
      inputAliasName: (scope, event) => {
        const value = pickInput(event, ['alias', 'aliasName', 'value'])
        if (value !== '') draftOf('__gw__').aliasName = value
        return undefined
      },
      inputAliasTarget: (scope, event) => {
        const value = pickInput(event, ['target', 'aliasTarget', 'value'])
        if (value !== '') draftOf('__gw__').aliasTarget = value
        return undefined
      },
      aliasAdd: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const draft = draftOf('__gw__')
        const res = gateway.setAlias(draft.aliasName, draft.aliasTarget)
        if (res.ok) {
          draft.aliasName = ''
          draft.aliasTarget = ''
        }
        return { toast: cut(res.message, 80), refresh: true, ...(res.ok ? { patch: { aliasName: '', aliasTarget: '' } } : {}) }
      },
      aliasRemove: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const draft = draftOf('__gw__')
        const res = gateway.removeAlias(draft.aliasName)
        if (res.ok) draft.aliasName = ''
        return { toast: cut(res.message, 80), refresh: true, ...(res.ok ? { patch: { aliasName: '' } } : {}) }
      },
      copyGatewayKey: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const key = gateway.accessInfo().apiKey
        if (!key) return { toast: zh ? '没有 Key' : 'No key' }
        return { copy: key, toast: zh ? '网关 Key 已复制' : 'Gateway key copied' }
      },
      copyGateway: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        return { copy: gateway.accessInfo().text.slice(0, 8000), toast: zh ? '网关配置已复制' : 'Gateway config copied' }
      },
      acct: (scope, event) => {
        const id = String(event?.value?.id || '')
        if (!id) return { toast: '账号无效' }
        selectedAccountId = selectedAccountId === id ? '' : id
        if (selectedAccountId) relays[selectedProvider].refreshCredits?.(false)?.catch?.(() => {})
        return { refresh: true }
      },
      checkinToggle: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const relay = relays[selectedProvider]
        if (typeof relay.setAutoCheckin !== 'function') return { toast: zh ? '该服务商暂无签到接口' : 'No check-in endpoint' }
        const next = !((typeof relay.getAutoCheckin === 'function' && relay.getAutoCheckin()) || false)
        relay.setAutoCheckin(next)
        return { toast: next ? (zh ? '已开启自动签到' : 'Auto check-in on') : (zh ? '已关闭自动签到' : 'Auto check-in off'), refresh: true }
      },
      checkinNow: async (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const relay = relays[selectedProvider]
        if (typeof relay.runCheckin !== 'function') return { toast: zh ? '该服务商暂无签到接口' : 'No check-in endpoint' }
        const res = await relay.runCheckin(selectedAccountId || '', { force: !!selectedAccountId }).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        let toast
        if (res?.total > 0) {
          const parts = [zh ? `签到完成：成功 ${res.success} 个` : `Check-in done: ${res.success} ok`]
          if (res.failed) parts.push(zh ? `失败 ${res.failed} 个` : `${res.failed} failed`)
          if (res.credits) parts.push(`+${res.credits}`)
          toast = parts.join('，')
        } else {
          toast = res?.message || (zh ? '今日已签到，暂无待签账号' : 'Nothing due today')
        }
        return { toast: cut(toast, 80), refresh: true }
      },
      dist: (scope, event) => {
        const raw = event?.value
        const value = typeof raw === 'string' ? raw : String(raw?.value ?? raw?.selected ?? raw?.data?.value ?? '')
        relays[selectedProvider].setDistribution(value)
        distPickerOpen = false
        return { refresh: true }
      },
      distToggle: () => {
        distPickerOpen = !distPickerOpen
        return { refresh: true }
      },
      acctToggle: (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        if (!selectedAccountId) return { toast: zh ? '请先选账号' : 'Select an account' }
        const row = relays[selectedProvider].accountRows().find((a) => a.id === selectedAccountId)
        const disabled = !(row && row.disabled)
        relays[selectedProvider].setAccountDisabled(selectedAccountId, disabled)
        return { toast: zh ? (disabled ? '已禁用' : '已启用') : (disabled ? 'Disabled' : 'Enabled'), refresh: true }
      },
      acctRefresh: async (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        if (!selectedAccountId) return { toast: zh ? '请先选账号' : 'Select an account' }
        const ok = await relays[selectedProvider].refreshAccountById(selectedAccountId).catch(() => false)
        return { toast: ok ? (zh ? '已刷新该账号' : 'Refreshed') : (zh ? '刷新失败，需重新登录' : 'Failed, sign in again'), refresh: true }
      },
      acctRemove: (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        if (!selectedAccountId) return { toast: zh ? '请先选账号' : 'Select an account' }
        const ok = relays[selectedProvider].removeAccount(selectedAccountId)
        if (ok) selectedAccountId = ''
        return { toast: ok ? (zh ? '已删除账号' : 'Removed') : (zh ? '删除失败' : 'Failed'), refresh: true }
      },
      enableAll: (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        const changed = relays[selectedProvider].enableAllAccounts()
        return { toast: changed > 0 ? (zh ? `已启用 ${changed} 个账号` : `Enabled ${changed} account(s)`) : (zh ? '没有禁用的账号' : 'Nothing to enable'), refresh: true }
      },
      resetStats: (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        relays[selectedProvider].resetStats()
        return { toast: zh ? '统计已清零' : 'Stats reset', refresh: true }
      },
    },
  })
}
