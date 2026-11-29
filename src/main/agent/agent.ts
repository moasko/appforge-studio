import { app, powerSaveBlocker } from 'electron'
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { EMPTY_USAGE } from '@shared/types'
import type { AgentEvent, AgentMode, ChatItem, ConversationMeta, Project, SendOptions, ToolCallView, UsageTotals } from '@shared/types'
import { addUsage } from '@shared/pricing'
import { changedBetween, changedSince, createCheckpoint, restoreCheckpoint } from '../services/checkpoints'
import type { Message, ToolCall, ToolResult } from '../ai/types'
import { createClient, supportsVision } from '../ai/registry'
import { getActiveProvider, loadSettings } from '../services/settings'
import { fixMissingModel, isModelNotFound } from '../services/modelUpdate'
import { buildSystemPrompt } from './systemPrompt'
import { toolByName, toolSchemas } from './tools'
import { clip, riskOf, validateInput } from './tools/types'

type Emit = (e: AgentEvent) => void

interface PlanStep {
  text: string
  status: string
}

/** Ce qu'il faut savoir pour reprendre sans tout relire : enregistré à la fin de chaque mission. */
interface WorkState {
  endedAt: number
  reason: string
  /** Fichiers modifiés par l'agent pendant cette mission */
  touched: string[]
  /** Point de restauration pris à la fin : sert à repérer ce qui a changé ensuite, hors de l'agent */
  endCheckpoint?: string
  summary: string
}

interface Persisted {
  title?: string
  /** Dernier plan de tâches (update_plan), avec l'avancement */
  plan?: PlanStep[]
  work?: WorkState
  createdAt?: number
  usage?: UsageTotals
  history: Message[]
  items: ChatItem[]
  /** Marqueur d'exécution en cours : sert à reprendre après un crash ou une coupure. */
  run?: { startedAt: number } | null
}

/** En autopilote, la limite d'itérations est repoussée par segments (mission de nuit). */
const AUTOPILOT_MAX_SEGMENTS = 20
const AUTOPILOT_MAX_MS = 12 * 3600_000
/**
 * Taille d'historique (en caractères, ~4 par token) au-delà de laquelle les anciens résultats
 * d'outils sont raccourcis. Chaque tour renvoie tout l'historique : le garder sous ~60k tokens
 * limite le coût, et la compaction par paliers (jusqu'à 70 %) préserve le cache entre deux paliers.
 */
const COMPACT_BUDGET_CHARS = 240_000
/** Au-delà de cette ancienneté, une exécution interrompue n'est pas reprise automatiquement. */
export const RESUME_MAX_AGE_MS = 24 * 3600_000
/** Plafond du raisonnement conservé pour l'affichage (le natif complet reste dans l'historique fournisseur). */
const REASONING_UI_MAX = 50_000

const PLAN_PROMPT = `# MODE PLAN (lecture seule)
L'utilisateur veut d'abord valider un plan. Dans ce tour :
- Explore le projet uniquement avec les outils de lecture (aucune écriture, aucune commande).
- Puis réponds avec un plan précis et numéroté : objectif, fichiers à créer ou modifier (chemins exacts), étapes dans l'ordre, commandes de vérification, risques et questions ouvertes.
- Ne commence pas l'implémentation : l'utilisateur cliquera sur « Exécuter le plan ».`

const ASK_PROMPT = `# MODE QUESTION (lecture seule)
L'utilisateur pose une question ou veut une explication. Lis le code si nécessaire avec les outils de lecture, puis réponds clairement et précisément (fichiers et lignes à l'appui). Ne modifie rien et ne lance aucune commande.`

/**
 * Noms d'outils que les modèles (surtout locaux) inventent souvent : on les redirige
 * vers le bon outil au lieu de bloquer la mission sur « outil inconnu ».
 */
const TOOL_ALIASES: Record<string, string> = {
  bash: 'run_command', shell: 'run_command', terminal: 'run_command', exec: 'run_command', execute_command: 'run_command', run: 'run_command', cmd: 'run_command', powershell: 'run_command',
  ls: 'list_files', list_dir: 'list_files', list_directory: 'list_files', dir: 'list_files',
  cat: 'read_file', read: 'read_file', open_file: 'read_file', view_file: 'read_file',
  grep: 'search', search_files: 'search', find: 'search', ripgrep: 'search', search_code: 'search',
  create_file: 'write_file', write: 'write_file', save_file: 'write_file',
  str_replace: 'edit_file', replace_in_file: 'edit_file', modify_file: 'edit_file', update_file: 'edit_file',
  delete_file: 'delete_path', remove_file: 'delete_path', rm: 'delete_path',
  rename_file: 'move_path', move_file: 'move_path', mv: 'move_path',
  screenshot: 'preview_screenshot', capture: 'preview_screenshot',
  fetch: 'http_request', curl: 'http_request', http: 'http_request',
  git_status: 'git', git_diff: 'git', git_commit: 'git', git_log: 'git',
  run_tests: 'verify_project', typecheck: 'verify_project', lint: 'verify_project', build: 'verify_project'
}

