import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { readFileSync, writeFileSync, chmodSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { resolveWipKey } from './lib/wip-key.js'
import { backoffMs, errorStatus, retryDecision } from './lib/agent-retry.js'
import { runAgentLoop } from './lib/agent-loop.js'
import { modelIdentityLine } from './lib/model-identity.js'
import {
  anthropicProvider, openAICompatibleProvider, probeProvider, PROVIDERS,
  type Message, type Provider, type ProviderName, type ToolSpec,
} from './lib/llm.js'
import {
  candidateSettings, keyFileVar, resolveLlm, settingsProblem, type LlmSettings,
} from './lib/llm-config.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ---------- Configuration ----------

// The connected MCP client, set only once connect + listTools have succeeded, so
// "non-null" means "usable". agentState says why it is null otherwise.
let mcpClient: Client | null = null
let agentState: 'not-configured' | 'connecting' | 'ready' | 'failed' = 'not-configured'
let agentError = ''
let mcpTools: ToolSpec[] = []
let systemPrompt = ''

// Read env vars lazily — module-level reads race with dotenv in ESM
const env = () => ({
  MCP_URL: process.env.MCP_URL || '',
  MCP_TRANSPORT: process.env.MCP_TRANSPORT || '',
  MCP_PYTHON: process.env.MCP_PYTHON || '',
  MCP_CWD: process.env.MCP_CWD || '',
  MCP_MODULE: process.env.MCP_MODULE || 'wip_mcp',
  // Corpus default 'kb' matches the gateway (kb-gateway.routes.ts NS_DEFAULT) and
  // the client (CORPUS_NS), so all corpus-namespace sources agree when unset
  // (CASE-551). Previously '' — which left the askBar prompt interpolating an
  // empty namespace and the tool-call clamp (below) disabled whenever
  // WIP_NAMESPACE was unset (as on kb.internal). 'kb' fixes both and keeps the
  // clamp scoping tool calls to corpus+library.
  WIP_NAMESPACE: process.env.WIP_NAMESPACE || 'kb',
  KB_LIBRARY_NAMESPACE: process.env.KB_LIBRARY_NAMESPACE || 'library',
  WIP_API_KEY: resolveWipKey(),
  MAX_TURNS: parseInt(process.env.MAX_TURNS || '15'),
  SESSION_TTL_MS: parseInt(process.env.SESSION_TTL_MINUTES || '30') * 60_000,
})

// ---------- Model configuration ----------
// Which model answers the askBar: provider, endpoint, model and key, resolved
// by lib/llm-config.ts (runtime setting → LLM_SETTINGS_FILE → environment →
// default). process.env is frozen at process start, so the runtime setting is
// what lets an admin change the model in a running app (/settings).
//
// The key is a secret: it is never written to a WIP document or to the
// settings file, and never returned to a caller (only configured/source/
// last-4). With a key file on a SHARED persistent volume, other replicas pick
// up a rotated key on their next resolve (the file is read fresh each call);
// runtime settings are per-process, so declare LLM_SETTINGS_FILE (and the key
// file) on a persistent mount for them to survive a restart.
let runtimeLlm: Partial<LlmSettings> | null = null
const runtimeKeys: Partial<Record<ProviderName, string>> = {}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return null
  }
}

function resolveNow() {
  return resolveLlm(runtimeLlm, runtimeKeys, process.env, readText)
}

// The SDK clients are built here and only here; the loop and the adapters
// (lib/llm.ts) never import them.
function buildProvider(settings: LlmSettings, key: string): Provider {
  if (settings.provider === 'anthropic') {
    return anthropicProvider(
      new Anthropic({ apiKey: key, ...(settings.baseUrl ? { baseURL: settings.baseUrl } : {}) }),
      settings.model,
    )
  }
  // A local endpoint usually takes no key, but the SDK requires one.
  return openAICompatibleProvider(
    new OpenAI({ baseURL: settings.baseUrl, apiKey: key || 'not-needed' }),
    settings.model,
  )
}

