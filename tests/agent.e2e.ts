/**
 * Test de bout en bout du moteur agent, sans modèle IA réel.
 *
 * Un faux serveur compatible OpenAI rejoue un scénario d'appels d'outils, en mode
 * « function calling natif » puis en mode « outils par prompt » (modèles locaux).
 * Les outils réels s'exécutent sur un projet temporaire ; on vérifie fichiers,
 * garde-fous, transmission des résultats au modèle et masquage des balises.
 *
 * Lancer : npm test
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { AgentSession } from '../src/main/agent/agent'
import { saveSettings } from '../src/main/services/settings'
import { backendFiles } from '../src/main/agent/templates/backend'
import { adminFiles } from '../src/main/agent/templates/admin'
import { mobileDepsFor, mobileExtraFiles } from '../src/main/agent/templates/mobile'
import { ARCHITECTURES } from '../src/shared/architectures'
import { PROVIDER_CATALOG, catalogFor, recommendModel } from '../src/shared/types'
import { isModelNotFound, sameFamily } from '../src/main/services/modelUpdate'
import { loadSettings } from '../src/main/services/settings'
import { httpRequest } from '../src/main/agent/tools/netTools'
import { readFile } from '../src/main/agent/tools/fsTools'
import { riskOf } from '../src/main/agent/tools/types'
import { designGuide } from '../src/main/agent/guides'
import { gitTool, movePath, verifyProject } from '../src/main/agent/tools/devTools'

const BASE = path.join(os.tmpdir(), 'appforge-tests')
const USERDATA = path.join(BASE, 'userData')

type Call = { name: string; args: Record<string, unknown> }
const SCRIPT: (Call[] | string)[] = [
  [{ name: 'write_file', args: { path: 'src/hello.ts', content: 'export const hello = "monde"\n' } }],
  [
    { name: 'read_file', args: { path: 'src/hello.ts' } },
    { name: 'list_files', args: {} }
  ],
  [{ name: 'edit_file', args: { path: 'src/hello.ts', old_string: 'monde', new_string: 'AppForge' } }],
  [{ name: 'search', args: { pattern: 'AppForge' } }],
  [{ name: 'run_command', args: { command: 'node -e "console.log(require(\'fs\').readFileSync(\'src/hello.ts\',\'utf8\'))"' } }],
  [{ name: 'run_command', args: { command: 'format c:' } }],
  [{ name: 'read_file', args: { path: '../../outside.txt' } }],
  [{ name: 'tool_inexistant', args: {} }],
  [{ name: 'bash', args: { cmd: 'node -e "console.log(6*7)"' } }],
  'Terminé.'
]

const chunk = (delta: unknown, finish: string | null = null) => ({
  id: 'x',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'fake',
  choices: [{ index: 0, delta, finish_reason: finish }]
})

function fakeLLM(mode: 'native' | 'prompt') {
  let step = 0
  const lastMessages: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake', object: 'model' }] }))
      }
      const parsed = JSON.parse(body)
      // Comme Ollama : un message au contenu null est refusé (« invalid message content type: <nil> »)
      if (parsed.messages.some((m: { content: unknown }) => m.content === null || m.content === undefined)) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'invalid message content type: <nil>' } }))
      }
      const last = parsed.messages[parsed.messages.length - 1]
      lastMessages.push(String(last.content ?? ''))
      const s = SCRIPT[Math.min(step++, SCRIPT.length - 1)]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = (c: unknown): boolean => res.write(`data: ${JSON.stringify(c)}\n\n`)
      if (typeof s === 'string') {
        send(chunk({ role: 'assistant', content: s }))
        send(chunk({}, 'stop'))
      } else if (mode === 'prompt') {
        // Texte découpé en petits morceaux pour éprouver le filtre de balises <tool_call>
        const text = 'Je continue.\n' + s.map((c) => `<tool_call>\n${JSON.stringify({ name: c.name, arguments: c.args })}\n</tool_call>`).join('\n')
        for (const part of text.match(/[\s\S]{1,7}/g) ?? []) send(chunk({ content: part }))
        send(chunk({}, 'stop'))
      } else {
        // Une étape sur deux sans texte : comme un modèle local qui répond uniquement par un appel d'outil
        if (step % 2) send(chunk({ role: 'assistant', content: 'Étape. ' }))
        s.forEach((c, i) => {
          // Arguments envoyés en deux morceaux pour éprouver le recollage
          const args = JSON.stringify(c.args)
          const mid = Math.floor(args.length / 2)
          send(chunk({ tool_calls: [{ index: i, id: `call_${step}_${i}`, type: 'function', function: { name: c.name, arguments: args.slice(0, mid) } }] }))
          send(chunk({ tool_calls: [{ index: i, function: { arguments: args.slice(mid) } }] }))
        })
        send(chunk({}, 'tool_calls'))
      }
      // Dernier morceau : consommation (stream_options.include_usage)
      send({ ...chunk({}), choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })
      res.end('data: [DONE]\n\n')
    })
  })
  return { server, lastMessages }
}

async function run(mode: 'native' | 'prompt'): Promise<void> {
  const projectDir = path.join(BASE, 'projects', `demo-${mode}`)
  fs.rmSync(projectDir, { recursive: true, force: true })
  fs.mkdirSync(projectDir, { recursive: true })
  fs.rmSync(path.join(USERDATA, 'sessions'), { recursive: true, force: true })

  const { server, lastMessages } = fakeLLM(mode)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port

  fs.mkdirSync(USERDATA, { recursive: true })
  // saveSettings met aussi à jour le cache mémoire du service de réglages
  saveSettings({
      providers: [
        { id: 'p1', kind: 'openai-compatible', name: 'Fake', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', model: 'fake', toolMode: mode, maxTokens: 4000 }
      ],
      activeProviderId: 'p1',
      approvalMode: 'autopilot',
      maxIterations: 30,
      workspaceDir: path.join(BASE, 'projects'),
      theme: 'dark',
      secrets: {}
  })

  const results = new Map<string, { status: string; output: string }[]>()
  let streamed = ''
  let doneReason = ''
  const session = new AgentSession({ id: `demo-${mode}`, name: 'demo', path: projectDir, createdAt: Date.now() }, 'conv-1', (e) => {
    if (e.type === 'text-delta') streamed += e.delta
    if (e.type === 'tool-update' && (e.call.status === 'done' || e.call.status === 'error')) {
      const list = results.get(e.call.name) ?? []
      list.push({ status: e.call.status, output: e.call.output ?? '' })
      results.set(e.call.name, list)
    }
    if (e.type === 'done') doneReason = e.reason
  })
  await session.send('Scénario de test')
  server.close()

  // Fichier créé puis modifié
  assert.equal(fs.readFileSync(path.join(projectDir, 'src/hello.ts'), 'utf8'), 'export const hello = "AppForge"\n')
  assert.equal(doneReason, 'terminé')

  const ok = (name: string, i = 0) => assert.equal(results.get(name)?.[i]?.status, 'done', `${name} devrait réussir`)
  ok('write_file')
  ok('read_file')
  ok('list_files')
  ok('edit_file')
  ok('search')
  ok('run_command')
  assert.match(results.get('run_command')![0].output, /AppForge/)

  // Garde-fous
  assert.equal(results.get('run_command')![1].status, 'error')
  assert.match(results.get('run_command')![1].output, /bloquée/)
  assert.equal(results.get('read_file')![1].status, 'error')
  assert.match(results.get('read_file')![1].output, /hors du projet/)
  assert.equal(results.get('tool_inexistant')?.[0]?.status, 'error')
  // Alias : « bash {cmd} » exécuté comme run_command {command}
  assert.equal(results.get('run_command')?.[2]?.status, 'done', 'alias bash → run_command')
  assert.match(results.get('run_command')![2].output, /42/)

  // Les résultats d'outils sont bien renvoyés au modèle
  assert.ok(lastMessages.some((m) => m.includes('AppForge')), 'le modèle doit recevoir les résultats')

  // Les balises <tool_call> ne doivent jamais apparaître dans le texte affiché
  assert.ok(!streamed.includes('<tool_call>'), 'balises masquées')
  assert.ok(streamed.includes('Terminé.'))

  // Point de restauration : le tour a créé src/hello.ts, il est listé puis annulé par le retour arrière
  const userItem = session.getItems().find((i) => i.role === 'user')!
  assert.ok(userItem.checkpoint, 'point de restauration pris avant le tour')
  assert.ok(userItem.changedFiles?.includes('src/hello.ts'), 'fichiers modifiés listés')
  assert.ok(session.meta.title.startsWith('Scénario'), 'titre déduit du premier message')
  assert.ok(session.getUsage().input > 0, 'consommation cumulée')
  const back = await session.rewind(userItem.id, true)
  assert.equal(back.text, 'Scénario de test')
  assert.ok(!fs.existsSync(path.join(projectDir, 'src/hello.ts')), 'fichier créé par le tour supprimé')
  assert.equal(session.getItems().length, 0, 'conversation coupée avant le message')
}

/** Chaque architecture ne génère que ce dont elle a besoin. */
function checkArchitectureTemplates(): void {
  const mobile = (a: 'static' | 'local' | 'api' | 'api-admin') => Object.keys(mobileExtraFiles(a, 'http://x:3000'))
  assert.ok(!mobile('static').some((f) => f.includes('api.ts') || f.endsWith('.env')), 'static : aucun client API')
  assert.ok(mobile('static').includes('mobile/data/content.ts'))
  assert.ok(mobile('local').includes('mobile/lib/db.ts') && !mobile('local').includes('mobile/lib/api.ts'), 'local : SQLite, pas d’API')
  assert.ok(mobileDepsFor('local').includes('expo-sqlite'))
  assert.ok(mobile('api').includes('mobile/lib/api.ts'))

  const api = backendFiles('demo')
  assert.ok(!api['api/src/routes/admin.routes.ts'] && !api['api/src/db/schema.ts'].includes("'role'"), 'api : pas de rôles')
  const admin = backendFiles('demo', { admin: true })
  assert.ok(admin['api/src/db/schema.ts'].includes("text('role'"), 'api-admin : colonne role')
  assert.ok(admin['api/src/app.ts'].includes(".route('/admin', adminRoutes)"))
  assert.ok(admin['api/src/routes/admin.routes.ts'].includes('requireAdmin'))
  assert.ok(JSON.parse(admin['api/package.json']).scripts['admin:create'])
  assert.ok(Object.keys(adminFiles('demo', 'http://x:3000')).includes('admin/src/App.tsx'))

  assert.deepEqual(ARCHITECTURES.map((a) => a.id), ['static', 'local', 'api', 'api-admin'])
}

