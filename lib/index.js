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
  { id: 'raccoon', name: '商汤小浣熊', short: '小浣熊', org: '商汤', port: 18775, login: '网页登录 / Token' },
  { id: 'minimax', name: 'MiniMax Code', short: 'MiniMax', org: 'MiniMax', port: 18776, login: '设备码登录' },
  { id: 'minimax-global', name: 'MiniMax Code 国际版', short: '国际版', org: 'MiniMax', port: 18777, login: '设备码登录' },
  { id: 'codearts', name: 'CodeArts 码道', short: '码道', org: '华为云', port: 18778, login: '华为云网页登录' },
  { id: 'loomy', name: 'Loomy 讯飞', short: 'Loomy', org: '讯飞', port: 18779, login: '短信验证码' },
]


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
        : ['zcode', 'trae-cn', 'trae-global', 'qoder', 'qoder-cn', 'raccoon', 'minimax', 'minimax-global', 'codearts', 'loomy'].includes(meta.id)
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
  let fallbackExpanded = false
  let addAccountExpanded = false
  let pendingRemoveId = ''
  let pendingRemoveAt = 0
  const REMOVE_CONFIRM_MS = 10000
  let uiLocale = 'zh'
  const drafts = {}
  const draftOf = (id) => {
    if (!drafts[id]) drafts[id] = { phone: '', code: '', vendor: 'google', access: '', refresh: '', method: '', site: 'zai', key: '', pat: '', extra: '', prompts: {}, mgCode: '', fallbackModel: '', fallbackTargets: '' }
    return drafts[id]
  }
  const setMgPrompt = (scope, event, key) => {
    const value = textInput(event, ['value', key])
    if (value !== null) {
      const d = draftOf(selectedProvider)
      if (!d.prompts) d.prompts = {}
      d.prompts[key] = value
    }
    return undefined
  }
  const cut = (text, max = 40) => String(text || '').slice(0, max)
  const textInput = (event, keys) => {
    const v = event?.value
    if (typeof v === 'string') return v
    if (v && typeof v === 'object') {
      for (const k of keys) if (typeof v[k] === 'string') return v[k]
      if (typeof v.value === 'string') return v.value
      if (v.data && typeof v.data === 'object') {
        for (const k of keys) if (typeof v.data[k] === 'string') return v.data[k]
      }
    }
    return null
  }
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
    'round-robin': '轮换：每次选最久未用的账号',
    priority: '优先：按添加顺序使用',
    balanced: '均衡：偏向请求少的账号',
    sticky: '粘住：同一对话固定账号',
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
    const fallbackList = gateway.fallbacks ? gateway.fallbacks() : []
    const detailsOf = (prefix, account, credit) => ({
      [`${prefix}Plan`]: credit?.plan || '—',
      [`${prefix}Credits`]: credit?.credits || '—',
      [`${prefix}Extra`]: credit?.extra || '—',
      [`${prefix}Reset`]: credit?.reset || '—',
      [`${prefix}Updated`]: credit?.updated || '—',
      [`${prefix}Checkin`]: account?.checkinText || '—',
      [`${prefix}Streak`]: account?.checkinStreakText || '—',
    })
    const removeArmed = (id) => pendingRemoveId === id && Date.now() - pendingRemoveAt < REMOVE_CONFIRM_MS
    if (pendingRemoveId && !removeArmed(pendingRemoveId)) pendingRemoveId = ''
    return {
      ...state,
      provider: selectedProvider,
      providerName: meta.name,
      providerOrg: meta.org,
      providerLogin: meta.login,
      providerPort: String(meta.port),
      providerTitle: `反代池 · ${meta.name}`,
      ...(() => {
        const rowOf = (a, withSelected) => {
          const lead = a.creditsShort || a.checkinLabel || String(a.trailing || '')
          const subtitle = String(a.subtitle || '').replace(/^最近使用：/, '')
          return {
            title: withSelected && a.id === selectedAccountId ? `✓ ${a.title}` : a.title,
            subtitle,
            trailing: lead,
            ...(a.tone ? { tone: a.tone } : {}),
          }
        }
        const out = {
          accounts: accounts.map((a) => ({ ...rowOf(a, true), action: { id: 'acct', args: { id: a.id } } })),
        }
        // 2 个以上账号用左右滑动的分页（最多 8 页），每页显示一批账号；点账号行展开自己的详情。
        if (accounts.length >= 2) {
          const creditsSupported = typeof relay.accountCredits === 'function'
          const pageSize = Math.max(1, Math.ceil(accounts.length / 8) || 1)
          const pageCount = Math.min(8, Math.ceil(accounts.length / pageSize))
          for (let p = 0; p < pageCount; p += 1) {
            out[`accountPage${p}`] = accounts.slice(p * pageSize, (p + 1) * pageSize)
              .map((a) => ({ ...rowOf(a, true), action: { id: 'acct', args: { id: a.id } } }))
          }
          accounts.forEach((a, i) => {
            const c = creditsSupported ? relay.accountCredits(a.id) : null
            Object.assign(out, detailsOf(`acct${i}`, a, c))
            out[`acct${i}Id`] = a.id
            out[`acct${i}ToggleLabel`] = a.disabled ? (zh ? '启用' : 'Enable') : (zh ? '禁用' : 'Disable')
            out[`acct${i}RemoveLabel`] = removeArmed(a.id) ? (zh ? '确认删除' : 'Confirm') : (zh ? '删除' : 'Remove')
          })
        }
        return out
      })(),
      distribution: relay.distribution,
      distLabel: (DIST_OPTIONS.find((o) => o.value === relay.distribution) || DIST_OPTIONS[0]).label,
      distHint: DIST_HINTS[relay.distribution] || '',
      toggleLabel: selected && selected.disabled ? '启用' : '禁用',
      selectedName: selected ? selected.title : '',
      loginPhone: draftOf(selectedProvider).phone,
      loginCode: draftOf(selectedProvider).code,
      acVendor: draftOf(selectedProvider).vendor,
      acAccess: draftOf(selectedProvider).access,
      acRefresh: draftOf(selectedProvider).refresh,
      mgKey: draftOf(selectedProvider).key,
      mgPat: draftOf(selectedProvider).pat,
      mgMethod: (() => { const opts = relay.loginOptions || []; const m = draftOf(selectedProvider).method; return opts.some((o) => o.id === m) ? m : (opts[0]?.id || 'personal') })(),
      mgSite: draftOf(selectedProvider).site,
      mgExtra: draftOf(selectedProvider).extra,
      mgCode: draftOf(selectedProvider).mgCode,
      ...(() => {
        const opts = relay.loginOptions || []
        const cur = opts.find((o) => o.id === (draftOf(selectedProvider).method || opts[0]?.id)) || opts[0]
        const out = {}
        for (const pr of cur?.prompts || []) out['mgp_' + pr.key] = (draftOf(selectedProvider).prompts || {})[pr.key] || ''
        return out
      })(),
      ...detailsOf('selected', selected, credits),
      selectedRemoveLabel: selected && removeArmed(selected.id) ? (zh ? '确认删除' : 'Confirm') : (zh ? '删除' : 'Remove'),
      checkinSupported,
      autoCheckin,
      checkinSummary: checkinSupported && typeof relay.checkinSummary === 'function' ? relay.checkinSummary() : '',
      checkinToggleLabel: zh ? `自动签到 ${autoCheckin ? '开' : '关'}` : `Auto check-in ${autoCheckin ? 'on' : 'off'}`,
      baseURLText: zh ? `接入地址：${state.baseURL || ''}` : `Base URL: ${state.baseURL || ''}`,
      accessInfoText: zh ? `接入地址：${state.baseURL || ''}` : `Base URL: ${state.baseURL || ''}`,
      providerBaseURLText: zh ? `网关地址：${state.baseURL || ''}` : `Base URL: ${state.baseURL || ''}`,
      modelsSummary: zh
        ? `模型 ID：${state.modelCount || '0'} 个${modelsExpanded ? ' ▴' : ' ▾'}`
        : `Model IDs: ${state.modelCount || '0'}${modelsExpanded ? ' ▴' : ' ▾'}`,
      fallbackSummary: zh
        ? `回退链：${fallbackList.length} 条${fallbackExpanded ? ' ▴' : ' ▾'}`
        : `Fallbacks: ${fallbackList.length}${fallbackExpanded ? ' ▴' : ' ▾'}`,
      fallbackItems: fallbackList.map((f) => ({
        title: `${f.model} → ${f.targets.join('、')}`,
        trailing: zh ? '删除' : 'Remove',
        action: { id: 'fallbackRemove', args: { model: f.model } },
      })),
      fallbackModel: draftOf('__gw__').fallbackModel,
      fallbackTargets: draftOf('__gw__').fallbackTargets,
      ...(() => {
        const gw = gateway.accessInfo()
        const st = gateway.status()
        return {
          gatewayBaseURL: gw.baseURL,
          gatewayAnthropicURL: gw.anthropicBaseURL,
          gatewayOpenAIAddress: `${zh ? 'OpenAI 网关' : 'OpenAI gateway'}：${gw.baseURL}`,
          gatewayAnthropicAddress: `${zh ? 'Anthropic 接口' : 'Anthropic endpoint'}：${gw.anthropicBaseURL}`,
          gatewayTitleText: zh
            ? '统一网关（推荐）：只配一次，模型名用「供应商/模型」'
            : 'Unified gateway (recommended): one endpoint, model name provider/model',
          gatewayInfoText: zh
            ? `OpenAI：${gw.baseURL}\nAnthropic：${gw.anthropicBaseURL}`
            : `OpenAI: ${gw.baseURL}\nAnthropic: ${gw.anthropicBaseURL}`,
          gatewayKeyMasked: `${gw.apiKey.slice(0, 6)}…${gw.apiKey.slice(-4)}`,
          gatewayStatus: st.running ? (zh ? '运行中' : 'running') : (st.lastError || (zh ? '未启动' : 'stopped')),
          gatewayHint: zh ? 'OpenAI 用 /v1；Anthropic 用 /v1/messages（Base URL 填 http://127.0.0.1:18760）；模型名用 供应商/模型，例如 workbuddy/glm-4.5' : 'OpenAI uses /v1; Anthropic uses /v1/messages (Base URL http://127.0.0.1:18760); model name provider/model, e.g. workbuddy/glm-4.5',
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
      const addLabel = zh ? '添加账号' : 'Add account'
      const loginLabel = zh ? '登录' : 'Sign in'
      // 已登录时按钮叫「添加账号」，未登录时叫「登录」；窄屏下只放一个按钮，避免长文案挤压换行。
      const signLabel = state.hasAccounts ? addLabel : loginLabel
      const isAutoClaw = loginMode === 'sms' || loginMode === 'oauth'
      const isMagpie = loginMode === 'zcode' || loginMode === 'browser' || loginMode === 'qoder' || loginMode === 'raccoon' || loginMode === 'generic'
      const loginChildren = []
      let loginTip = ''
      if (loginMode === 'sms') loginTip = zh ? '输入手机号 → 发送验证码 → 填验证码 → 登录；可重复添加账号。' : 'Enter a phone number, send the code, then sign in. Repeat to add accounts.'
      else if (loginMode === 'oauth') loginTip = zh ? '选 Google 或 z.ai 网页登录；也可粘贴 Token 导入。' : 'Pick Google or z.ai to sign in; or paste a token.'
      else if (selectedProvider === 'zcode') loginTip = zh ? '选站点后点网页登录；也可粘贴 GLM Coding Plan Key。' : 'Pick a site and sign in; or paste a GLM Coding Plan key.'
      else if (loginMode === 'browser') loginTip = zh ? '点网页登录完成 Trae 授权；个人版和企业版分开登录。' : 'Sign in to Trae in the browser; personal and enterprise accounts sign in separately.'
      else if (selectedProvider === 'qoder-cn') loginTip = zh ? '网页登录授权；企业账号填实例/专属域；也可粘贴 PAT。' : 'Sign in via web; team accounts fill the instance/domain; or paste a PAT.'
      else if (loginMode === 'qoder') loginTip = zh ? '点网页登录授权，或粘贴 Personal Access Token。' : 'Sign in via web, or paste a Personal Access Token.'
      else if (loginMode === 'raccoon') loginTip = zh ? '点网页登录在浏览器授权；也可粘贴回调链接或 Token。' : 'Sign in in the browser; or paste a callback URL or token.'
      else if (loginMode === 'generic') loginTip = selectedProvider === 'loomy'
        ? (zh ? '短信登录：填手机号后点「发送验证码」，收到后填验证码登录；「网页登录」可打开 loomy.xunfei.cn 拿签到用的网页会话。' : 'SMS: fill the phone number, tap Send code, then fill the code. Web sign-in opens loomy.xunfei.cn for the check-in web session.')
        : (zh ? '选登录方式，按提示填写后点登录。' : 'Pick a sign-in method, fill the fields, then sign in.')
      else if (selectedProvider.startsWith('workbuddy')) loginTip = zh ? '点下方网页登录，可重复添加账号；浏览器自动登录旧账号时先退出。' : 'Sign in on the web page; repeat for more accounts (sign out first if the browser reuses the old account).'
      else if (selectedProvider === 'joycode') loginTip = zh ? '点下方按钮打开 JoyCode 登录页（支持扫码）。' : 'Tap the button to open the JoyCode sign-in page (QR supported).'
      if (loginMode === 'sms') {
        loginChildren.push(
          { type: 'textField', label: zh ? '手机号' : 'Phone', bind: 'data.loginPhone', placeholder: '13800138000', maxLength: 11, onChange: 'inputPhone' },
          { type: 'actions', items: [{ label: zh ? '发送验证码' : 'Send code', action: { id: 'acSendCode', args: { phone: { $: 'data.loginPhone' } } } }] },
          { type: 'textField', label: zh ? '验证码' : 'Code', bind: 'data.loginCode', placeholder: '123456', maxLength: 8, onChange: 'inputCode' },
          { type: 'actions', items: [
            { label: signLabel, action: { id: 'acLogin', args: { phone: { $: 'data.loginPhone' }, code: { $: 'data.loginCode' } } }, style: 'primary', icon: 'link' },
          ] },
        )
      } else if (loginMode === 'oauth') {
        loginChildren.push(
          { type: 'options', id: 'acVendor', options: [{ label: 'Google', value: 'google' }, { label: 'z.ai', value: 'zai' }], selected: { $: 'data.acVendor' } },
          { type: 'actions', items: [
            { label: signLabel, action: { id: 'acOAuth', args: { vendor: { $: 'data.acVendor' } } }, style: 'primary', icon: 'link' },
          ] },
        )
      }
      if (isAutoClaw) {
        loginChildren.push(
          { type: 'textField', label: 'Access Token', bind: 'data.acAccess', placeholder: 'eyJ... 或 Bearer ...', maxLength: 2000, onChange: 'inputAccess' },
          { type: 'textField', label: 'Refresh Token', bind: 'data.acRefresh', placeholder: 'eyJ...', maxLength: 2000, onChange: 'inputRefresh' },
          { type: 'actions', items: [{ label: zh ? '导入 Token' : 'Import token', action: { id: 'acImportToken', args: { access: { $: 'data.acAccess' }, refresh: { $: 'data.acRefresh' } } } }] },
        )
      }
      if (isMagpie) {
        if (loginMode === 'zcode') {
          loginChildren.push(
            { type: 'options', id: 'mgMethod', options: (relay.loginOptions || []).map((o) => ({ label: o.label, value: o.id })), selected: { $: 'data.mgMethod' } },
            { type: 'actions', items: [
              { label: signLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' } } }, style: 'primary', icon: 'link' },
            ] },
            { type: 'text', text: zh ? '或粘贴 GLM Coding Plan API Key' : 'Or paste a GLM Coding Plan API key', tone: 'muted' },
            { type: 'options', id: 'mgSite', options: (relay.apiKeySites || []).map((o) => ({ label: o.label, value: o.value })), selected: { $: 'data.mgSite' } },
            { type: 'textField', label: 'API Key', bind: 'data.mgKey', placeholder: 'id.secret', maxLength: 500, onChange: 'inputMgKey' },
            { type: 'actions', items: [{ label: zh ? '导入 API Key' : 'Import API key', action: { id: 'mgImportKey', args: { key: { $: 'data.mgKey' }, site: { $: 'data.mgSite' } } } }] },
          )
        } else if (loginMode === 'browser') {
          loginChildren.push({
            type: 'actions',
            items: [
              { label: zh ? '个人账号' : 'Personal', action: { id: 'mgLogin', args: { method: 'personal' } }, style: 'primary', icon: 'link' },
              { label: zh ? '企业账号' : 'Team', action: { id: 'mgLogin', args: { method: 'enterprise' } } },
            ],
          })
        } else if (loginMode === 'raccoon') {
          loginChildren.push(
            { type: 'actions', items: [{ label: signLabel, action: { id: 'mgLogin', args: { method: 'browser' } }, style: 'primary', icon: 'link' }] },
            { type: 'text', text: zh ? '或粘贴回调链接 / Token' : 'Or paste a callback URL / token', tone: 'muted' },
            { type: 'textField', label: zh ? '回调链接 / Token' : 'Callback URL / token', bind: 'data.mgPat', placeholder: 'office-raccoon://auth/callback?code=...', maxLength: 4000, onChange: 'inputMgPat' },
            { type: 'actions', items: [{ label: zh ? '导入' : 'Import', action: { id: 'mgImportPat', args: { pat: { $: 'data.mgPat' } } } }] },
          )
        } else if (loginMode === 'qoder') {
          if (selectedProvider === 'qoder-cn' && (relay.loginOptions || []).length > 1) {
            loginChildren.push(
              { type: 'options', id: 'mgMethod', options: relay.loginOptions.map((o) => ({ label: o.label, value: o.id })), selected: { $: 'data.mgMethod' } },
              { type: 'textField', label: zh ? '企业实例 / 专属域（企业登录时填）' : 'VPC instance / dedicated domain', bind: 'data.mgExtra', placeholder: 'acme 或 https://corp.example.com', maxLength: 200, onChange: 'inputMgExtra' },
              { type: 'actions', items: [
                { label: signLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' }, extra: { $: 'data.mgExtra' } } }, style: 'primary', icon: 'link' },
              ] },
            )
          } else {
            loginChildren.push({
              type: 'actions',
              items: [
                { label: signLabel, action: { id: 'mgLogin', args: { method: 'device' } }, style: 'primary', icon: 'link' },
              ],
            })
          }
          loginChildren.push(
            { type: 'text', text: zh ? '或粘贴 Personal Access Token' : 'Or paste a Personal Access Token', tone: 'muted' },
            { type: 'textField', label: 'PAT', bind: 'data.mgPat', placeholder: 'pt-...', maxLength: 500, onChange: 'inputMgPat' },
            { type: 'actions', items: [{ label: zh ? '导入 PAT' : 'Import PAT', action: { id: 'mgImportPat', args: { pat: { $: 'data.mgPat' } } } }] },
          )
        } else if (loginMode === 'generic') {
          const opts = relay.loginOptions || []
          const curId = opts.some((o) => o.id === draftOf(selectedProvider).method) ? draftOf(selectedProvider).method : (opts[0]?.id || '')
          const cur = opts.find((o) => o.id === curId) || opts[0]
          const codeFlow = cur?.codeFlow === true
          const waitingCode = codeFlow && state.loginStatus === 'code'
          if (opts.length > 1) {
            loginChildren.push({ type: 'options', id: 'mgMethod', options: opts.map((o) => ({ label: o.label, value: o.id })), selected: { $: 'data.mgMethod' } })
          }
          for (const pr of cur?.prompts || []) {
            loginChildren.push({ type: 'textField', label: pr.label, bind: 'data.mgp_' + pr.key, placeholder: pr.placeholder || '', maxLength: 500, onChange: 'inputMgp_' + pr.key })
          }
          if (codeFlow) {
            // 验证码登录：先发验证码，收到后再填验证码登录，不用先点「登录」。
            loginChildren.push({ type: 'actions', items: [
              { label: waitingCode ? (zh ? '重新发送验证码' : 'Resend code') : (zh ? '发送验证码' : 'Send code'), action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' } } }, ...(waitingCode ? {} : { style: 'primary', icon: 'link' }) },
            ] })
            if (waitingCode) {
              loginChildren.push({ type: 'textField', label: zh ? '验证码' : 'Code', bind: 'data.mgCode', placeholder: '123456', maxLength: 12, onChange: 'inputMgCode' })
              loginChildren.push({ type: 'actions', items: [
                { label: zh ? '登录' : 'Sign in', action: { id: 'mgSubmitCode', args: { code: { $: 'data.mgCode' } } }, style: 'primary', icon: 'link' },
              ] })
            }
          } else {
            loginChildren.push({ type: 'actions', items: [
              { label: signLabel, action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' } } }, style: 'primary', icon: 'link' },
            ] })
          }
          if (relay.webUrl) {
            loginChildren.push({ type: 'actions', items: [
              { label: zh ? '网页登录' : 'Web sign-in', action: 'mgOpenWeb' },
            ] })
          }
        }
      }
      const genericLoginControls = [
        {
          type: 'actions',
          items: [
            { label: signLabel, action: 'login', style: 'primary', icon: 'link' },
          ],
        },
      ]
      // 单个 options 组件最多 8 项（App 会把多的截掉），10 个服务商拆成两组。
      const providerOptionItems = PROVIDERS.map((p) => ({ label: p.name, value: p.id }))
      const providerOptions = [
        {
          type: 'options',
          id: 'provider',
          options: providerOptionItems.slice(0, 8),
          selected: { $: 'data.provider' },
        },
        ...(providerOptionItems.length > 8
          ? [{
              type: 'options',
              id: 'providerMore',
              options: providerOptionItems.slice(8, 16),
              selected: { $: 'data.provider' },
            }]
          : []),
        ...(providerOptionItems.length > 16
          ? [{
              type: 'options',
              id: 'providerMore2',
              options: providerOptionItems.slice(16),
              selected: { $: 'data.provider' },
            }]
          : []),
      ]
      const acctRowCount = relays[selectedProvider].accountRows().length
      const carouselMode = acctRowCount >= 2
      const isWorkBuddy = selectedProvider.startsWith('workbuddy')
      const detailRows = (prefix) => {
        const rows = []
        if (isWorkBuddy || isMagpie) rows.push([zh ? '套餐' : 'Plan', { $: `data.${prefix}Plan` }])
        rows.push([zh ? (isMagpie ? '额度' : '积分') : 'Credits', { $: `data.${prefix}Credits` }])
        if (isWorkBuddy || isAutoClaw) rows.push([zh ? (isAutoClaw ? '钱包' : '额外积分') : (isAutoClaw ? 'Wallet' : 'Extra credits'), { $: `data.${prefix}Extra` }])
        if (isWorkBuddy) rows.push([zh ? '重置时间' : 'Resets', { $: `data.${prefix}Reset` }])
        rows.push([zh ? '更新时间' : 'Updated', { $: `data.${prefix}Updated` }])
        rows.push([zh ? '今日签到' : 'Check-in', { $: `data.${prefix}Checkin` }])
        rows.push([zh ? '连续签到' : 'Streak', { $: `data.${prefix}Streak` }])
        return rows
      }
      const children = [
        {
          type: 'text',
          text: zh ? '反馈：304892261@qq.com' : 'Feedback: 304892261@qq.com',
          style: { color: 'red' },
        },
        {
          // 用 keyValue 而不是大号 metric：窄侧栏（聊天页插件页签）里也不会把数字挤成四行。
          type: 'keyValue',
          items: [
            [zh ? '可用账号' : 'Usable', { $: 'data.statsAccounts' }],
            [zh ? (isMagpie ? '额度账号' : '剩余积分') : (isMagpie ? 'Quota' : 'Credits left'), { $: 'data.statsCredits' }],
            [zh ? '累计请求' : 'Requests', { $: 'data.statsRequests' }],
            ['Tokens', { $: 'data.statsTokens' }],
          ],
        },
        ...(providerPickerOpen
          ? [
              { type: 'text', text: zh ? '选择服务商' : 'Choose provider', tone: 'muted' },
              ...providerOptions,
            ]
          : [
              {
                type: 'actions',
                items: [
                  {
                    label: `${metaOf(selectedProvider).name} ▾`,
                    action: 'providerToggle',
                  },
                ],
              },
            ]),
        ...(loginTip && (!state.hasAccounts || addAccountExpanded) ? [{ type: 'text', text: loginTip, tone: 'muted' }] : []),
        ...(loginMode
          ? state.hasAccounts && !addAccountExpanded
            ? [{ type: 'actions', items: [{ label: addLabel, action: 'toggleAdd', icon: 'add' }] }]
            : [
                ...loginChildren,
                ...(state.hasAccounts
                  ? [{ type: 'actions', items: [{ label: zh ? '收起' : 'Hide', action: 'toggleAdd' }] }]
                  : []),
              ]
          : genericLoginControls),
        {
          type: 'keyValue',
          items: [
            [zh ? '状态' : 'Status', { $: 'data.statusText' }],
            [zh ? '账号' : 'Account', { $: 'data.account' }],
            [zh ? '模型数' : 'Models', { $: 'data.modelCount' }],
          ],
        },
        { type: 'callout', text: { $: 'data.hint' }, tone: { $: 'data.hintTone' } },
        {
          type: 'actions',
          items: [
            { label: zh ? '刷新' : 'Refresh', action: 'refresh' },
            ...(state.hasDisabled ? [{ label: zh ? '全部启用' : 'Enable all', action: 'enableAll' }] : []),
            { label: zh ? '重置统计' : 'Reset stats', action: 'resetStats' },
          ],
        },
        ...(!state.hasAccounts
          ? []
          : (() => {
              const acctRows = relays[selectedProvider].accountRows()
              const total = acctRows.length
              const creditsSupported = typeof relays[selectedProvider].accountCredits === 'function'
              const pageSize = Math.max(1, Math.ceil(total / 8) || 1)
              const pageCount = Math.min(8, Math.ceil(total / pageSize))
              if (total <= 1 || pageCount <= 1) return [{ type: 'list', items: { $: 'data.accounts' } }]
              return [{
                type: 'carousel',
                items: Array.from({ length: pageCount }, (_, p) => {
                  const from = p * pageSize
                  const to = Math.min(total, from + pageSize)
                  const pageChildren = [{ type: 'list', items: { $: `data.accountPage${p}` } }]
                  acctRows.slice(from, to).forEach((account, k) => {
                    const idx = from + k
                    if (selectedAccountId !== account.id) return
                    const err = creditsSupported ? String(relays[selectedProvider].accountCredits(account.id)?.error || '').slice(0, 80) : ''
                    if (creditsSupported) pageChildren.push({ type: 'keyValue', items: detailRows(`acct${idx}`) })
                    if (err) pageChildren.push({ type: 'text', text: `${zh ? '积分读取失败' : 'Credits error'}：${err}`, tone: 'warn' })
                    pageChildren.push({
                      type: 'actions',
                      items: [
                        { label: { $: `data.acct${idx}ToggleLabel` }, action: { id: 'acctToggle', args: { id: { $: `data.acct${idx}Id` } } } },
                        { label: zh ? '刷新' : 'Refresh', action: { id: 'acctRefresh', args: { id: { $: `data.acct${idx}Id` } } } },
                      ],
                    })
                    pageChildren.push({
                      type: 'actions',
                      items: [
                        { label: { $: `data.acct${idx}RemoveLabel` }, action: { id: 'acctRemove', args: { id: { $: `data.acct${idx}Id` } } } },
                      ],
                    })
                  })
                  const label = pageSize === 1
                    ? (zh ? `账号 ${from + 1}/${total}` : `Accounts ${from + 1}/${total}`)
                    : (zh ? `账号 ${from + 1}-${to}/${total}` : `Accounts ${from + 1}-${to}/${total}`)
                  return { label, children: pageChildren }
                }),
              }]
            })()),
        ...(selectedAccountId && !carouselMode
          ? (() => {
              const sel = relays[selectedProvider].accountRows().find((a) => a.id === selectedAccountId)
              if (!sel) return []
              const creditsSupported = typeof relays[selectedProvider].accountCredits === 'function'
              const err = creditsSupported ? String(relays[selectedProvider].accountCredits(sel.id)?.error || '').slice(0, 80) : ''
              return [
                ...(creditsSupported ? [{ type: 'keyValue', items: detailRows('selected') }] : []),
                ...(err ? [{ type: 'text', text: `${zh ? '积分读取失败' : 'Credits error'}：${err}`, tone: 'warn' }] : []),
                {
                  type: 'actions',
                  items: [
                    { label: { $: 'data.toggleLabel' }, action: { id: 'acctToggle', args: { id: sel.id } } },
                    { label: zh ? '刷新' : 'Refresh', action: { id: 'acctRefresh', args: { id: sel.id } } },
                  ],
                },
                {
                  type: 'actions',
                  items: [
                    { label: { $: 'data.selectedRemoveLabel' }, action: { id: 'acctRemove', args: { id: sel.id } } },
                  ],
                },
              ]
            })()
          : []),
        ...(typeof relay.runCheckin === 'function'
          ? [
              ...(state.hasAccounts ? [{ type: 'text', text: { $: 'data.checkinSummary' }, tone: 'muted' }] : []),
              {
                type: 'actions',
                items: [
                  { label: { $: 'data.checkinToggleLabel' }, action: 'checkinToggle' },
                  { label: zh ? '立即签到' : 'Check in now', action: 'checkinNow', style: 'primary' },
                ],
              },
            ]
          : [{ type: 'text', text: zh ? 'JoyCode 暂无签到接口' : 'JoyCode has no check-in endpoint', tone: 'muted' }]),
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
                label: zh ? `分配策略：${(DIST_OPTIONS.find((o) => o.value === relay.distribution) || DIST_OPTIONS[0]).label} ▾` : `Distribution: ${relay.distribution} ▾`,
                action: 'distToggle',
                icon: 'settings',
              }],
            }]),
        { type: 'text', text: { $: 'data.distHint' }, tone: 'muted' },
      ]
      // 地址用 caption 字号单独成行：窄侧栏、大字号下也不会把 URL 从中间折断。
      children.push({
        type: 'text',
        text: { $: 'data.accessInfoText' },
        tone: 'muted',
        style: { size: 'caption' },
      })
      children.push({
        type: 'callout',
        text: { $: 'data.gatewayTitleText' },
        tone: 'info',
      })
      children.push({
        type: 'text',
        text: { $: 'data.gatewayInfoText' },
        tone: 'muted',
        style: { size: 'caption' },
      })
      children.push({
        type: 'keyValue',
        items: [
          [zh ? '接入 Key' : 'API key', { $: 'data.apiKeyMasked' }],
          [zh ? '网关 Key' : 'Gateway key', { $: 'data.gatewayKeyMasked' }],
          [zh ? '状态' : 'Status', { $: 'data.gatewayStatus' }],
        ],
      })
      children.push({
        type: 'actions',
        items: [
          { label: { $: 'data.modelsSummary' }, action: 'modelsToggle', icon: 'list' },
          { label: { $: 'data.fallbackSummary' }, action: 'fallbackToggle', icon: 'retry' },
        ],
      })
      if (modelsExpanded) {
        children.push({ type: 'text', text: { $: 'data.modelsText' }, tone: 'muted' })
      }
      if (fallbackExpanded) {
        const fallbackCount = gateway.fallbacks ? gateway.fallbacks().length : 0
        children.push({
          type: 'stack',
          children: [
            ...(fallbackCount > 0
              ? [{ type: 'list', items: { $: 'data.fallbackItems' } }]
              : [{ type: 'text', text: zh ? '暂无回退链' : 'No fallback chains', tone: 'muted' }]),
            { type: 'textField', label: zh ? '主模型' : 'Primary model', bind: 'data.fallbackModel', placeholder: 'workbuddy/glm-4.6', maxLength: 200, onChange: 'inputFallbackModel' },
            { type: 'textField', label: zh ? '备选模型（逗号分隔，按顺序）' : 'Fallback models (comma separated)', bind: 'data.fallbackTargets', placeholder: 'zcode/glm-5, autoclaw-cn/zaicoding_glm-5.3', maxLength: 800, onChange: 'inputFallbackTargets' },
            { type: 'actions', items: [{ label: zh ? '保存回退链' : 'Save fallback', action: 'fallbackSave', style: 'primary' }] },
          ],
        })
      }
      children.push({
        type: 'actions',
        items: [
          { label: zh ? '复制 Key' : 'Copy key', action: 'copyKey' },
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
          distPickerOpen = false
          modelsExpanded = false
          fallbackExpanded = false
          addAccountExpanded = false
          pendingRemoveId = ''
          saveUi()
        }
        return { refresh: true }
      },
      providerMore: (scope, event) => {
        const raw = event?.value
        const value = typeof raw === 'string' ? raw : String(raw?.value ?? raw?.id ?? raw?.selected ?? raw?.data?.value ?? '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
          providerPickerOpen = false
          distPickerOpen = false
          modelsExpanded = false
          fallbackExpanded = false
          addAccountExpanded = false
          pendingRemoveId = ''
          saveUi()
        }
        return { refresh: true }
      },
      providerMore2: (scope, event) => {
        const raw = event?.value
        const value = typeof raw === 'string' ? raw : String(raw?.value ?? raw?.id ?? raw?.selected ?? raw?.data?.value ?? '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
          providerPickerOpen = false
          distPickerOpen = false
          modelsExpanded = false
          fallbackExpanded = false
          addAccountExpanded = false
          pendingRemoveId = ''
          saveUi()
        }
        return { refresh: true }
      },
      providerToggle: () => {
        providerPickerOpen = !providerPickerOpen
        return { refresh: true }
      },
      toggleAdd: () => {
        addAccountExpanded = !addAccountExpanded
        return { refresh: true }
      },
      login: async (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        try {
          const url = await relays[selectedProvider].loginStart()
          return { link: url, toast: zh ? '已打开登录链接' : 'Sign-in link opened', refresh: true }
        } catch (error) {
          return { toast: (zh ? '登录发起失败：' : 'Sign-in failed: ') + String(error?.message || error).slice(0, 80) }
        }
      },
      inputPhone: (scope, event) => {
        const value = textInput(event, ['phone', 'value'])
        if (value !== null) draftOf(selectedProvider).phone = value.slice(0, 32)
        return undefined
      },
      inputCode: (scope, event) => {
        const value = textInput(event, ['code', 'value'])
        if (value !== null) draftOf(selectedProvider).code = value.slice(0, 32)
        return undefined
      },
      inputAccess: (scope, event) => {
        const value = textInput(event, ['access', 'accessToken', 'value'])
        if (value !== null) draftOf(selectedProvider).access = value
        return undefined
      },
      inputRefresh: (scope, event) => {
        const value = textInput(event, ['refresh', 'refreshToken', 'value'])
        if (value !== null) draftOf(selectedProvider).refresh = value
        return undefined
      },
      acVendor: (scope, event) => {
        const value = String(event?.value?.value || pickInput(event, ['vendor', 'value']) || '')
        if (value === 'google' || value === 'zai') draftOf(selectedProvider).vendor = value
        return { refresh: true }
      },
      inputMgKey: (scope, event) => {
        const value = textInput(event, ['key', 'value'])
        if (value !== null) draftOf(selectedProvider).key = value
        return undefined
      },
      inputMgPat: (scope, event) => {
        const value = textInput(event, ['pat', 'value'])
        if (value !== null) draftOf(selectedProvider).pat = value
        return undefined
      },
      mgOpenWeb: (scope, event) => {
        const relay = relays[selectedProvider]
        if (!relay.webUrl) return { toast: cut('该服务商没有网页登录地址') }
        return { link: relay.webUrl, toast: cut('已打开网页登录') }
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
      inputMgp_phone: (scope, event) => setMgPrompt(scope, event, 'phone'),
      inputMgp_webSession: (scope, event) => setMgPrompt(scope, event, 'webSession'),
      inputMgp_session: (scope, event) => setMgPrompt(scope, event, 'session'),
      inputMgp_username: (scope, event) => setMgPrompt(scope, event, 'username'),
      inputMgp_password: (scope, event) => setMgPrompt(scope, event, 'password'),
      inputMgp_apiKey: (scope, event) => setMgPrompt(scope, event, 'apiKey'),
      inputMgCode: (scope, event) => {
        const value = textInput(event, ['code', 'value'])
        if (value !== null) draftOf(selectedProvider).mgCode = value.slice(0, 32)
        return undefined
      },
      mgSubmitCode: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const code = pickInput(event, ['code']) || draft.mgCode || ''
        if (typeof relay.submitLoginCode !== 'function') return { toast: '该服务商不支持验证码登录' }
        const res = await relay.submitLoginCode(code).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) { draft.mgCode = ''; addAccountExpanded = false }
        return { toast: cut(res.message || (res.ok ? '登录成功' : '验证码错误')), refresh: true, ...(res.ok ? { patch: { mgCode: '' } } : {}) }
      },
      mgLogin: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const opts = relay.loginOptions || []
        const wantMethod = pickInput(event, ['method']) || draft.method
        const method = opts.some((o) => o.id === wantMethod) ? wantMethod : (opts[0]?.id || 'personal')
        if (typeof relay.startLogin !== 'function') return { toast: '该服务商不支持网页登录' }
        const option = (relay.loginOptions || []).find((o) => o.id === method)
        const inputs = {}
        if (option?.inputKey) {
          const extra = pickInput(event, ['extra']) || draft.extra || ''
          if (!extra) return { toast: cut('请先填写企业实例或专属域') }
          inputs[option.inputKey] = extra
        }
        if (option?.prompts) {
          for (const pr of option.prompts) {
            const v = draft.prompts?.[pr.key] ?? ''
            if (pr.required !== false && !String(v).trim()) return { toast: cut(`请先填写：${pr.label}`) }
            if (String(v).trim()) inputs[pr.key] = String(v)
          }
        }
        const res = await relay.startLogin(method, inputs, selectedAccountId ? { accountId: selectedAccountId } : {}).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok && !res.needsCode) addAccountExpanded = false
        if (res.ok && res.url) return { link: res.url, toast: cut('已打开登录页，完成后回面板'), refresh: true }
        return { toast: cut(res.message || '获取登录链接失败'), refresh: true }
      },
      mgImportKey: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const key = pickInput(event, ['key']) || draft.key
        const site = pickInput(event, ['site']) || draft.site || 'zai'
        if (typeof relay.importApiKey !== 'function') return { toast: '该服务商不支持 API Key 登录' }
        const res = await relay.importApiKey(key, site).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) { draft.key = ''; addAccountExpanded = false }
        return { toast: cut(res.message || (res.ok ? 'API Key 已导入' : '导入失败')), refresh: true, ...(res.ok ? { patch: { mgKey: '' } } : {}) }
      },
      mgImportPat: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const pat = pickInput(event, ['pat']) || draft.pat
        if (typeof relay.importPat !== 'function') return { toast: '该服务商不支持 PAT 登录' }
        const res = await relay.importPat(pat).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) { draft.pat = ''; addAccountExpanded = false }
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
        if (res.ok) { draft.phone = ''; draft.code = ''; addAccountExpanded = false }
        return { toast: cut(res.message || (res.ok ? '登录成功' : '登录失败')), refresh: true, ...(res.ok ? { patch: { loginPhone: '', loginCode: '' } } : {}) }
      },
      acOAuth: async (scope, event) => {
        const relay = relays[selectedProvider]
        const vendor = pickInput(event, ['vendor']) || draftOf(selectedProvider).vendor || 'google'
        if (typeof relay.oauthStart !== 'function') return { toast: '该服务商不支持网页登录' }
        const res = await relay.oauthStart(vendor).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        if (res.ok) addAccountExpanded = false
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
        if (res.ok) { draft.access = ''; draft.refresh = ''; addAccountExpanded = false }
        return { toast: cut(res.message || (res.ok ? 'Token 已导入' : '导入失败')), refresh: true, ...(res.ok ? { patch: { acAccess: '', acRefresh: '' } } : {}) }
      },
      modelsToggle: () => {
        modelsExpanded = !modelsExpanded
        return { refresh: true }
      },
      fallbackToggle: () => {
        fallbackExpanded = !fallbackExpanded
        return { refresh: true }
      },
      inputFallbackModel: (scope, event) => {
        const value = pickInput(event, ['model', 'fallbackModel', 'value'])
        draftOf('__gw__').fallbackModel = String(value || '')
        return undefined
      },
      inputFallbackTargets: (scope, event) => {
        const value = pickInput(event, ['targets', 'fallbackTargets', 'value'])
        draftOf('__gw__').fallbackTargets = String(value || '')
        return undefined
      },
      fallbackSave: (scope, event) => {
        const draft = draftOf('__gw__')
        const res = gateway.setFallback(draft.fallbackModel, draft.fallbackTargets)
        if (res.ok) {
          draft.fallbackModel = ''
          draft.fallbackTargets = ''
        }
        return { toast: cut(res.message, 80), refresh: true, ...(res.ok ? { patch: { fallbackModel: '', fallbackTargets: '' } } : {}) }
      },
      fallbackRemove: (scope, event) => {
        const draft = draftOf('__gw__')
        const model = pickInput(event, ['model', 'fallbackModel', 'value']) || draft.fallbackModel
        const res = gateway.removeFallback(model)
        if (res.ok) draft.fallbackModel = ''
        return { toast: cut(res.message, 80), refresh: true, ...(res.ok ? { patch: { fallbackModel: '' } } : {}) }
      },
      refresh: async (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const relay = relays[selectedProvider]
        if (!relay.loggedIn) {
          await relay.refresh(false).catch(() => {})
          return { toast: zh ? '未登录，请先登录' : 'Not signed in', refresh: true }
        }
        const failed = []
        try { await relay.refresh(false) } catch { failed.push(zh ? '状态' : 'status') }
        let models = 0
        try { models = await relay.refreshModels() } catch { failed.push(zh ? '模型' : 'models') }
        if (typeof models !== 'number') models = 0
        let credits = null
        if (typeof relay.refreshCredits === 'function') {
          try { credits = await relay.refreshCredits(true) } catch { failed.push(zh ? '积分' : 'credits') }
        }
        let toast
        if (failed.length) {
          toast = zh ? `部分刷新失败：${failed.join('、')}` : `Refresh failed: ${failed.join(', ')}`
        } else {
          const parts = [zh ? `模型 ${models} 个` : `${models} models`]
          if (credits !== null) {
            parts.push(credits > 0
              ? (zh ? `积分已更新（${credits} 个账号）` : `credits updated (${credits})`)
              : (zh ? '积分未更新' : 'credits not updated'))
          }
          toast = (zh ? '已刷新：' : 'Refreshed: ') + parts.join('，')
        }
        return { toast: cut(toast, 40), refresh: true }
      },
      copyKey: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const key = relays[selectedProvider].accessInfo().apiKey
        if (!key) return { toast: zh ? '没有 Key' : 'No key' }
        return { copy: key, toast: zh ? 'Key 已复制' : 'Key copied' }
      },
      copyGatewayKey: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const key = gateway.accessInfo().apiKey
        if (!key) return { toast: zh ? '没有 Key' : 'No key' }
        return { copy: key, toast: zh ? '网关 Key 已复制' : 'Gateway key copied' }
      },
      acct: (scope, event) => {
        const id = String(event?.value?.id || '')
        if (!id) return { toast: '账号无效' }
        pendingRemoveId = ''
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
        const res = await relay.runCheckin('', {}).catch((error) => ({ ok: false, message: String(error?.message || error) }))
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
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const id = String(event?.value?.id || '') || selectedAccountId
        if (!id) return { toast: zh ? '请先选账号' : 'Select an account' }
        const row = relays[selectedProvider].accountRows().find((a) => a.id === id)
        const disabled = !(row && row.disabled)
        relays[selectedProvider].setAccountDisabled(id, disabled)
        return { toast: zh ? (disabled ? '已禁用' : '已启用') : (disabled ? 'Disabled' : 'Enabled'), refresh: true }
      },
      acctRefresh: async (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const id = String(event?.value?.id || '') || selectedAccountId
        if (!id) return { toast: zh ? '请先选账号' : 'Select an account' }
        const ok = await relays[selectedProvider].refreshAccountById(id).catch(() => false)
        return { toast: ok ? (zh ? '已刷新该账号' : 'Refreshed') : (zh ? '刷新失败，需重新登录' : 'Failed, sign in again'), refresh: true }
      },
      acctRemove: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const id = String(event?.value?.id || '') || selectedAccountId
        if (!id) return { toast: zh ? '请先选账号' : 'Select an account' }
        if (!(pendingRemoveId === id && Date.now() - pendingRemoveAt < REMOVE_CONFIRM_MS)) {
          pendingRemoveId = id
          pendingRemoveAt = Date.now()
          return { toast: zh ? '再点一次确认删除' : 'Tap again to confirm', refresh: true }
        }
        pendingRemoveId = ''
        pendingRemoveAt = 0
        const ok = relays[selectedProvider].removeAccount(id)
        if (ok && selectedAccountId === id) selectedAccountId = ''
        return { toast: ok ? (zh ? '已删除账号' : 'Removed') : (zh ? '删除失败' : 'Failed'), refresh: true }
      },
      enableAll: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        const changed = relays[selectedProvider].enableAllAccounts()
        return { toast: changed > 0 ? (zh ? `已启用 ${changed} 个账号` : `Enabled ${changed} account(s)`) : (zh ? '没有禁用的账号' : 'Nothing to enable'), refresh: true }
      },
      resetStats: (scope, event) => {
        const zh = !String(event?.locale || uiLocale || 'zh').startsWith('en')
        relays[selectedProvider].resetStats()
        return { toast: zh ? '统计已清零' : 'Stats reset', refresh: true }
      },
    },
  })
}