// Status for /settings. The key is masked: configured, source, last 4.
export function getLlmStatus() {
  const r = resolveNow()
  return {
    provider: r.settings.provider,
    baseUrl: r.settings.baseUrl || null,
    model: r.settings.model || null,
    sources: r.sources,
    key: { configured: !!r.key, last4: r.key ? r.key.slice(-4) : null },
    problem: r.problem,
    agentReady: mcpClient !== null && !r.problem,
    agentState,
    agentError: agentError || null,
  }
}

export interface LlmChange {
  provider?: string
  baseUrl?: string
  model?: string
  key?: string
  persist?: boolean
}

// Apply a change from /settings: build the candidate from the current
// settings and the change, probe it (one completion with one tool), and only
// then apply it. With persist, the endpoint and model go to LLM_SETTINGS_FILE
// and a new key to the provider's key file (0600), when those are configured.
export async function applyLlmChange(
  change: LlmChange,
): Promise<{ ok: true; status: ReturnType<typeof getLlmStatus>; persisted: string[] } | { ok: false; error: string }> {
  const candidate = candidateSettings(resolveNow().settings, change, process.env)
  const provider = candidate.provider
  if (!PROVIDERS.includes(provider)) {
    return { ok: false, error: `unknown provider '${provider}' — use ${PROVIDERS.join(' or ')}` }
  }
  const key = change.key || resolveLlm({ provider }, runtimeKeys, process.env, readText).key
  const problem = settingsProblem(candidate, key)
  if (problem) return { ok: false, error: problem }

  const probe = await probeProvider(buildProvider(candidate, key))
  if (!probe.ok) return { ok: false, error: `The model did not answer: ${probe.error}` }

  runtimeLlm = candidate
  if (change.key) runtimeKeys[provider] = change.key
  const persisted: string[] = []
  if (change.persist !== false) {
    const settingsFile = process.env.LLM_SETTINGS_FILE
    if (settingsFile) {
      writeFileSync(settingsFile, JSON.stringify(candidate, null, 2) + '\n')
      persisted.push('settings')
    }
    const keyFile = process.env[keyFileVar(provider)]
    if (change.key && keyFile) {
      writeFileSync(keyFile, change.key, { mode: 0o600 })
      // writeFileSync's mode only applies when CREATING the file; chmod so a
      // rotation always lands at 0600 however the file got there.
      chmodSync(keyFile, 0o600)
      persisted.push('key')
    }
  }
  if (!mcpClient) startAgent()
  return { ok: true, status: getLlmStatus(), persisted }
}

// ---------- Tool-result sizing & steering (prompt-too-long defence) ----------
// The askBar's document tools (query_by_template/list_documents/query_documents/
// get_document) return full data.body fields; for a "find all cases about X"
// intent the model can dump dozens of full docs into the context and blow the
// context window. Three defences: (A) a standing system-prompt policy, (B) a
// per-turn recency nudge on the first (decisive) tool choice, and a hard
// per-result cap as the guaranteed backstop since A/B are only steering.

const QUERY_TOOL_POLICY = `TOOL-USE POLICY — keep results small (the context window is limited):
- To find / list / count / filter documents (e.g. "all cases about X"), use run_report_query
  with an EXPLICIT, NARROW column list, e.g.:
    SELECT case_number, title, data_status, component FROM doc_case_record
    WHERE body ILIKE '%synonym%' ORDER BY case_number LIMIT 100
  NEVER "SELECT *", and NEVER select large free-text columns (body, content, snippet).
  Reporting tables live in one PostgreSQL schema PER NAMESPACE (CASE-628): pass
  \`namespace\` on the run_report_query call and unqualified doc_* names resolve inside
  that namespace. Only a cross-namespace JOIN needs schema-qualified tables instead
  (e.g. "kb".doc_case_record JOIN "library".doc_library_doc — qualified names work
  regardless of the call's namespace scope).
  Call list_report_tables first if you need the column names (it reports each table's namespace).
- To find passages or rank by relevance, use search (FTS) — it returns short ranked
  snippets, not whole documents.
- Use get_document / query_by_template / list_documents ONLY to fetch ONE specific
  document the user named — never to enumerate many; those return full bodies.
- When the user asks "how many" / "which", prefer COUNT / GROUP BY over row dumps,
  and always add LIMIT.`