/** Garde-fous d'outils : risque selon la méthode HTTP, plafond de lecture, guide design adaptatif. */
async function checkToolGuards(): Promise<void> {
  assert.equal(riskOf(httpRequest, { url: 'http://x', method: 'GET' }), 'read')
  assert.equal(riskOf(httpRequest, { url: 'http://x' }), 'read')
  assert.equal(riskOf(httpRequest, { url: 'http://x', method: 'delete' }), 'write', 'DELETE doit compter comme écriture')

  const dir = path.join(BASE, 'guards')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'bundle.min.js'), 'x'.repeat(1_200_000) + '\n' + 'y'.repeat(50))
  const out = (await readFile.run({ path: 'bundle.min.js' }, { root: dir } as never)) as string
  assert.ok(out.length < 30_000, `read_file plafonné (reçu ${out.length})`)
  assert.match(out, /ligne coupée/)

  assert.match(designGuide({ root: dir }), /Nouvelle direction/)

  // verify_project : contrôle en échec, erreurs TypeScript extraites et regroupées par fichier
  const proj = path.join(BASE, 'verify')
  fs.rmSync(proj, { recursive: true, force: true })
  fs.mkdirSync(path.join(proj, 'mobile'), { recursive: true })
  fs.writeFileSync(
    path.join(proj, 'mobile', 'package.json'),
    JSON.stringify({ scripts: { typecheck: `node -e "console.log('app/index.tsx(12,5): error TS2322: Type string is not assignable to type number.');process.exit(2)"` } })
  )
  const ctx = { root: proj, project: { id: 'v', name: 'v', path: proj, createdAt: 0 }, signal: new AbortController().signal, onOutput: () => {}, onStatus: () => {} }
  const report = (await verifyProject.run({}, ctx as never)) as string
  assert.match(report, /1 contrôle\(s\) en échec/)
  assert.match(report, /mobile\/app\/index\.tsx:12 TS2322/)

  // move_path + git : renommer puis commiter sans passer par le shell
  fs.writeFileSync(path.join(proj, 'a.txt'), 'a')
  await movePath.run({ from: 'a.txt', to: 'docs/b.txt' }, ctx as never)
  assert.ok(fs.existsSync(path.join(proj, 'docs', 'b.txt')))
  const committed = (await gitTool.run({ action: 'commit', message: 'test: commit' }, ctx as never)) as string
  assert.match(committed, /test: commit/)
  assert.equal(riskOf(gitTool, { action: 'commit' }), 'write')
  assert.equal(riskOf(gitTool, { action: 'status' }), 'read')
  assert.match(designGuide({ root: dir, designMemory: '- Sobre, dense, éditorial' }), /Itération sur la direction existante/)
}

