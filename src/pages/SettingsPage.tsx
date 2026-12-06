import { useEffect, useState } from 'react'
import { VocabularySettings } from '../components/VocabularySettings'

// Admin-only runtime settings. The model control chooses which model answers the
// askBar — provider, endpoint, model, key — without a redeploy. Provider,
// endpoint and model are shown; the key is write-only here (the server never
// returns it, so only configured/source/last-4 are displayed). A change is
// probed by the server before it is applied.
const SERVER_API = `${import.meta.env.BASE_URL}server-api`

type Provider = 'anthropic' | 'openai-compatible'
type Source = 'override' | 'file' | 'env' | 'default' | 'none'

interface LlmStatus {
  provider: Provider
  baseUrl: string | null
  model: string | null
  sources: { provider: Source; baseUrl: Source; model: Source; key: Source }
  key: { configured: boolean; last4: string | null }
  problem: string | null
  agentReady: boolean
  agentState: 'not-configured' | 'connecting' | 'ready' | 'failed'
  agentError: string | null
  persisted?: string[]
}

// The agent connects to WIP in the background; say which phase it is in.
function agentText(s: LlmStatus): string {
  if (s.problem) return `not configured: ${s.problem}`
  switch (s.agentState) {
    case 'ready': return 'ready'
    case 'connecting': return s.agentError ? `connecting (last attempt: ${s.agentError})` : 'connecting'
    case 'failed': return `could not connect: ${s.agentError}`
    default: return 'not configured'
  }
}

/**
 * `/settings` route — admin-gated runtime configuration (the askBar's model, the
 * vocabularies) via `/server-api/config/*`. Non-admins see a gated message.
 */