const QUERY_TOOL_HINT = `[Answer using run_report_query with an explicit small column list `
  + `(never SELECT *, never body) for find/list/count, or search() for snippets; do not `
  + `enumerate many documents with query_by_template/list_documents. Add LIMIT.]`

// Hard cap on any single tool result (~6k tokens). Bounds whatever tool the model
// picks, regardless of the steering above.
const MAX_TOOL_RESULT_CHARS = 24_000

function capToolResult(s: string): string {
  if (s.length <= MAX_TOOL_RESULT_CHARS) return s
  const dropped = s.length - MAX_TOOL_RESULT_CHARS
  return `${s.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[truncated ${dropped} chars — result too large. `
    + `Narrow it: select fewer columns, add WHERE/LIMIT, or use search() for snippets.]`
}

// Only expose read/query tools — no create, delete, or admin tools
const ALLOWED_TOOLS = new Set([
  'get_wip_status',
  'describe_data_model',
  'search',
  'search_registry',
  'list_namespaces',
  'get_namespace_stats',
  'list_terminologies',
  'get_terminology',
  'get_terminology_by_value',
  'list_terms',
  'get_term',
  'validate_term_value',
  'get_term_hierarchy',
  'list_templates',
  'get_template',
  'get_template_by_value',
  'get_template_fields',
  'list_documents',
  'get_document',
  'query_documents',
  'query_by_template',
  'get_document_versions',
  'get_file_metadata',
  'list_report_tables',
  'run_report_query',
])

// ---------- Session management ----------

interface Session {
  // Neutral messages, so a session survives a change of provider.
  messages: Message[]
  lastAccess: number
}

const sessions = new Map<string, Session>()

setInterval(() => {
  const now = Date.now()
  for (const [id, session] of sessions) {
    if (now - session.lastAccess > env().SESSION_TTL_MS) {
      sessions.delete(id)
    }
  }
}, 60_000)

// ---------- MCP connection ----------

function createTransport() {
  const e = env()
  if (e.MCP_URL) {
    const url = new URL(e.MCP_URL)
    // Inject WIP_API_KEY on every request so the MCP server's auth check passes.
    // The MCP SDK's transports don't carry any auth on their own — caller responsibility.
    const headers: Record<string, string> = {}
    if (e.WIP_API_KEY) headers['X-API-Key'] = e.WIP_API_KEY
    if (e.MCP_TRANSPORT === 'sse' || e.MCP_URL.endsWith('/sse')) {
      return new SSEClientTransport(url, {
        requestInit: { headers },
        eventSourceInit: { fetch: (u, init) => fetch(u, { ...init, headers: { ...init?.headers, ...headers } }) },
      })
    }
    // Default to Streamable HTTP for remote URLs
    return new StreamableHTTPClientTransport(url, { requestInit: { headers } })
  }

  // Stdio: spawn local MCP server process
  const pythonPath = e.MCP_PYTHON || 'python'
  const cwd = e.MCP_CWD || process.cwd()
  return new StdioClientTransport({
    command: pythonPath,
    args: ['-m', e.MCP_MODULE],
    cwd,
    env: {
      ...process.env as Record<string, string>,
      WIP_API_KEY: e.WIP_API_KEY,
      WIP_MCP_MODE: 'readonly',
      PYTHONPATH: join(cwd, 'components/mcp-server/src'),
    },
  })
}