export const sessionsDir = (projectId: string): string => path.join(app.getPath('userData'), 'sessions', projectId)

export const RESUME_PROMPT =
  'La session a été interrompue (crash, veille ou fermeture inattendue) pendant la tâche. Reprends exactement où tu en étais à partir du contexte de reprise : termine les étapes restantes, vérifie (verify_project, endpoints, captures) puis donne le résumé final.'

/**
 * Session d'agent liée à un projet.
 * Boucle : modèle → appels d'outils → résultats → modèle ... jusqu'à la fin de la tâche.
 * Conçue pour tourner sans interruption (autopilot) : reprise automatique après
 * troncature, retry sur erreurs réseau, compaction du contexte.
 */
export class AgentSession {
  private history: Message[] = []
  private items: ChatItem[] = []
  private title = 'Nouvelle conversation'
  private createdAt = Date.now()
  private updatedAt = Date.now()
  private usage: UsageTotals = { ...EMPTY_USAGE }
  private mode: AgentMode = 'build'
  private plan: PlanStep[] = []
  private work: WorkState | null = null
  /** Le modèle de la mission en cours lit-il les images ? */
  private vision = true
  /** Instructions envoyées pendant une mission, injectées au tour suivant */
  private pendingSteer: ChatItem[] = []
  /** Erreurs répétées d'un même appel d'outil (détection de boucle) */
  private failures = new Map<string, number>()
  private abort: AbortController | null = null
  private approvals = new Map<string, (ok: boolean) => void>()
  private activeRun: { startedAt: number } | null = null
  private interruptedAt: number | null = null
  running = false

  constructor(
    private project: Project,
    readonly id: string,
    private emit: Emit
  ) {
    this.load()
  }

