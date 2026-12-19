// dsh-relay-pool：浏览器登录型模型反代池。
// 目前支持：WorkBuddy 国内版、WorkBuddy 国际版、JoyCode。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createWorkBuddyRelay, WORKBUDDY_SITES } from './workbuddy.js'
import { createJoyCodeRelay } from './joycode.js'

export const name = 'dsh-relay-pool'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const ROOT = path.join(HOME, '.relay-pool')

const PROVIDERS = [
  { id: 'workbuddy', name: 'WorkBuddy 国内版', short: '国内版', org: '腾讯', port: 18765 },
  { id: 'workbuddy-ai', name: 'WorkBuddy 国际版', short: '国际版', org: '腾讯', port: 18766 },
  { id: 'joycode', name: 'JoyCode', short: 'JoyCode', org: '京东云', port: 18767 },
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
    return {
      ...state,
      provider: selectedProvider,
      providerName: meta.name,
      providerOrg: meta.org,
      providerTitle: `反代池 · ${meta.name}`,
      accounts,
      distribution: relay.distribution,
      toggleLabel: selected && selected.disabled ? '启用该号' : '禁用该号',
    }
  }

  ctx.dshGo.panel('relaypool', {
    view: (scope, caps) => {
      const zh = !String(caps?.locale || '').startsWith('en')
      const children = [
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
          ],
        },
        {
          type: 'options',
          id: 'provider',
          options: PROVIDERS.map((p) => ({ label: p.name, description: `${p.org} · 浏览器登录`, value: p.id })),
          selected: { $: 'data.provider' },
        },
        { type: 'text', text: zh ? '账号池' : 'Account pool', tone: 'muted' },
        {
          type: 'actions',
          items: [
            { label: zh ? '添加账号' : 'Add account', action: 'login', style: 'primary', icon: 'add' },
          ],
        },
        { type: 'list', items: { $: 'data.accounts' } },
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
      return { type: 'stack', title: { $: 'data.providerTitle' }, children }
    },
    data: (scope, emit) => {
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
      login: async (scope, event) => {
        const zh = !String(event?.locale || '').startsWith('en')
        try {
          const url = await relays[selectedProvider].loginStart()
          return { link: url, toast: zh ? '已打开登录链接' : 'Sign-in link opened', refresh: true }
        } catch (error) {
          return { toast: (zh ? '登录发起失败：' : 'Sign-in failed: ') + String(error?.message || error).slice(0, 80) }
        }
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
    },
  })
}