// Connect the askBar agent in the background and keep trying until it works.
// The HTTP server does not wait for this: MCP serves only the askBar, and a
// platform that is still starting (e.g. the MCP server answering 503 while the
// Registry is down during a redeploy) must not stop the KB's UI and gateway from
// coming up. Transient failures retry with growing delays, indefinitely; a
// rejected key (401/403) stops and is reported. Safe to call more than once.
let agentLoop: Promise<void> | null = null
export function startAgent(): void {
  const problem = resolveNow().problem
  if (problem) {
    agentState = 'not-configured'
    console.warn(`⚠ No model configured (${problem}) — /api/ask unavailable until one is set via /settings`)
    return
  }
  if (agentLoop || mcpClient) return
  agentState = 'connecting'
  agentLoop = (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await connectAgent()
        agentState = 'ready'
        agentError = ''
        return
      } catch (err) {
        agentError = (err as Error)?.message || String(err)
        if (retryDecision(err) === 'stop') {
          agentState = 'failed'
          console.error(`✗ MCP connect refused (HTTP ${errorStatus(err)}): ${agentError} — `
            + 'check the WIP API key; the askBar stays unavailable')
          return
        }
        const delay = backoffMs(attempt)
        console.warn(`⚠ MCP connect attempt ${attempt + 1} failed: ${agentError} — retrying in ${delay / 1000}s`)
        await new Promise((r) => setTimeout(r, delay))
      }
    }
  })().finally(() => { agentLoop = null })
}

// One connection attempt. Builds a fresh transport and client, and publishes
// them (mcpClient, tools, prompt) only after connect and listTools succeed; a
// failed attempt closes its client and throws.
async function connectAgent() {
  const transport = createTransport()
  const client = new Client({ name: 'wip-query-agent', version: '0.1.0' })
  let toolsResult: Awaited<ReturnType<Client['listTools']>>
  try {
    await client.connect(transport)
    toolsResult = await client.listTools()
  } catch (err) {
    await client.close().catch(() => {})
    throw err
  }
  console.log('✓ MCP client connected')

  // Filter tools
  mcpTools = toolsResult.tools
    .filter(t => ALLOWED_TOOLS.has(t.name))
    .map(t => ({
      name: t.name,
      description: t.description || '',
      parameters: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
    }))
  console.log(`✓ ${mcpTools.length} tools available (filtered from ${toolsResult.tools.length})`)

  const realNames = new Set(toolsResult.tools.map(t => t.name))
  const stale = [...ALLOWED_TOOLS].filter(n => !realNames.has(n))
  if (stale.length > 0) {
    console.warn(`⚠ ${stale.length} whitelisted tool(s) not found on MCP surface (likely renamed upstream):`)
    for (const n of stale) console.warn(`    - ${n}`)
  }

  // Read the query assistant prompt resource for system prompt
  try {
    const resource = await client.readResource({ uri: 'wip://query-assistant-prompt' })
    systemPrompt = (resource.contents[0] as any)?.text || ''
    console.log(`✓ System prompt loaded from wip://query-assistant-prompt (${systemPrompt.length} chars)`)
  } catch {
    console.warn('⚠ Could not read wip://query-assistant-prompt — using fallback')
    systemPrompt = 'You are a helpful query assistant for a WIP data store. Use the available tools to answer questions about the data.'
  }

  // Append app-specific instructions if available
  try {
    const extra = readFileSync(join(__dirname, 'prompts', 'assistant.md'), 'utf-8')
    if (extra.trim()) {
      systemPrompt += '\n\n' + extra
    }
  } catch {
    // No app-specific prompt — that's fine
  }

  // (A) Standing tool-use policy — steer away from full-document dumps.
  systemPrompt += '\n\n' + QUERY_TOOL_POLICY

  // Two-namespace awareness (CASE-518): when a Library namespace is configured,
  // tell the model what each namespace holds and that it must pass `namespace`
  // to scope each tool call. Tool calls default to the corpus; a question about
  // the Technical Library (generated-from-code docs) needs namespace=<library>;
  // to cover both, query each. Namespace is clamped to these two server-side, so
  // the model can only reach the corpus and the Library.
  const e = env()
  if (e.KB_LIBRARY_NAMESPACE) {
    systemPrompt +=
      `\n\n## Namespaces\n` +
      `This KB spans two namespaces — pass \`namespace\` on every tool call to scope it:\n` +
      `- \`${e.WIP_NAMESPACE}\` (the **corpus**, default): cases, design decisions, lessons, ` +
      `firesides, journey entries, sessions, agent memory, git stats.\n` +
      `- \`${e.KB_LIBRARY_NAMESPACE}\` (the **Technical Library**): generated-from-code docs ` +
      `(template LIBRARY_DOC), organized by release line (e.g. wip-v1, wip-v2).\n` +
      `For a question about the Technical Library / generated API/CLI/lib/concept docs, pass ` +
      `namespace="${e.KB_LIBRARY_NAMESPACE}". For anything else, the corpus default applies. ` +
      `If a question could span both, run the query against each namespace and combine.`
  }

  // Published last: until here /api/ask still answers "connecting".
  mcpClient = client
}

