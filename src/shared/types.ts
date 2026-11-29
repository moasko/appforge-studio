// Types partagés entre le process principal (Node/Electron) et l'interface (React).

/* ----------------------------- Fournisseurs IA ----------------------------- */

export type ProviderKind =
  | 'anthropic' // Claude (SDK officiel)
  | 'anthropic-compatible' // Passerelle compatible API Anthropic (Kimi, GLM…)
  | 'openai' // OpenAI (ChatGPT API)
  | 'openai-compatible' // OpenRouter, Groq, DeepSeek, Mistral, Gemini, Together...
  | 'lmstudio' // LM Studio local (API compatible OpenAI)
  | 'ollama' // Ollama local (API compatible OpenAI sur /v1)
  | 'local' // Autre serveur local compatible OpenAI (llama.cpp, vLLM...) 

/** native = function calling du fournisseur ; prompt = protocole XML pour modèles sans tools */
export type ToolMode = 'native' | 'prompt'

export interface ProviderConfig {
  id: string
  kind: ProviderKind
  name: string
  baseUrl?: string
  /** Jamais renvoyée à l'UI en clair : l'UI ne voit que hasApiKey */
  apiKey?: string
  hasApiKey?: boolean
  model: string
  toolMode: ToolMode
  maxTokens: number
  /** Claude : niveau d'effort (low | medium | high | xhigh | max) */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  temperature?: number
}