export default function SettingsPage() {
  const [status, setStatus] = useState<LlmStatus | null>(null)
  const [forbidden, setForbidden] = useState(false)
  const [provider, setProvider] = useState<Provider>('anthropic')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [persist, setPersist] = useState(true)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  // Admin or not comes from /api/me, before any admin endpoint is called: a
  // non-admin's visit then sends nothing that answers 403 (which the browser
  // logs as a failed request). A server too old to report `admin` falls back to
  // the 403 check below.
  const [ready, setReady] = useState(false)

  function fill(s: LlmStatus) {
    setStatus(s)
    setProvider(s.provider)
    setBaseUrl(s.baseUrl ?? '')
    setModel(s.model ?? '')
  }

  // Another provider's endpoint and model mean nothing to this one: start
  // empty (the server then uses this provider's default where it has one).
  function chooseProvider(next: Provider) {
    setProvider(next)
    if (status && next === status.provider) {
      setBaseUrl(status.baseUrl ?? '')
      setModel(status.model ?? '')
    } else {
      setBaseUrl('')
      setModel('')
    }
  }

  async function loadStatus() {
    const res = await fetch(`${SERVER_API}/config/llm`)
    if (res.status === 403) { setForbidden(true); return }
    if (res.ok) fill(await res.json())
  }

  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const me = await (await fetch(`${import.meta.env.BASE_URL}api/me`)).json()
        if (!live) return
        if (me?.admin === false) { setForbidden(true); setReady(true); return }
      } catch { /* fall through to the 403 check */ }
      if (!live) return
      setReady(true)
      loadStatus()
    })()
    return () => { live = false }
  }, [])

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setMsg(null)
    try {
      const res = await fetch(`${SERVER_API}/config/llm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, baseUrl: baseUrl.trim(), model: model.trim(), key: key.trim(), persist }),
      })
      const body = await res.json()
      if (!res.ok) {
        setMsg({ kind: 'err', text: body.error || 'Request failed' })
        return
      }
      fill(body)
      setKey('')
      const saved = body.persisted?.length ? `saved: ${body.persisted.join(', ')}` : 'in memory only'
      setMsg({ kind: 'ok', text: `Applied (${saved}). Agent ${agentText(body)}.` })
    } catch (err: any) {
      setMsg({ kind: 'err', text: err?.message || 'Request failed' })
    } finally {
      setBusy(false)
    }
  }

  if (forbidden) {
    return (
      <div className="mx-auto max-w-2xl p-6">
        <h1 className="text-xl font-semibold">Settings</h1>
        <p className="mt-4 text-text/70">Administrator access required.</p>
      </div>
    )
  }

  if (!ready) {
    return (
      <div className="mx-auto max-w-4xl p-6">
        <h1 className="text-xl font-semibold">Settings</h1>
      </div>
    )
  }

  const input = 'mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40'

  return (
    <div className="mx-auto max-w-4xl p-6">
      <h1 className="text-xl font-semibold">Settings</h1>

      <section className="mt-6 rounded-lg border border-gray-200 bg-surface p-5">
        <h2 className="font-medium">Assistant model</h2>
        <p className="mt-1 text-sm text-text/70">
          The model that answers the askBar: Anthropic, or any OpenAI-compatible endpoint with
          tool calls (oMLX, Ollama, vLLM, LM Studio, a hosted service). Changes are tested
          before they are applied. The key is never displayed.
        </p>

        {status && (
          <dl className="mt-4 grid grid-cols-[8rem_1fr] gap-y-1 text-sm">
            <dt className="text-text/60">Provider</dt>
            <dd>{status.provider} <span className="text-text/60">({status.sources.provider})</span></dd>
            <dt className="text-text/60">Endpoint</dt>
            <dd className="break-all">{status.baseUrl ?? 'provider default'} <span className="text-text/60">({status.sources.baseUrl})</span></dd>
            <dt className="text-text/60">Model</dt>
            <dd>{status.model ?? '—'} <span className="text-text/60">({status.sources.model})</span></dd>
            <dt className="text-text/60">Key</dt>
            <dd>{status.key.configured ? `configured (…${status.key.last4}, ${status.sources.key})` : 'none'}</dd>
            <dt className="text-text/60">Agent</dt>
            <dd>{agentText(status)}</dd>
          </dl>
        )}

        <form onSubmit={submit} className="mt-5 space-y-3">
          <label className="block text-sm text-text/70">
            Provider
            <select value={provider} onChange={(e) => chooseProvider(e.target.value as Provider)} className={input}>
              <option value="anthropic">Anthropic</option>
              <option value="openai-compatible">OpenAI-compatible</option>
            </select>
          </label>
          <label className="block text-sm text-text/70">
            Endpoint (base URL){provider === 'anthropic' ? ' — optional' : ''}
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} className={input}
              placeholder={provider === 'anthropic' ? 'provider default' : 'http://host.containers.internal:8092/v1'} />
          </label>
          <label className="block text-sm text-text/70">
            Model
            <input value={model} onChange={(e) => setModel(e.target.value)} className={input}
              placeholder={provider === 'anthropic' ? 'claude-haiku-4-5' : 'the model name the endpoint serves'} />
          </label>
          <label className="block text-sm text-text/70">
            Key{provider === 'openai-compatible' ? ' — optional; leave empty to keep the current one' : ' — leave empty to keep the current one'}
            <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} className={input} />
          </label>
          <label className="flex items-center gap-2 text-sm text-text/70">
            <input type="checkbox" checked={persist} onChange={(e) => setPersist(e.target.checked)} />
            Persist (survives restart when LLM_SETTINGS_FILE and the key file are set)
          </label>
          <button
            type="submit"
            disabled={busy}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
          >
            {busy ? 'Testing…' : 'Test & apply'}
          </button>
        </form>

        {msg && (
          <p className={`mt-3 text-sm ${msg.kind === 'ok' ? 'text-green-700' : 'text-red-700'}`}>
            {msg.text}
          </p>
        )}
      </section>

      <VocabularySettings />
    </div>
  )
}