// ---------- Ask ----------

export async function ask(
  question: string,
  sessionId?: string,
): Promise<{ answer: string; toolCalls: number; sessionId: string }> {
  const llm = resolveNow()
  if (!mcpClient || llm.problem) {
    const why =
      llm.problem ? `the assistant has no model to answer with: ${llm.problem} — set one in Settings`
      : agentState === 'connecting' ? 'the assistant is still connecting to WIP — try again shortly'
      : `the assistant could not connect to WIP: ${agentError}`
    throw Object.assign(new Error(why), { status: 503 })
  }

  const id = sessionId || crypto.randomUUID()
  let session = sessions.get(id)
  if (!session) {
    session = { messages: [], lastAccess: Date.now() }
    sessions.set(id, session)
  }
  session.lastAccess = Date.now()

  // Add user message. (B) Prepend the steering hint so it sits closest to the
  // model's decisive FIRST tool choice (search/SQL vs full-document dump).
  session.messages.push({ role: 'user', content: `${QUERY_TOOL_HINT}\n\n${question}` })

  const e = env()
  const client = mcpClient
  // Prompt caching (system prompt and tool definitions) is the Anthropic
  // adapter's own concern, in lib/llm.ts.
  try {
    const { answer, toolCalls } = await runAgentLoop({
      provider: buildProvider(llm.settings, llm.key),
      // Which model this is: the model cannot know, and the configuration does.
      system: `${systemPrompt}\n\n${modelIdentityLine(llm.settings)}`,
      tools: mcpTools,
      history: session.messages,
      maxTurns: e.MAX_TURNS,
      async callTool(name, args) {
        // Scope each tool call to a configured namespace (CASE-518). The model
        // may choose `namespace` per call (corpus vs Technical Library — see the
        // system prompt); a valid choice is kept, anything else falls back to the
        // corpus. The choice is CLAMPED to these two so the agent cannot reach
        // other namespaces on the instance.
        if (e.WIP_NAMESPACE) {
          const props = (mcpTools.find(t => t.name === name)?.parameters as any)?.properties || {}
          if ('namespace' in args || 'namespace' in props) {
            const allowed = [e.WIP_NAMESPACE, e.KB_LIBRARY_NAMESPACE].filter(Boolean)
            const chosen = args.namespace
            args.namespace =
              typeof chosen === 'string' && allowed.includes(chosen) ? chosen : e.WIP_NAMESPACE
          }
        }
        const result = await client.callTool({ name, arguments: args })
        const raw = typeof result.content === 'string' ? result.content : JSON.stringify(result.content)
        if (raw.length > MAX_TOOL_RESULT_CHARS) {
          console.warn(`[agent] tool ${name} → ${raw.length} chars (capped to ${MAX_TOOL_RESULT_CHARS})`)
        }
        return { content: capToolResult(raw), isError: result.isError === true }
      },
    })
    return { answer, toolCalls, sessionId: id }
  } catch (err: any) {
    if (/prompt is too long|too many tokens|context.*length|exceeds.*context/i.test(err?.message || '')) {
      // Context overflowed despite the per-result cap. Reset the session so the
      // next question starts clean, and return a clear, non-fatal message.
      sessions.delete(id)
      return {
        answer: 'That pulled back more data than fits in one context. Narrow it — ask for a count, '
          + 'filter by component/status, or search for a specific term — then try again.',
        toolCalls: 0,
        sessionId: id,
      }
    }
    throw err
  }
}
