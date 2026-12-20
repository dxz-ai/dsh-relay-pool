// dsh-relay-pool：浏览器登录型模型反代池。
// 目前支持：WorkBuddy 国内版/国际版、JoyCode、AutoClaw 国内版/国际版、ZCode、Trae 国内版/国际版、Qoder 国内版/国际版。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkBuddyRelay, WORKBUDDY_SITES } from './workbuddy.js'
import { createJoyCodeRelay } from './joycode.js'
import { createAutoclawRelay } from './autoclaw.js'
import { createMagpieRelay } from './magpie.js'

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

export function apply(ctx) {
  for (const meta of PROVIDERS) {
    const r = relays[meta.id]
    r.start().catch((error) => console.error(`[dsh-relay-pool] ${meta.id} start failed:`, error?.message || error))
  }
  try {
    ctx.inject(['dshGo'], (sub) => registerUi(sub))
  } catch (error) {
    console.error('[dsh-relay-pool] dshGo bridge unavailable:', error?.message || error)
  }
}

function registerUi(ctx) {
  let selectedProvider = 'workbuddy'
  let selectedAccountId = ''
  const drafts = {}
  const draftOf = (id) => {
    if (!drafts[id]) drafts[id] = { phone: '', code: '', vendor: 'google', access: '', refresh: '', method: '', site: 'zai', key: '', pat: '' }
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
  const metaOf = (id) => PROVIDERS.find((p) => p.id === id) || PROVIDERS[0]

  function snapshot() {
    const meta = metaOf(selectedProvider)
    const relay = relays[selectedProvider]
    const state = relay.uiState()
    const accounts = relay.accountRows()
    const selected = accounts.find((a) => a.id === selectedAccountId)
    const credits = selected && typeof relay.accountCredits === 'function' ? relay.accountCredits(selected.id) : null
    return {
      ...state,
      provider: selectedProvider,
      providerName: meta.name,
      providerOrg: meta.org,
      providerTitle: `反代池 · ${meta.name}`,
      accounts,
      distribution: relay.distribution,
      toggleLabel: selected && selected.disabled ? '启用该号' : '禁用该号',
      acVendor: draftOf(selectedProvider).vendor,
      mgMethod: draftOf(selectedProvider).method || (relay.loginMode === 'zcode' ? 'zai' : relay.loginMode === 'qoder' ? 'device' : 'personal'),
      mgSite: draftOf(selectedProvider).site,
      selectedPlan: credits?.plan || '—',
      selectedCredits: credits?.credits || '—',
      selectedExtraCredits: credits?.extra || '—',
      selectedReset: credits?.reset || '—',
      selectedCreditsUpdated: credits?.updated || '—',
    }
  }

  ctx.dshGo.panel('relaypool', {
    view: (scope, caps) => {
      const zh = !String(caps?.locale || '').startsWith('en')
      const relay = relays[selectedProvider]
      const state = relay.uiState()
      const loginMode = relay.loginMode || ''
      const isAutoClaw = loginMode === 'sms' || loginMode === 'oauth'
      const isMagpie = loginMode === 'zcode' || loginMode === 'browser' || loginMode === 'qoder'
      const loginChildren = []
      if (loginMode === 'sms') {
        loginChildren.push(
          { type: 'text', text: zh ? '手机号登录' : 'Phone sign-in', tone: 'muted' },
          { type: 'textField', label: zh ? '手机号' : 'Phone', bind: 'data.loginPhone', placeholder: '13800138000', maxLength: 11, onChange: 'inputPhone' },
          { type: 'actions', items: [{ label: zh ? '发送验证码' : 'Send code', action: { id: 'acSendCode', args: { phone: { $: 'data.loginPhone' } } } }] },
          { type: 'textField', label: zh ? '验证码' : 'Code', bind: 'data.loginCode', placeholder: '123456', maxLength: 8, onChange: 'inputCode' },
          { type: 'actions', items: [{ label: zh ? '登录' : 'Sign in', action: { id: 'acLogin', args: { phone: { $: 'data.loginPhone' }, code: { $: 'data.loginCode' } } }, style: 'primary' }] },
        )
      } else if (loginMode === 'oauth') {
        loginChildren.push(
          { type: 'text', text: zh ? '网页登录' : 'Web sign-in', tone: 'muted' },
          { type: 'options', id: 'acVendor', options: [{ label: 'Google', value: 'google' }, { label: 'z.ai', value: 'zai' }], selected: { $: 'data.acVendor' } },
          { type: 'actions', items: [{ label: zh ? '网页登录' : 'Web sign-in', action: { id: 'acOAuth', args: { vendor: { $: 'data.acVendor' } } }, style: 'primary', icon: 'link' }] },
        )
      }
      if (isAutoClaw) {
        loginChildren.push(
          { type: 'text', text: zh ? '或粘贴 Token 登录' : 'Or paste a token', tone: 'muted' },
          { type: 'textField', label: 'Access Token', bind: 'data.acAccess', maxLength: 2000, onChange: 'inputAccess' },
          { type: 'textField', label: 'Refresh Token', bind: 'data.acRefresh', maxLength: 2000, onChange: 'inputRefresh' },
          { type: 'actions', items: [{ label: zh ? '导入 Token' : 'Import token', action: { id: 'acImportToken', args: { access: { $: 'data.acAccess' }, refresh: { $: 'data.acRefresh' } } } }] },
        )
      }
      if (isMagpie) {
        if (loginMode === 'zcode') {
          loginChildren.push(
            { type: 'text', text: zh ? 'ZCode 网页登录' : 'ZCode web sign-in', tone: 'muted' },
            { type: 'options', id: 'mgMethod', options: (relay.loginOptions || []).map((o) => ({ label: o.label, value: o.id })), selected: { $: 'data.mgMethod' } },
            { type: 'actions', items: [{ label: zh ? '网页登录' : 'Web sign-in', action: { id: 'mgLogin', args: { method: { $: 'data.mgMethod' } } }, style: 'primary', icon: 'link' }] },
            { type: 'text', text: zh ? '或粘贴 GLM Coding Plan API Key' : 'Or paste a GLM Coding Plan API key', tone: 'muted' },
            { type: 'options', id: 'mgSite', options: (relay.apiKeySites || []).map((o) => ({ label: o.label, value: o.value })), selected: { $: 'data.mgSite' } },
            { type: 'textField', label: 'API Key', bind: 'data.mgKey', maxLength: 500, onChange: 'inputMgKey' },
            { type: 'actions', items: [{ label: zh ? '导入 API Key' : 'Import API key', action: { id: 'mgImportKey', args: { key: { $: 'data.mgKey' }, site: { $: 'data.mgSite' } } } }] },
          )
        } else if (loginMode === 'browser') {
          loginChildren.push(
            { type: 'text', text: zh ? 'Trae 网页登录' : 'Trae web sign-in', tone: 'muted' },
            {
              type: 'actions',
              items: [
                { label: zh ? '网页登录' : 'Web sign-in', action: { id: 'mgLogin', args: { method: 'personal' } }, style: 'primary', icon: 'link' },
                { label: zh ? '企业版登录' : 'Enterprise', action: { id: 'mgLogin', args: { method: 'enterprise' } } },
              ],
            },
          )
        } else if (loginMode === 'qoder') {
          loginChildren.push(
            { type: 'text', text: zh ? 'Qoder 网页登录' : 'Qoder web sign-in', tone: 'muted' },
            { type: 'actions', items: [{ label: zh ? '网页登录' : 'Web sign-in', action: { id: 'mgLogin', args: { method: 'device' } }, style: 'primary', icon: 'link' }] },
            { type: 'text', text: zh ? '或粘贴 Personal Access Token' : 'Or paste a Personal Access Token', tone: 'muted' },
            { type: 'textField', label: 'PAT', bind: 'data.mgPat', maxLength: 500, onChange: 'inputMgPat' },
            { type: 'actions', items: [{ label: zh ? '导入 PAT' : 'Import PAT', action: { id: 'mgImportPat', args: { pat: { $: 'data.mgPat' } } } }] },
          )
        }
      }
      const children = [
        {
          type: 'row',
          children: [
            { type: 'metric', label: zh ? '可用账号' : 'Usable', value: { $: 'data.statsAccounts' } },
            { type: 'metric', label: zh ? '剩余积分' : 'Credits left', value: { $: 'data.statsCredits' } },
            { type: 'metric', label: zh ? '累计请求' : 'Requests', value: { $: 'data.statsRequests' } },
            { type: 'metric', label: 'Tokens', value: { $: 'data.statsTokens' } },
          ],
        },
        {
          type: 'keyValue',
          items: [
            [zh ? '服务商' : 'Provider', { $: 'data.providerName' }],
            [zh ? '状态' : 'Status', { $: 'data.statusText' }],
            [zh ? '账号' : 'Account', { $: 'data.account' }],
            [zh ? '模型数' : 'Models', { $: 'data.modelCount' }],
            [zh ? '网关地址' : 'Base URL', { $: 'data.baseURL' }],
          ],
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
        {
          type: 'options',
          id: 'providerA',
          options: PROVIDERS.slice(0, 5).map((p) => ({ label: p.name, description: `${p.org} · ${p.login}`, value: p.id })),
          selected: { $: 'data.provider' },
        },
        {
          type: 'options',
          id: 'providerB',
          options: PROVIDERS.slice(5).map((p) => ({ label: p.name, description: `${p.org} · ${p.login}`, value: p.id })),
          selected: { $: 'data.provider' },
        },
        { type: 'text', text: zh ? '账号池' : 'Account pool', tone: 'muted' },
        ...(loginMode
          ? loginChildren
          : [{
              type: 'actions',
              items: [
                { label: zh ? '添加账号' : 'Add account', action: 'login', style: 'primary', icon: 'add' },
              ],
            }]),
        { type: 'list', items: { $: 'data.accounts' } },
        {
          type: 'actions',
          items: [
            ...(state.hasDisabled ? [{ label: zh ? '全部启用' : 'Enable all', action: 'enableAll' }] : []),
            { label: zh ? '重置统计' : 'Reset stats', action: 'resetStats' },
          ],
        },
        {
          type: 'options',
          id: 'dist',
          options: DIST_OPTIONS,
          selected: { $: 'data.distribution' },
        },
      ]
      if (selectedAccountId) {
        children.push({
          type: 'actions',
          items: [
            { label: { $: 'data.toggleLabel' }, action: 'acctToggle' },
            { label: zh ? '刷新该号' : 'Refresh', action: 'acctRefresh' },
            { label: zh ? '删除该号' : 'Remove', action: 'acctRemove' },
          ],
        })
        if (typeof relays[selectedProvider].accountCredits === 'function') {
          children.push({
            type: 'keyValue',
            items: [
              [zh ? '套餐' : 'Plan', { $: 'data.selectedPlan' }],
              [zh ? '积分' : 'Credits', { $: 'data.selectedCredits' }],
              [zh ? '额外积分' : 'Extra credits', { $: 'data.selectedExtraCredits' }],
              [zh ? '重置时间' : 'Resets', { $: 'data.selectedReset' }],
              [zh ? '更新时间' : 'Updated', { $: 'data.selectedCreditsUpdated' }],
            ],
          })
        }
      }
      children.push({
        type: 'keyValue',
        items: [
          [zh ? '接入地址' : 'Base URL', { $: 'data.baseURL' }],
          [zh ? '接入 Key' : 'API key', { $: 'data.apiKeyMasked' }],
          [zh ? '模型 ID' : 'Model IDs', { $: 'data.modelsText' }],
        ],
      })
      children.push({
        type: 'actions',
        items: [
          { label: zh ? '复制 Key' : 'Copy key', action: 'copyKey' },
          { label: zh ? '复制接入信息' : 'Copy config', action: 'copy' },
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
        const value = String(event?.value?.value || '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
        }
        return { refresh: true }
      },
      providerA: (scope, event) => {
        const value = String(event?.value?.value || '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
        }
        return { refresh: true }
      },
      providerB: (scope, event) => {
        const value = String(event?.value?.value || '')
        if (relays[value]) {
          selectedProvider = value
          selectedAccountId = ''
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
      mgLogin: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const method = pickInput(event, ['method']) || draft.method || (relay.loginMode === 'zcode' ? 'zai' : relay.loginMode === 'qoder' ? 'device' : 'personal')
        if (typeof relay.startLogin !== 'function') return { toast: '该服务商不支持网页登录' }
        const res = await relay.startLogin(method).catch((error) => ({ ok: false, message: String(error?.message || error) }))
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
        return { toast: cut(res.message || (res.ok ? 'API Key 已导入' : '导入失败')), refresh: true }
      },
      mgImportPat: async (scope, event) => {
        const relay = relays[selectedProvider]
        const draft = draftOf(selectedProvider)
        const pat = pickInput(event, ['pat']) || draft.pat
        if (typeof relay.importPat !== 'function') return { toast: '该服务商不支持 PAT 登录' }
        const res = await relay.importPat(pat).catch((error) => ({ ok: false, message: String(error?.message || error) }))
        return { toast: cut(res.message || (res.ok ? 'PAT 已导入' : '导入失败')), refresh: true }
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
        return { toast: cut(res.message || (res.ok ? '登录成功' : '登录失败')), refresh: true }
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
        return { toast: cut(res.message || (res.ok ? 'Token 已导入' : '导入失败')), refresh: true }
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
      copyKey: (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        const key = relays[selectedProvider].accessInfo().apiKey
        if (!key) return { toast: zh ? '没有 Key' : 'No key' }
        return { copy: key, toast: zh ? 'Key 已复制' : 'Key copied' }
      },
      acct: (scope, event) => {
        const id = String(event?.value?.id || '')
        if (!id) return { toast: '账号无效' }
        selectedAccountId = selectedAccountId === id ? '' : id
        return { refresh: true }
      },
      dist: (scope, event) => {
        const value = String(event?.value?.value || '')
        relays[selectedProvider].setDistribution(value)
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