/** Catalogue : identifiants uniques, recommandation tirée de la liste réelle, modèles hors chat écartés. */
function checkProviderCatalog(): void {
  const ids = PROVIDER_CATALOG.map((c) => c.id)
  assert.equal(new Set(ids).size, ids.length, 'identifiants de catalogue uniques')
  for (const c of PROVIDER_CATALOG) for (const r of c.prefer ?? []) new RegExp(r, 'i') // chaque préférence est une regex valide
  const or = { kind: 'openai-compatible' as const, baseUrl: 'https://openrouter.ai/api/v1/' }
  assert.equal(catalogFor(or)?.id, 'openrouter', 'retrouvé par URL, barre finale comprise')
  assert.equal(recommendModel(or, ['openai/gpt-6.2-sol', 'anthropic/claude-sonnet-5.5:batch', 'anthropic/claude-sonnet-5.5']), 'anthropic/claude-sonnet-5.5')
  const g = { kind: 'openai-compatible' as const, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/' }
  assert.equal(recommendModel(g, ['models/gemini-3.8-flash', 'models/gemini-4-neon', 'models/gemini-4-neon-tts']), 'models/gemini-4-neon')
  assert.equal(recommendModel({ kind: 'openai-compatible', baseUrl: 'https://inconnu.example/v1' }, ['x']), null)
}

/**
 * Modèle retiré pendant une mission : le faux fournisseur répond 404 « model does not exist »
 * pour l'ancien modèle ; l'agent doit passer au modèle de la même famille et finir la mission.
 */
async function checkModelAutoUpdate(): Promise<void> {
  assert.ok(isModelNotFound('404 The model `gpt-9` does not exist or you do not have access to it.'))
  assert.ok(isModelNotFound('{"error":{"code":"model_not_found"}}'))
  assert.ok(isModelNotFound('400 Invalid model: claude-sonnet-5-5'))
  assert.ok(!isModelNotFound('401 Incorrect API key provided'))
  assert.equal(sameFamily('demo-coder-1', ['autre', 'demo-coder-2', 'demo-coder-2-large']), 'demo-coder-2')
  assert.equal(sameFamily('abc', ['abd']), null)

  const asked: string[] = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'autre-modele', object: 'model' }, { id: 'demo-coder-2', object: 'model' }] }))
      }
      const model = JSON.parse(body).model
      asked.push(model)
      if (model === 'demo-coder-1') {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'The model `demo-coder-1` does not exist', type: 'invalid_request_error', code: 'model_not_found' } }))
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', content: 'Bonjour' }))}\n\n`)
      res.write(`data: ${JSON.stringify(chunk({}, 'stop'))}\n\n`)
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, r))
  const port = (server.address() as AddressInfo).port
  saveSettings({
    providers: [{ id: 'm1', kind: 'openai-compatible', name: 'Perso', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'x', model: 'demo-coder-1', toolMode: 'native', maxTokens: 1000 }],
    activeProviderId: 'm1',
    approvalMode: 'autopilot',
    maxIterations: 5,
    workspaceDir: BASE,
    theme: 'dark',
    secrets: {}
  })
  const dir = path.join(BASE, 'model-update')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const events: string[] = []
  const session = new AgentSession({ id: 'mu', name: 'mu', path: dir, createdAt: 0 }, 'c1', (e) => {
    if (e.type === 'model-updated') events.push(`${e.change.from}→${e.change.to}`)
    if (e.type === 'error') events.push('ERREUR ' + e.message)
  })
  await session.send('Salut')
  server.close()
  assert.deepEqual(asked, ['demo-coder-1', 'demo-coder-2'], 'une tentative avec l’ancien modèle, puis le nouveau')
  assert.deepEqual(events, ['demo-coder-1→demo-coder-2'])
  assert.equal(loadSettings().providers[0].model, 'demo-coder-2', 'réglage enregistré')
  assert.equal(session.getItems().filter((i) => i.role === 'assistant').pop()?.text, 'Bonjour', 'mission terminée normalement')
}