  private get file(): string {
    return path.join(sessionsDir(this.project.id), `${this.id}.json`)
  }
  private load(): void {
    try {
      const p: Persisted = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const st = fs.statSync(this.file)
      this.history = p.history ?? []
      this.items = p.items ?? []
      this.title = p.title ?? this.title
      this.createdAt = p.createdAt ?? st.birthtimeMs
      this.updatedAt = st.mtimeMs
      this.usage = p.usage ?? { ...EMPTY_USAGE }
      this.plan = p.plan ?? []
      this.work = p.work ?? null
      if (p.run?.startedAt && Date.now() - p.run.startedAt < RESUME_MAX_AGE_MS) this.interruptedAt = p.run.startedAt
    } catch {
      /* nouvelle session */
    }
  }
  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    // Écriture atomique : un crash pendant la sauvegarde ne corrompt pas la session
    const tmp = this.file + '.tmp'
    const data: Persisted = {
      title: this.title,
      createdAt: this.createdAt,
      usage: this.usage,
      plan: this.plan,
      work: this.work ?? undefined,
      history: this.history,
      items: this.items.slice(-400),
      run: this.activeRun
    }
    fs.writeFileSync(tmp, JSON.stringify(data))
    fs.renameSync(tmp, this.file)
    this.updatedAt = Date.now()
    // Fichier léger lu par la liste des conversations (évite de charger tout l'historique)
    fs.writeFileSync(this.file.replace(/\.json$/, '.meta'), JSON.stringify(this.meta))
  }

  get meta(): ConversationMeta {
    return {
      id: this.id,
      projectId: this.project.id,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      running: !!this.activeRun,
      usage: this.usage
    }
  }

  rename(title: string): void {
    this.title = title.trim().slice(0, 80) || this.title
    this.save()
  }

  getUsage(): UsageTotals {
    return this.usage
  }

  /**
   * Retour arrière jusqu'à un message utilisateur : la conversation reprend juste
   * avant lui et, si demandé, les fichiers retrouvent leur état d'alors.
   * Renvoie le message retiré pour le remettre dans la zone de saisie.
   */
  async rewind(itemId: string, restoreCode: boolean): Promise<RewindResult> {
    if (this.running) throw new Error('Arrêtez l’agent avant de revenir en arrière.')
    const idx = this.items.findIndex((i) => i.id === itemId)
    const item = this.items[idx]
    if (!item || item.role !== 'user') throw new Error('Message introuvable.')
    let files: { restored: number; removed: number; missing: number } | undefined
    if (restoreCode) {
      if (!item.checkpoint) throw new Error('Pas de point de restauration pour ce message.')
      const r = await restoreCheckpoint(this.project.id, this.project.path, item.checkpoint)
      files = { restored: r.restored, removed: r.removed, missing: r.missing }
      this.emit({ type: 'files-changed', projectId: this.project.id })
    }
    // Le message a pu être retiré de l'historique par la compaction : on ne coupe alors que l'affichage
    const h = this.history.findIndex((m) => m.role === 'user' && m.id === itemId)
    if (h !== -1) this.history = this.history.slice(0, h)
    this.items = this.items.slice(0, idx)
    this.interruptedAt = null
    this.save()
    return { text: item.text, images: item.images, mode: item.mode, files, historyCut: h !== -1 }
  }

  /** Vrai si une exécution a été coupée (crash, arrêt brutal) et peut être reprise. */
  get resumable(): boolean {
    return this.interruptedAt !== null && !this.running
  }

  /** Début de l'exécution en cours (pour le chronomètre de l'UI). */
  get startedAt(): number | null {
    return this.activeRun?.startedAt ?? null
  }

  getItems(): ChatItem[] {
    return this.items
  }

  stop(): void {
    this.abort?.abort()
    // Arrêt volontaire : la session ne sera pas reprise au prochain lancement
    this.activeRun = null
    for (const r of this.approvals.values()) r(false)
    this.approvals.clear()
    this.save()
  }

  /** Relance une exécution coupée. Sans effet si la session n'est pas dans cet état. */
  async resume(): Promise<void> {
    if (!this.resumable) return
    this.interruptedAt = null
    await this.send(RESUME_PROMPT)
  }

  approve(callId: string, ok: boolean): void {
    this.approvals.get(callId)?.(ok)
    this.approvals.delete(callId)
  }

  async send(text: string, opts: SendOptions = {}): Promise<void> {
    if (this.running) throw new Error('Une tâche est déjà en cours.')
    const provider = getActiveProvider()
    if (!provider) throw new Error('Aucun fournisseur IA configuré.')
    let llm = createClient(provider)
    const settings = loadSettings()
    const runId = randomUUID()
    this.running = true
    this.abort = new AbortController()
    const signal = this.abort.signal

    this.mode = opts.mode ?? 'build'
    this.vision = supportsVision(provider)
    this.failures.clear()
    const images = opts.images?.length ? opts.images.slice(0, 8) : undefined
    const modelImages = this.vision ? images : undefined
    const imageNote =
      images && !this.vision
        ? `\n\n[${images.length} image(s) jointe(s) non transmise(s) : le modèle « ${provider.model} » ne lit pas les images. Travaille à partir de la description écrite ; si elle manque, déduis une interface raisonnable et signale-le.]`
        : ''
    const userItem: ChatItem = { id: randomUUID(), role: 'user', text, images, mode: this.mode, createdAt: Date.now() }
    try {
      userItem.checkpoint = await createCheckpoint(this.project.id, this.project.path)
    } catch {
      /* disque plein ou projet illisible : le tour continue sans point de restauration */
    }
    const resumeNote = await this.resumeContext(userItem.checkpoint)
    if (!this.items.some((i) => i.role === 'user')) this.title = titleFrom(text)
    this.interruptedAt = null
    this.items.push(userItem)
    this.history.push({ role: 'user', content: text + imageNote + resumeNote, images: modelImages, id: userItem.id })
    this.emit({ type: 'start', runId, startedAt: Date.now() })
    this.emit({ type: 'assistant-item', runId, item: userItem })

    const isLocal = provider.kind === 'ollama' || provider.kind === 'lmstudio' || provider.kind === 'local'
    const isAutopilot = settings.approvalMode === 'autopilot'
    const deadline = Date.now() + AUTOPILOT_MAX_MS
    let blocker: number | null = null
    let segments = 0
    let iterations = 0
    let emptyRetries = 0
    let questionNudges = 0
    let netRetries = 0
    let modelFixed = false
    let reason = 'terminé'

    // Prompt et outils figés pour toute la mission : un préfixe identique d'un tour à l'autre
    // garde le cache du fournisseur valide (une mise à jour de la mémoire en cours de route
    // est déjà connue du modèle par le résultat de l'outil).
    const prompt = buildSystemPrompt(this.project, provider)
    const readOnly = this.mode !== 'build'
    const modePrompt = this.mode === 'plan' ? PLAN_PROMPT : this.mode === 'ask' ? ASK_PROMPT : ''
    const systemDynamic = [prompt.dynamic, modePrompt].filter(Boolean).join('\n\n')
    // En mode prompt (JSON dans le texte), un patch multi-lignes est trop fragile : edit_file seulement
    const tools = toolSchemas(isLocal).filter(
      (t) => !(provider.toolMode === 'prompt' && t.name === 'apply_patch') && (!readOnly || toolByName(t.name)?.risk === 'read')
    )

    try {
      // La machine ne doit pas se suspendre pendant une mission de nuit
      blocker = powerSaveBlocker.start('prevent-app-suspension')
      this.activeRun = { startedAt: Date.now() }
      this.save()

      for (;;) {
        if (signal.aborted) {
          reason = 'arrêté'
          break
        }
        if (iterations >= settings.maxIterations) {
          const timedOut = Date.now() >= deadline
          if (!isAutopilot || timedOut || segments >= AUTOPILOT_MAX_SEGMENTS) {
            reason = timedOut ? 'budget de nuit épuisé (12 h)' : `limite de ${settings.maxIterations} itérations atteinte`
            break
          }
          // Autopilote : la mission continue par segments au lieu de s'arrêter
          segments++
          iterations = 0
          this.history.push({
            role: 'user',
            content: `Tu as atteint la limite intermédiaire de ${settings.maxIterations} tours d'outils. Continue la tâche exactement où tu en étais, sans t'arrêter pour demander confirmation.`
          })
          const note: ChatItem = {
            id: randomUUID(),
            role: 'system',
            text: `Autopilote : prolongation ${segments}/${AUTOPILOT_MAX_SEGMENTS}, la mission continue.`,
            createdAt: Date.now()
          }
          this.items.push(note)
          this.emit({ type: 'assistant-item', runId, item: note })
          this.emit({ type: 'status', runId, message: 'Autopilote : la mission continue automatiquement.' })
          this.save()
        }
        iterations++
        this.injectSteer(runId)
        this.compact(isLocal ? 90_000 : COMPACT_BUDGET_CHARS, provider.id)

        const item: ChatItem = { id: randomUUID(), role: 'assistant', text: '', reasoning: '', toolCalls: [], createdAt: Date.now() }
        this.items.push(item)
        this.emit({ type: 'assistant-item', runId, item })

        let turn
        try {
          turn = await llm.runTurn({
            systemStatic: prompt.static,
            systemDynamic,
            messages: this.history,
            tools,
            signal,
            onText: (delta) => {
              item.text += delta
              this.emit({ type: 'text-delta', runId, itemId: item.id, delta })
            },
            onReasoning: (delta) => {
              if ((item.reasoning?.length ?? 0) >= REASONING_UI_MAX) return
              item.reasoning = (item.reasoning ?? '') + delta
              this.emit({ type: 'reasoning-delta', runId, itemId: item.id, delta })
            }
          })
          netRetries = 0
        } catch (err) {
          if (signal.aborted) {
            reason = 'arrêté'
            break
          }
          const msg = (err as Error).message ?? String(err)
          // Modèle retiré ou renommé par le fournisseur : on passe au modèle conseillé et on relance
          if (!modelFixed && isModelNotFound(msg)) {
            modelFixed = true
            const change = await fixMissingModel(provider)
            if (change) {
              provider.model = change.to
              llm = createClient(provider)
              this.items.pop()
              iterations--
              this.emit({ type: 'status', runId, message: `Le modèle « ${change.from} » n’existe plus chez ${change.provider} : passage à « ${change.to} », la mission continue.` })
              this.emit({ type: 'model-updated', runId, change })
              continue
            }
          }
          const retryable = /429|5\d\d|overloaded|ECONNRESET|ETIMEDOUT|fetch failed|socket|network|timeout|terminated/i.test(msg)
          this.items.pop()
          if (retryable && netRetries++ < 6) {
            const wait = Math.min(60, 5 * 2 ** netRetries)
            this.emit({ type: 'status', runId, message: `Erreur réseau/fournisseur, nouvelle tentative dans ${wait}s… (${msg.slice(0, 120)})` })
            await sleep(wait * 1000, signal)
            iterations--
            continue
          }
          throw err
        }

        if (turn.usage) {
          this.usage = addUsage(this.usage, turn.usage, provider)
          this.emit({ type: 'usage', runId, usage: this.usage })
        }
        item.text = turn.text || item.text
        // Le raisonnement complet du fournisseur fait foi (les deltas peuvent en manquer une partie)
        if (turn.reasoning && turn.reasoning !== item.reasoning) {
          item.reasoning = turn.reasoning.slice(0, REASONING_UI_MAX)
          this.emit({ type: 'assistant-item', runId, item })
        }

        this.history.push({ role: 'assistant', text: turn.text, toolCalls: turn.toolCalls, native: turn.native })

        if (turn.stop === 'refusal') {
          reason = 'refus du modèle'
          break
        }

        if (!turn.toolCalls.length) {
          if (turn.stop === 'max_tokens') {
            // Réponse coupée : on demande la suite sans intervention. Coupée pendant le raisonnement,
            // sans aucun texte : le message vide est retiré (inutile, et refusé par certains serveurs).
            if (!turn.text.trim()) this.history.pop()
            this.history.push({
              role: 'user',
              content: turn.text.trim()
                ? 'Ta réponse a été coupée (limite de tokens). Continue exactement où tu t’es arrêté.'
                : 'Ta réflexion a atteint la limite de tokens avant toute réponse. Réfléchis plus brièvement et agis directement (appel d’outil ou réponse).'
            })
            continue
          }
          if (!turn.text.trim() && emptyRetries++ < 2) {
            this.history.pop()
            this.items.pop()
            this.history.push({ role: 'user', content: 'Continue la tâche (utilise les outils si nécessaire, ou donne le résumé final si tout est terminé).' })
            continue
          }
          this.emit({ type: 'assistant-item', runId, item })
          if (this.pendingSteer.length) continue // l'utilisateur a ajouté une instruction : on la traite
          // Mission non surveillée : une question à l'utilisateur ne doit pas arrêter le travail
          const asksUser = this.mode === 'build' && isAutopilot && /\?\s*$/.test(turn.text.trim().slice(-300)) && questionNudges < 2
          if (asksUser) {
            questionNudges++
            this.history.push({
              role: 'user',
              content:
                'Mission non surveillée : personne ne peut répondre maintenant. Choisis toi-même l’option la plus raisonnable, annonce-la en une ligne, et continue jusqu’au résultat complet et vérifié.'
            })
            this.emit({ type: 'status', runId, message: 'Question sans réponse possible : l’agent choisit l’option raisonnable et continue.' })
            continue
          }
          break // tâche terminée
        }

        // Une entrée d'outil tronquée par max_tokens ne doit jamais être exécutée
        if (turn.stop === 'max_tokens') {
          const results: ToolResult[] = turn.toolCalls.map((c) => ({
            id: c.id,
            name: c.name,
            isError: true,
            content: 'Entrée tronquée (limite de tokens atteinte). Découpe en plusieurs appels plus petits (ex : fichier en plusieurs parties via edit_file).'
          }))
          this.history.push({ role: 'tool', results })
          continue
        }

        item.toolCalls = turn.toolCalls.map((c) => ({ id: c.id, name: c.name, input: c.input, status: 'pending' }))
        this.emit({ type: 'assistant-item', runId, item })

        const results = await this.runTools(runId, item, turn.toolCalls, signal)
        this.history.push({ role: 'tool', results })
        this.pruneImages()
        this.emit({ type: 'files-changed', projectId: this.project.id })
        this.save()
      }
    } catch (err) {
      reason = 'erreur'
      this.emit({ type: 'error', runId, message: friendlyError(err) })
      const errItem: ChatItem = { id: randomUUID(), role: 'system', text: '⚠ ' + friendlyError(err), createdAt: Date.now() }
      this.items.push(errItem)
    } finally {
      if (blocker !== null) powerSaveBlocker.stop(blocker)
      if (userItem.checkpoint) {
        try {
          userItem.changedFiles = await changedSince(this.project.id, this.project.path, userItem.checkpoint)
          this.emit({ type: 'assistant-item', runId, item: userItem })
        } catch {
          /* liste indisponible : sans effet sur la tâche */
        }
      }
      try {
        const last = [...this.items].reverse().find((i) => i.role === 'assistant' && i.text.trim())
        this.work = {
          endedAt: Date.now(),
          reason,
          touched: userItem.changedFiles ?? [],
          endCheckpoint: await createCheckpoint(this.project.id, this.project.path).catch(() => undefined),
          summary: (last?.text ?? '').slice(0, 800)
        }
      } catch {
        /* état de reprise indisponible : la prochaine mission lira ce qu'il faut */
      }
      this.repairHistory()
      this.activeRun = null
      this.running = false
      this.abort = null
      this.save()
      this.emit({ type: 'done', runId, reason })
    }
  }

  /** Exécute les outils : lectures en parallèle, écritures/commandes en séquence. */
  private async runTools(runId: string, item: ChatItem, calls: ToolCall[], signal: AbortSignal): Promise<ToolResult[]> {
    const mode = loadSettings().approvalMode
    const results: ToolResult[] = new Array(calls.length)

    const runOne = async (call: ToolCall, idx: number): Promise<void> => {
      const view = item.toolCalls![idx]
      const update = (patch: Partial<ToolCallView>): void => {
        Object.assign(view, patch)
        this.emit({ type: 'tool-update', runId, itemId: item.id, call: { ...view } })
      }
      const tool = toolByName(call.name) ?? toolByName(TOOL_ALIASES[call.name.toLowerCase()] ?? '')
      if (tool && tool.schema.name !== call.name) {
        adaptAliasInput(call, tool.schema.name)
        update({ name: call.name, input: call.input }) // la carte affiche l'outil réellement utilisé
      }
      if (!tool || call.invalid) {
        const msg = !tool
          ? `Outil inconnu "${call.name}". Outils disponibles : ${toolSchemas().map((t) => t.name).join(', ')}`
          : 'Arguments JSON invalides ou tronqués. Renvoie un appel avec un JSON valide.'
        update({ status: 'error', output: msg })
        results[idx] = { id: call.id, name: call.name, content: msg, isError: true }
        return
      }
      const invalid = validateInput(tool.schema, call.input)
      if (invalid) {
        update({ status: 'error', output: invalid })
        results[idx] = { id: call.id, name: call.name, content: invalid, isError: true }
        return
      }

      const risk = riskOf(tool, call.input)
      if (this.mode !== 'build' && risk !== 'read') {
        const msg =
          this.mode === 'plan'
            ? 'Mode plan : seules les lectures sont autorisées. Présente ton plan, l’utilisateur le validera.'
            : 'Mode question : lecture seule. Réponds sans modifier le projet.'
        update({ status: 'denied', output: msg })
        results[idx] = { id: call.id, name: call.name, content: msg, isError: true }
        return
      }

      const needsApproval = (mode === 'ask-commands' && risk === 'exec') || (mode === 'ask-all' && risk !== 'read')
      if (needsApproval) {
        update({ status: 'awaiting-approval' })
        this.emit({ type: 'approval-request', runId, callId: call.id, name: call.name, input: call.input })
        const ok = await new Promise<boolean>((resolve) => this.approvals.set(call.id, resolve))
        if (!ok) {
          update({ status: 'denied', output: "Refusé par l'utilisateur" })
          results[idx] = { id: call.id, name: call.name, content: "L'utilisateur a refusé cette action. Propose une alternative.", isError: true }
          return
        }
      }

      update({ status: 'running', output: '' })
      let live = ''
      let lastFlush = 0
      try {
        const out = await tool.run(call.input, {
          project: this.project,
          root: this.project.path,
          signal,
          onOutput: (chunk) => {
            live = (live + chunk).slice(-20_000)
            const now = Date.now()
            if (now - lastFlush > 250) {
              lastFlush = now
              update({ output: live })
            }
          },
          onStatus: (message) => this.emit({ type: 'status', runId, message })
        })
        if (call.name === 'update_plan' && Array.isArray(call.input.items)) {
          this.plan = (call.input.items as PlanStep[]).map((i) => ({ text: String(i.text), status: String(i.status) }))
        }
        let text = typeof out === 'string' ? out : out.text
        let images = typeof out === 'string' ? undefined : out.images
        if (images?.length && !this.vision) {
          // Modèle texte seul : le rapport textuel (structure, erreurs, débordements) suffit
          images = undefined
          text += '\n[Capture non transmise : ce modèle ne lit pas les images. Fie-toi au rapport ci-dessus.]'
        }
        update({ status: 'done', output: clip(text, 20_000) })
        results[idx] = { id: call.id, name: call.name, content: clip(text, 30_000), ...(images?.length ? { images } : {}) }
      } catch (err) {
        const msg = (err as Error).message ?? String(err)
        update({ status: 'error', output: msg })
        // Même appel, même échec, encore et encore : on pousse le modèle à changer d'approche
        const key = call.name + JSON.stringify(call.input)
        const n = (this.failures.get(key) ?? 0) + 1
        this.failures.set(key, n)
        const hint =
          n >= 3
            ? `\n\nCet appel exact a échoué ${n} fois. Ne le répète pas : change d'approche (relis le fichier ou les logs, vérifie le chemin et le dossier, essaie une autre commande ou un autre outil, ou contourne le problème et note-le).`
            : ''
        results[idx] = { id: call.id, name: call.name, content: `Erreur: ${msg}${hint}`, isError: true }
      }
    }

    // Lectures concurrentes, le reste dans l'ordre
    const reads = calls.map((c, i) => [c, i] as const).filter(([c]) => {
      const t = toolByName(c.name)
      return !!t && !c.invalid && riskOf(t, c.input) === 'read'
    })
    await Promise.all(reads.map(([c, i]) => runOne(c, i)))
    for (let i = 0; i < calls.length; i++) {
      if (results[i]) continue
      if (signal.aborted) {
        results[i] = { id: calls[i].id, name: calls[i].name, content: 'Annulé', isError: true }
        continue
      }
      await runOne(calls[i], i)
    }
    return results
  }

  /**
   * Compaction simple : si l'historique dépasse le budget, on raccourcit les anciens
   * résultats d'outils (les 8 derniers messages restent intacts). Les blocs natifs
   * (thinking) des messages modifiés sont abandonnés pour rester cohérent.
   */
  private compact(budgetChars: number, providerId: string): void {
    // Les images comptent pour une taille fixe : leur base64 ne reflète pas leur coût en tokens
    const size = (): number =>
      JSON.stringify(this.history, (k, v) => (k === 'images' && Array.isArray(v) ? v.length * 6000 : v)).length
    if (size() < budgetChars) return
    const keepFrom = Math.max(0, this.history.length - 8)
    for (let i = 0; i < keepFrom && size() > budgetChars * 0.7; i++) {
      const m = this.history[i]
      if (m.role === 'tool') {
        m.results = m.results.map((r) => (r.content.length > 400 ? { ...r, content: r.content.slice(0, 300) + '\n…[ancien résultat raccourci]' } : r))
      } else if (m.role === 'assistant') {
        if (m.native?.providerId === providerId) delete m.native
        m.toolCalls = m.toolCalls.map((c) => {
          const s = JSON.stringify(c.input)
          return s.length > 1500 ? { ...c, input: { _resume: s.slice(0, 600) + '…[raccourci]' } } : c
        })
      }
    }
    // Dernier recours : supprimer les plus anciens échanges en gardant le premier message utilisateur
    while (size() > budgetChars && this.history.length > 10) {
      this.history.splice(1, 2)
      while (this.history[1] && this.history[1].role === 'tool') this.history.splice(1, 1)
    }
  }

  /**
   * Contexte de reprise : ce qui a été fait, ce qui reste, et SEULEMENT les fichiers modifiés depuis
   * l'arrêt. Évite de relire l'arborescence et les fichiers déjà connus à chaque « continue ».
   */
  private async resumeContext(startCheckpoint?: string): Promise<string> {
    const hasPast = this.history.some((m) => m.role === 'assistant')
    if (!hasPast) return ''
    const w = this.work
    let external: string[] = []
    let crashed = false
    try {
      if (w?.endCheckpoint && startCheckpoint) external = await changedBetween(this.project.id, w.endCheckpoint, startCheckpoint)
      else {
        // Arrêt brutal (crash) : pas d'état de fin ; on compare au début de la dernière mission
        const lastUser = [...this.items].reverse().find((i) => i.role === 'user' && i.checkpoint && i.id !== this.items[this.items.length - 1]?.id)
        if (lastUser?.checkpoint) {
          external = await changedSince(this.project.id, this.project.path, lastUser.checkpoint)
          crashed = true
        }
      }
    } catch {
      /* comparaison impossible : la liste reste vide */
    }
    const icon = (s: string): string => (s === 'done' ? '✅' : s === 'doing' ? '⏳' : '⬜')
    const remaining = this.plan.filter((p) => p.status !== 'done')
    const list = (files: string[]): string => (files.length ? files.slice(0, 40).join(', ') + (files.length > 40 ? ` … (+${files.length - 40})` : '') : 'aucun')
    const lines = [
      '',
      '',
      `[Contexte de reprise — mission précédente ${crashed ? 'interrompue brutalement' : `arrêtée (${w?.reason ?? 'inconnu'})`}]`,
      this.plan.length ? `Plan : ${this.plan.map((p) => `${icon(p.status)} ${p.text}`).join(' | ')}` : '',
      w?.touched.length ? `Fichiers modifiés par la dernière mission : ${list(w.touched)}` : '',
      `${crashed ? 'Fichiers modifiés depuis le début de la mission interrompue' : 'Fichiers modifiés depuis l’arrêt, hors de l’agent'} : ${list(external)}`,
      'Consignes : ne relis pas l’arborescence ni les fichiers déjà vus — l’historique de cette conversation et la mémoire sont à jour. ' +
        (external.length ? 'Lis uniquement les fichiers listés ci-dessus comme modifiés depuis l’arrêt ; si l’un d’eux change une décision durable (architecture, design, commande, convention), mets la mémoire à jour avec memory_save. ' : '') +
        (remaining.length ? `Puis reprends les ${remaining.length} étape(s) non terminée(s) du plan, dans l’ordre.` : 'Puis traite la demande ci-dessus.')
    ]
    if (external.length) this.emit({ type: 'status', runId: '', message: `Reprise : ${external.length} fichier(s) modifié(s) depuis l’arrêt, lus en priorité.` })
    return lines.filter((l, i) => i < 2 || l).join('\n')
  }

  /** Instruction envoyée pendant la mission : affichée tout de suite, prise en compte au tour suivant. */
  steer(text: string): ChatItem {
    const item: ChatItem = { id: randomUUID(), role: 'user', text, steer: true, createdAt: Date.now() }
    this.pendingSteer.push(item)
    this.items.push(item)
    return item
  }

  private injectSteer(runId: string): void {
    if (!this.pendingSteer.length) return
    const notes = this.pendingSteer.splice(0)
    this.history.push({
      role: 'user',
      content: `Nouvelle instruction de l'utilisateur pendant la mission (prends-la en compte maintenant, sans perdre ce qui est fait) :\n${notes.map((n) => `- ${n.text}`).join('\n')}`,
      id: notes[0].id
    })
    this.emit({ type: 'status', runId, message: 'Nouvelle instruction prise en compte.' })
  }

  /**
   * Chaque capture coûte des tokens à chaque tour : seules les 3 plus récentes restent
   * dans l'historique (les plus anciennes sont remplacées par une mention).
   */
  private pruneImages(keep = 3): void {
    let seen = 0
    for (let i = this.history.length - 1; i >= 0; i--) {
      const m = this.history[i]
      if (m.role !== 'tool') continue
      for (const r of m.results) {
        if (!r.images?.length) continue
        if (seen >= keep) {
          delete r.images
          r.content += '\n[ancienne capture retirée du contexte]'
        } else seen++
      }
    }
  }

  /** Garantit qu'un appel d'outil a toujours son résultat (après arrêt brutal). */
  private repairHistory(): void {
    const last = this.history[this.history.length - 1]
    if (last?.role === 'assistant' && last.toolCalls.length) {
      this.history.push({
        role: 'tool',
        results: last.toolCalls.map((c) => ({ id: c.id, name: c.name, content: 'Interrompu', isError: true }))
      })
    }
  }
}