export const PROVIDER_PRESETS: Record<ProviderKind, Omit<ProviderConfig, 'id' | 'name'>> = {
  anthropic: { kind: 'anthropic', model: 'claude-opus-5-5', toolMode: 'native', maxTokens: 64000, effort: 'high' },
  'anthropic-compatible': { kind: 'anthropic-compatible', baseUrl: '', model: '', toolMode: 'native', maxTokens: 32000 },
  openai: { kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', toolMode: 'native', maxTokens: 32000 },
  'openai-compatible': {
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-sonnet-5.5',
    toolMode: 'native',
    maxTokens: 32000
  },
  lmstudio: { kind: 'lmstudio', baseUrl: 'http://localhost:1234/v1', model: '', toolMode: 'native', maxTokens: 16000 },
  ollama: { kind: 'ollama', baseUrl: 'http://localhost:11434/v1', model: '', toolMode: 'native', maxTokens: 16000 },
  local: { kind: 'local', baseUrl: 'http://localhost:8080/v1', model: '', toolMode: 'native', maxTokens: 16000 }
}

/** Catalogue proposé dans les réglages : un point d'entrée par fournisseur. */
export interface ProviderCatalogEntry {
  id: string
  label: string
  group: string
  name: string
  kind: ProviderKind
  baseUrl?: string
  model: string
  toolMode: ToolMode
  maxTokens: number
  effort?: ProviderConfig['effort']
  /**
   * Ordre de préférence (expressions régulières, insensibles à la casse) pour choisir le modèle
   * dans la liste réelle du fournisseur : le catalogue reste juste même quand les noms changent.
   */
  prefer?: string[]
  /** Précision affichée dans le formulaire */
  note?: string
}

/** Meilleurs modèles ouverts pour le code et l'appel d'outils (novembre 2026), par ordre de préférence */
const OPEN_CODING = ['kimi-k3\\.1-pro(?!-highspeed)', 'glm-5\\.3(?!-flash)', 'deepseek-v4-pro', 'qwen4-max|qwen3\\.8-max', 'kimi-k3', 'minimax-m3', 'gpt-oss-?120b', 'qwen3', 'glm-5', 'deepseek-v4']

const compat = (
  id: string,
  label: string,
  name: string,
  baseUrl: string,
  model: string,
  prefer: string[],
  extra: Partial<ProviderCatalogEntry> = {}
): ProviderCatalogEntry => ({
  id,
  label,
  group: 'OpenAI et compatibles',
  name,
  kind: 'openai-compatible',
  baseUrl,
  model,
  toolMode: 'native',
  maxTokens: 32000,
  prefer,
  ...extra
})

const claudeGateway = (id: string, label: string, name: string, baseUrl: string, model: string, prefer: string[]): ProviderCatalogEntry => ({
  id,
  label,
  group: 'Claude et compatibles',
  name,
  kind: 'anthropic-compatible',
  baseUrl,
  model,
  toolMode: 'native',
  maxTokens: 32000,
  prefer,
  note: 'Passerelle au format de l’API Claude : même qualité d’appel d’outils que le fournisseur d’origine.'
})

export const PROVIDER_CATALOG: ProviderCatalogEntry[] = [
  // Claude et passerelles au format Claude
  {
    id: 'anthropic',
    label: 'Claude (Anthropic)',
    group: 'Claude et compatibles',
    name: 'Claude',
    ...PROVIDER_PRESETS.anthropic,
    prefer: ['^claude-opus-5-5$', '^claude-sonnet-5-5$', '^claude-opus-5', '^claude-sonnet-5', '^claude-']
  },
  claudeGateway('kimi-anthropic', 'Kimi (Moonshot) au format Claude', 'Kimi', 'https://api.moonshot.ai/anthropic', 'kimi-k3', ['kimi-k3\\.1-pro', 'kimi-k3']),
  claudeGateway('glm-anthropic', 'GLM (Z.ai) au format Claude', 'GLM', 'https://api.z.ai/api/anthropic', 'glm-5.3', ['glm-5\\.3(?!-flash)', 'glm-5']),
  claudeGateway('minimax-anthropic', 'MiniMax au format Claude', 'MiniMax', 'https://api.minimax.io/anthropic', 'MiniMax-M3', ['minimax-m3(?!\\.1-flash)', 'minimax-m3']),
  claudeGateway('deepseek-anthropic', 'DeepSeek au format Claude', 'DeepSeek', 'https://api.deepseek.com/anthropic', 'deepseek-v4-pro', ['deepseek-v4-pro', 'deepseek-v4', 'deepseek-flash']),
  {
    id: 'anthropic-compatible',
    label: 'Autre passerelle au format Claude',
    group: 'Claude et compatibles',
    name: 'Claude compatible',
    ...PROVIDER_PRESETS['anthropic-compatible']
  },

  // OpenAI et API compatibles
  {
    id: 'openai',
    label: 'OpenAI (ChatGPT)',
    group: 'OpenAI et compatibles',
    name: 'OpenAI',
    ...PROVIDER_PRESETS.openai,
    prefer: ['^gpt-6\\.2-sol$', '^gpt-6\\.2-astra$', '^gpt-6\\.\\d-(sol|astra)$', '^gpt-6', '^gpt-5']
  },
  compat('openrouter', 'OpenRouter (tous les modèles, une seule clé)', 'OpenRouter', 'https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-5.5', [
    '^anthropic/claude-sonnet-5\\.5$',
    '^anthropic/claude-opus-5\\.5$',
    '^anthropic/claude-sonnet',
    '^openai/gpt-6'
  ]),
  compat('gemini', 'Google Gemini', 'Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai/', 'gemini-4-neon', [
    '(^|/)gemini-4-neon$',
    '(^|/)gemini-4-(carbon|argon|hydrogen)$',
    '(^|/)gemini-4',
    '(^|/)gemini-3\\.\\d-pro',
    '(^|/)gemini-.*-flash'
  ]),
  compat('mistral', 'Mistral AI', 'Mistral', 'https://api.mistral.ai/v1', 'mistral-medium-latest', ['^mistral-medium-latest$', '^mistral-large-4', '^mistral-medium', '^mistral-large']),
  compat('deepseek', 'DeepSeek', 'DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-v4-pro', ['deepseek-v4-pro', 'deepseek-v4', 'deepseek-flash']),
  compat('xai', 'xAI (Grok)', 'xAI', 'https://api.x.ai/v1', 'grok-4.7', ['^grok-4\\.7', '^grok-4\\.\\d', '^grok-']),
  compat('moonshot', 'Moonshot (Kimi)', 'Moonshot', 'https://api.moonshot.ai/v1', 'kimi-k3', ['kimi-k3\\.1-pro', 'kimi-k3']),
  compat('zai', 'Z.ai (GLM)', 'GLM', 'https://api.z.ai/api/paas/v4', 'glm-5.3', ['^glm-5\\.3$', '^glm-5']),
  compat('qwen', 'Alibaba Qwen (DashScope)', 'Qwen', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'qwen-max', ['^qwen4-max', '^qwen-max$', '^qwen3\\.\\d-max', 'qwen3-coder-plus']),
  compat('minimax', 'MiniMax', 'MiniMax', 'https://api.minimax.io/v1', 'MiniMax-M3', ['minimax-m3(?!\\.1-flash)', 'minimax-m3']),
  compat('groq', 'Groq (très rapide)', 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', ['gpt-oss-120b', 'kimi-k', 'qwen3', 'llama-4']),
  compat('cerebras', 'Cerebras (très rapide)', 'Cerebras', 'https://api.cerebras.ai/v1', 'gpt-oss-120b', ['gpt-oss-120b', 'glm', 'qwen-3', 'llama']),
  compat('together', 'Together AI', 'Together', 'https://api.together.xyz/v1', '', OPEN_CODING),
  compat('fireworks', 'Fireworks AI', 'Fireworks', 'https://api.fireworks.ai/inference/v1', '', OPEN_CODING),
  compat('huggingface', 'Hugging Face (Inference Providers)', 'Hugging Face', 'https://router.huggingface.co/v1', 'moonshotai/Kimi-K3.1-Pro', OPEN_CODING),
  compat('nvidia', 'NVIDIA NIM', 'NVIDIA', 'https://integrate.api.nvidia.com/v1', 'moonshotai/kimi-k3.1-pro', ['kimi-k3\\.1-pro', 'glm-5\\.3', 'minimax-m3', 'nemotron-3\\.5-super']),
  compat('deepinfra', 'DeepInfra', 'DeepInfra', 'https://api.deepinfra.com/v1/openai', '', ['anthropic/claude-(opus|sonnet)', ...OPEN_CODING]),
  compat('sambanova', 'SambaNova', 'SambaNova', 'https://api.sambanova.ai/v1', 'GLM-5.3', ['glm-5\\.3', 'minimax-m3', 'gpt-oss-120b']),
  compat('novita', 'Novita AI', 'Novita', 'https://api.novita.ai/v3/openai', 'moonshotai/kimi-k3.1-pro', OPEN_CODING),
  compat('nebius', 'Nebius AI Studio', 'Nebius', 'https://api.studio.nebius.com/v1', '', OPEN_CODING),
  compat('ollama-cloud', 'Ollama Cloud', 'Ollama Cloud', 'https://ollama.com/v1', 'kimi-k3.1-pro', ['kimi-k3\\.1-pro', 'glm-5\\.3$', 'deepseek-v4-pro', 'gpt-oss:120b', 'minimax-m3'], {
    note: 'Clé : ollama.com → Settings → Keys. Les modèles tournent sur les serveurs d’Ollama, pas sur ce PC.'
  }),
  compat('cohere', 'Cohere', 'Cohere', 'https://api.cohere.ai/compatibility/v1', 'command-a-plus', ['command-a-plus', 'command-a'], { maxTokens: 16000 }),
  compat('perplexity', 'Perplexity (recherche, sans outils natifs)', 'Perplexity', 'https://api.perplexity.ai', 'sonar-pro', ['sonar-pro', 'sonar'], {
    toolMode: 'prompt',
    maxTokens: 16000,
    note: 'Perplexity ne propose pas de liste de modèles ni d’appel d’outils natif : mode « par prompt ».'
  }),
  compat('openai-custom', 'API personnalisée compatible OpenAI', 'Personnalisé', '', '', OPEN_CODING),

  // Local
  { id: 'ollama', label: 'Ollama (local)', group: 'Local', name: 'Ollama', ...PROVIDER_PRESETS.ollama },
  { id: 'lmstudio', label: 'LM Studio (local)', group: 'Local', name: 'LM Studio', ...PROVIDER_PRESETS.lmstudio },
  { id: 'jan', label: 'Jan (local)', group: 'Local', name: 'Jan', ...PROVIDER_PRESETS.local, baseUrl: 'http://localhost:1337/v1' },
  { id: 'vllm', label: 'vLLM (local ou serveur)', group: 'Local', name: 'vLLM', ...PROVIDER_PRESETS.local, baseUrl: 'http://localhost:8000/v1' },
  { id: 'local', label: 'llama.cpp, LocalAI ou autre serveur local', group: 'Local', name: 'Serveur local', ...PROVIDER_PRESETS.local }
]

const normUrl = (u?: string): string => (u ?? '').trim().replace(/\/+$/, '').toLowerCase()

/** Entrée du catalogue d'un fournisseur configuré (retrouvée par son URL, ou par son type pour Claude). */
export function catalogFor(p: Pick<ProviderConfig, 'kind' | 'baseUrl'>): ProviderCatalogEntry | undefined {
  if (p.kind === 'anthropic') return PROVIDER_CATALOG.find((c) => c.id === 'anthropic')
  const url = normUrl(p.baseUrl)
  return url ? PROVIDER_CATALOG.find((c) => c.kind === p.kind && normUrl(c.baseUrl) === url && !!c.prefer) : undefined
}

/** Modèles qui ne servent pas à un agent de code (images, audio, embeddings, lots…) */
const NOT_CHAT = /embed|tts|whisper|transcri|audio|speech|image|dall-e|moderation|rerank|:batch|realtime|guard|safety|ocr/i

/** Modèle conseillé parmi ceux réellement proposés par le fournisseur, ou null. */
export function recommendModel(p: Pick<ProviderConfig, 'kind' | 'baseUrl'>, ids: string[]): string | null {
  const prefer = catalogFor(p)?.prefer
  const usable = ids.filter((id) => !NOT_CHAT.test(id))
  if (!prefer) return null
  for (const src of prefer) {
    const re = new RegExp(src, 'i')
    const hit = usable.filter((id) => re.test(id)).sort((a, b) => a.length - b.length)[0]
    if (hit) return hit
  }
  return null
}

/* --------------------------------- Agent ---------------------------------- */

export type ApprovalMode =
  | 'autopilot' // tout s'exécute sans interruption (garde-fous anti-destruction actifs)
  | 'ask-commands' // demande avant les commandes shell / déploiement
  | 'ask-all' // demande avant toute écriture

export interface AppSettings {
  providers: ProviderConfig[]
  activeProviderId: string | null
  approvalMode: ApprovalMode
  maxIterations: number
  workspaceDir: string
  theme: 'dark' | 'light'
  /** Variables d'env injectées dans les commandes (EXPO_TOKEN, FLY_API_TOKEN...). Chiffrées sur disque. */
  secrets: Record<string, string>
  /** Remplacer automatiquement un modèle retiré par le fournisseur (défaut : oui) */
  autoUpdateModels?: boolean
}

export interface Project {
  id: string
  name: string
  path: string
  createdAt: number
  stack?: ProjectStack
}

export interface ProjectStack {
  mobile: boolean
  /** Architecture imposée à la création ; 'auto' = choisie par l'agent selon la demande */
  architecture?: 'auto' | 'static' | 'local' | 'api' | 'api-admin'
  backend: 'none' | 'hono-prisma'
  database: 'none' | 'postgres' | 'sqlite'
  auth: boolean
}

export interface ToolCallView {
  id: string
  name: string
  input: Record<string, unknown>
  status: 'pending' | 'awaiting-approval' | 'running' | 'done' | 'error' | 'denied'
  output?: string
}

/** Image jointe à un message (capture, maquette) : base64 sans préfixe data: */
export interface ImageAttachment {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  data: string
}

/** build : l'agent agit ; plan : lecture seule, il propose un plan à valider ; ask : lecture seule, il répond */
export type AgentMode = 'build' | 'plan' | 'ask'

export interface SendOptions {
  mode?: AgentMode
  images?: ImageAttachment[]
}

/** Consommation cumulée d'une conversation. cost = null si le tarif du modèle est inconnu. */
export interface UsageTotals {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number | null
}

export const EMPTY_USAGE: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }

export interface ConversationMeta {
  id: string
  projectId: string
  title: string
  createdAt: number
  updatedAt: number
  /** Une exécution était en cours à la dernière sauvegarde (reprise après crash) */
  running: boolean
  usage: UsageTotals
}

export interface ChatItem {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  /** Message utilisateur : images jointes */
  images?: ImageAttachment[]
  /** Message utilisateur : mode d'exécution demandé */
  mode?: AgentMode
  /** Message utilisateur : point de restauration pris juste avant le tour */
  checkpoint?: string
  /** Message utilisateur envoyé pendant qu'une mission tournait (pris en compte au tour suivant) */
  steer?: boolean
  /** Message utilisateur : fichiers modifiés pendant le tour (relatifs, '/') */
  changedFiles?: string[]
  /** Raisonnement du modèle (thinking Claude, reasoning_content) : affiché, jamais renvoyé au fournisseur */
  reasoning?: string
  toolCalls?: ToolCallView[]
  createdAt: number
}

/** Événements poussés du moteur agent vers l'UI (projectId ajouté par le gestionnaire) */
export type AgentEvent = { projectId?: string; conversationId?: string } & AgentEventBody
type AgentEventBody =
  | { type: 'start'; runId: string; startedAt: number }
  | { type: 'text-delta'; runId: string; itemId: string; delta: string }
  | { type: 'reasoning-delta'; runId: string; itemId: string; delta: string }
  | { type: 'assistant-item'; runId: string; item: ChatItem }
  | { type: 'tool-update'; runId: string; itemId: string; call: ToolCallView }
  | { type: 'approval-request'; runId: string; callId: string; name: string; input: Record<string, unknown> }
  | { type: 'status'; runId: string; message: string }
  | { type: 'usage'; runId: string; usage: UsageTotals }
  | { type: 'error'; runId: string; message: string }
  | { type: 'done'; runId: string; reason: string }
  | { type: 'files-changed'; projectId: string }
  | { type: 'model-updated'; runId: string; change: { provider: string; from: string; to: string } }

/* ------------------------------ Mémoire projet ----------------------------- */

export type MemoryCategory = 'architecture' | 'design' | 'decision' | 'convention' | 'command' | 'deployment' | 'gotcha' | 'todo' | 'note'

export interface MemoryEntry {
  id: string
  category: MemoryCategory
  text: string
  createdAt: number
  updatedAt: number
}

export const MEMORY_CATEGORIES: MemoryCategory[] = [
  'architecture',
  'design',
  'decision',
  'convention',
  'command',
  'deployment',
  'gotcha',
  'todo',
  'note'
]

export const MEMORY_LABELS: Record<MemoryCategory, string> = {
  architecture: 'Architecture',
  design: 'Plan de conception',
  decision: 'Décisions',
  convention: 'Conventions',
  command: 'Commandes vérifiées',
  deployment: 'Déploiements',
  gotcha: 'Pièges connus',
  todo: 'À faire',
  note: 'Notes'
}

/* ------------------------------- Processus -------------------------------- */

export interface ProcessInfo {
  id: string
  projectId: string
  label: string
  command: string
  cwd: string
  status: 'running' | 'exited' | 'error'
  exitCode?: number | null
  startedAt: number
  /** URL détectée dans la sortie (ex: exp://..., http://localhost:3000) */
  urls: string[]
}

export type ProcessEvent =
  | { type: 'output'; id: string; chunk: string }
  | { type: 'status'; info: ProcessInfo }

/* ----------------------------- Fichiers / IPC ------------------------------ */

export interface FileNode {
  name: string
  path: string // relatif à la racine du projet, séparateur '/'
  type: 'file' | 'dir'
  children?: FileNode[]
}

export interface SearchHit {
  path: string
  line: number
  text: string
}

export interface ProjectSymbol {
  name: string
  kind: 'function' | 'class' | 'variable' | 'type' | 'enum' | 'default'
  /** Fichier qui exporte le symbole (relatif à la racine, séparateur '/'). */
  path: string
  line: number
}

export interface GitChange {
  path: string
  /** Code porcelain : M, A, D, R, ?? ... */
  status: string
  tracked: boolean
}

export interface GitStatus {
  repo: boolean
  branch: string | null
  changes: GitChange[]
}

export interface DeployTarget {
  id: string
  label: string
  description: string
  category: 'mobile' | 'backend' | 'database' | 'web'
  /** Prompt envoyé à l'agent pour qu'il réalise le déploiement de bout en bout */
  prompt: string
  requiredSecrets: string[]
}

export interface ModelInfo {
  id: string
  label?: string
}