/**
 * Reprise sans tout relire : après un arrêt, le message suivant porte le plan, les fichiers
 * touchés et UNIQUEMENT ceux modifiés depuis l'arrêt (ici à la main), même après un redémarrage.
 */
async function checkResumeContext(): Promise<void> {
  const received: string[] = []
  let step = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const p = JSON.parse(body)
      const last = p.messages[p.messages.length - 1]
      if (last.role === 'user') received.push(String(last.content))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = (c: unknown): boolean => res.write(`data: ${JSON.stringify(c)}\n\n`)
      const s = step++
      if (s === 0) {
        const calls = [
          { name: 'update_plan', args: { items: [{ text: 'Créer a.ts', status: 'done' }, { text: 'Créer l’écran', status: 'todo' }, { text: 'Vérifier', status: 'todo' }] } },
          { name: 'write_file', args: { path: 'src/a.ts', content: 'export const a = 1\n' } }
        ]
        calls.forEach((c, i) => send(chunk({ tool_calls: [{ index: i, id: `r${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }] })))
        send(chunk({}, 'tool_calls'))
      } else {
        send(chunk({ role: 'assistant', content: s === 1 ? 'Pause : a.ts créé.' : 'Je reprends.' }))
        send(chunk({}, 'stop'))
      }
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, r))
  saveSettings({
    providers: [{ id: 'r1', kind: 'openai-compatible', name: 'Faux', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 'x', model: 'fake', toolMode: 'native', maxTokens: 1000 }],
    activeProviderId: 'r1',
    approvalMode: 'autopilot',
    maxIterations: 10,
    workspaceDir: BASE,
    theme: 'dark',
    secrets: {}
  })
  const dir = path.join(BASE, 'resume')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const b = 1\n')
  const project = { id: 'resume-test', name: 'resume', path: dir, createdAt: 0 }

  await new AgentSession(project, 'c1', () => {}).send('Construis l’app')
  fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const b = 2 // modifié à la main\n')

  // Nouvel objet session = redémarrage de l'app : l'état de reprise vient du disque
  await new AgentSession(project, 'c1', () => {}).send('Continue')
  server.close()

  const ctx = received[received.length - 1]
  assert.match(ctx, /\[Contexte de reprise/)
  assert.match(ctx, /✅ Créer a\.ts \| ⬜ Créer l’écran \| ⬜ Vérifier/, 'plan avec avancement')
  assert.match(ctx, /Fichiers modifiés par la dernière mission : src\/a\.ts/)
  assert.match(ctx, /depuis l’arrêt, hors de l’agent : src\/b\.ts$/m, 'seul le fichier modifié à la main est à relire')
  assert.match(ctx, /reprends les 2 étape\(s\) non terminée\(s\)/)
  assert.ok(!received[0].includes('Contexte de reprise'), 'pas de contexte de reprise au premier message')
}

async function main(): Promise<void> {
  await checkResumeContext()
  console.log('✔ reprise sans tout relire')
  await checkModelAutoUpdate()
  console.log('✔ modèle retiré remplacé automatiquement')
  checkProviderCatalog()
  console.log('✔ catalogue des fournisseurs')
  checkArchitectureTemplates()
  await checkToolGuards()
  console.log('✔ garde-fous des outils')
  console.log('✔ gabarits par architecture')
  for (const mode of ['native', 'prompt'] as const) {
    const t = Date.now()
    await run(mode)
    console.log(`✔ agent (${mode}) — ${Date.now() - t} ms`)
  }
  fs.rmSync(BASE, { recursive: true, force: true })
  console.log('Tous les tests passent.')
}

main().catch((err) => {
  console.error('✘', err)
  process.exit(1)
})