export interface RewindResult {
  text: string
  images?: ChatItem['images']
  mode?: AgentMode
  files?: { restored: number; removed: number; missing: number }
  /** false si le message avait déjà été compacté : seul l'affichage a été coupé */
  historyCut: boolean
}

/** Arguments d'un alias (ex. bash {cmd}) ramenés au schéma de l'outil réel (run_command {command}). */
function adaptAliasInput(call: ToolCall, real: string): void {
  const i = call.input
  const pick = (...keys: string[]): unknown => keys.map((k) => i[k]).find((v) => v !== undefined)
  if (real === 'run_command' && i.command === undefined) i.command = pick('cmd', 'script', 'code', 'input')
  if ((real === 'read_file' || real === 'write_file' || real === 'edit_file' || real === 'delete_path') && i.path === undefined)
    i.path = pick('file', 'file_path', 'filename', 'filepath', 'target')
  if (real === 'search' && i.pattern === undefined) i.pattern = pick('query', 'regex', 'text', 'q')
  if (real === 'write_file' && i.content === undefined) i.content = pick('text', 'data', 'body')
  if (real === 'git' && i.action === undefined) i.action = call.name.replace(/^git_/, '')
  call.name = real
}

function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 60 ? line.slice(0, 57).trimEnd() + '…' : line || 'Nouvelle conversation'
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(t)
      resolve()
    })
  })
}

function friendlyError(err: unknown): string {
  const msg = (err as Error)?.message ?? String(err)
  if (/ECONNREFUSED.*(11434|1234)/.test(msg)) return 'Le serveur IA local ne répond pas. Lancez Ollama ou le serveur de LM Studio, puis réessayez.'
  if (/401|invalid.*api.*key|authentication/i.test(msg)) return 'Clé API invalide ou manquante pour ce fournisseur (Réglages → Fournisseurs).'
  if (/context|too long|maximum context/i.test(msg)) return 'Contexte trop long pour ce modèle. Augmentez la fenêtre de contexte (Ollama : OLLAMA_CONTEXT_LENGTH, LM Studio : Context Length) ou videz la conversation.'
  return msg
}
