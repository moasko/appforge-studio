import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { safeResolve } from '../../services/fileService'
import { runCommand } from '../../services/shell'
import { processManager } from '../../services/processManager'
import { detectProjectState } from '../systemPrompt'
import { clip, num, str, type AgentTool } from './types'

/* -------------------------------------------------------------------------- */
/*                              verify_project                                 */
/* -------------------------------------------------------------------------- */

const SUBPROJECTS = ['mobile', 'api', 'admin', '.'] as const
type Check = 'typecheck' | 'lint' | 'test' | 'build'

interface Pkg {
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function readPkg(dir: string): Pkg | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

/** Commande à lancer pour un contrôle, ou null si le sous-projet n'en a pas */
function commandFor(check: Check, dir: string, pkg: Pkg): string | null {
  const s = pkg.scripts ?? {}
  if (check === 'typecheck') return s.typecheck ? 'npm run typecheck --silent' : fs.existsSync(path.join(dir, 'tsconfig.json')) ? 'npx tsc --noEmit' : null
  if (check === 'lint') return s.lint ? 'npm run lint --silent' : null
  if (check === 'test') return s.test && !/no test specified/.test(s.test) ? 'npm test --silent' : null
  return s.build ? 'npm run build --silent' : null
}

/** Erreurs TypeScript / ESLint regroupées par fichier, pour que le modèle corrige vite */
function summarizeErrors(output: string, sub: string): string[] {
  const out: string[] = []
  const ts = /^(.+?\.[cm]?[jt]sx?)[(:](\d+)[,:](\d+)\)?:?\s*-?\s*error\s+(TS\d+):\s*(.+)$/gm
  for (const m of output.matchAll(ts)) out.push(`${path.posix.join(sub === '.' ? '' : sub, m[1].replace(/\\/g, '/'))}:${m[2]} ${m[4]} ${m[5].trim()}`)
  if (out.length) return out
  // ESLint « stylish » : chemin puis lignes « 12:5  error  message  règle »
  let file = ''
  for (const line of output.split('\n')) {
    if (/^\S.*\.[cm]?[jt]sx?$/.test(line.trim())) file = line.trim()
    const e = line.match(/^\s+(\d+):(\d+)\s+error\s+(.+)$/)
    if (e && file) out.push(`${file}:${e[1]} ${e[3].trim()}`)
  }
  return out
}

export const verifyProject: AgentTool = {
  risk: 'exec',
  schema: {
    name: 'verify_project',
    description:
      'Vérifie tout le projet en un appel : typecheck, lint, tests (et build si demandé) de chaque sous-projet présent (mobile, api, admin). Renvoie un bilan ✔/✘ et les erreurs regroupées par fichier:ligne. À lancer après chaque étape et avant de conclure.',
    input_schema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'mobile', 'api', 'admin'], description: 'Défaut : all' },
        checks: { type: 'array', items: { type: 'string', enum: ['typecheck', 'lint', 'test', 'build'] }, description: 'Défaut : typecheck, lint, test' }
      }
    }
  },
  async run(input, ctx) {
    const scope = str(input.scope) || 'all'
    const checks = (Array.isArray(input.checks) && input.checks.length ? input.checks : ['typecheck', 'lint', 'test']) as Check[]
    const subs = SUBPROJECTS.filter((s) => (scope === 'all' ? true : s === scope))
    const lines: string[] = []
    const errors: string[] = []
    let ran = 0
    let failed = 0
    for (const sub of subs) {
      const dir = safeResolve(ctx.root, sub)
      const pkg = readPkg(dir)
      if (!pkg) continue
      // La racine n'est vérifiée que si elle porte elle-même du code (pas un simple dossier de scripts)
      if (sub === '.' && subs.length > 1 && SUBPROJECTS.some((x) => x !== '.' && fs.existsSync(path.join(ctx.root, x, 'package.json')))) continue
      for (const check of checks) {
        const cmd = commandFor(check, dir, pkg)
        if (!cmd) continue
        if (ctx.signal.aborted) break
        ran++
        ctx.onOutput(`\n▶ ${sub} · ${check} : ${cmd}\n`)
        const t = Date.now()
        const r = await runCommand(cmd, dir, { timeoutMs: (check === 'build' ? 15 : 6) * 60_000, onChunk: ctx.onOutput, signal: ctx.signal })
        const ok = r.exitCode === 0 && !r.timedOut
        if (!ok) failed++
        const found = ok ? [] : summarizeErrors(r.output, sub)
        errors.push(...found)
        lines.push(
          `${ok ? '✔' : '✘'} ${sub} · ${check} (${Math.round((Date.now() - t) / 1000)} s)${r.timedOut ? ' : délai dépassé' : ''}${!ok && !found.length ? `\n${clip(r.output.trim(), 3000)}` : ''}`
        )
      }
    }
    if (!ran) return 'Aucun contrôle disponible : aucun package.json avec tsconfig, lint, test ou build dans les sous-projets demandés.'
    const head = failed ? `${failed} contrôle(s) en échec sur ${ran}.` : `Tout passe (${ran} contrôle(s)).`
    const unique = [...new Set(errors)]
    return [
      head,
      ...lines,
      unique.length ? `\nErreurs (${unique.length}${unique.length > 60 ? ', 60 premières' : ''}) :\n${unique.slice(0, 60).map((e) => `- ${e}`).join('\n')}` : ''
    ]
      .filter(Boolean)
      .join('\n')
  }
}

/* -------------------------------------------------------------------------- */
/*                                    git                                      */
/* -------------------------------------------------------------------------- */

function git(args: string[], cwd: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 60_000, maxBuffer: 8 << 20, windowsHide: true }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (String(stdout) + String(stderr)).trim() })
    )
  })
}

export const gitTool: AgentTool = {
  risk: 'read',
  riskFor: (input) => (['commit', 'create_branch'].includes(str(input.action)) ? 'write' : 'read'),
  schema: {
    name: 'git',
    description:
      'Git du projet sans passer par le shell : status, diff (fichier optionnel, staged), log, commit (ajoute tout puis commit avec message), branches, create_branch.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'log', 'commit', 'branches', 'create_branch'] },
        path: { type: 'string', description: 'diff : limiter à un fichier' },
        staged: { type: 'boolean', description: 'diff : changements indexés' },
        message: { type: 'string', description: 'commit : message' },
        name: { type: 'string', description: 'create_branch : nom' },
        limit: { type: 'integer', description: 'log : nombre de commits (défaut 15)' }
      },
      required: ['action']
    }
  },
  async run(input, ctx) {
    const root = ctx.root
    const action = str(input.action)
    if (!fs.existsSync(path.join(root, '.git'))) {
      if (action !== 'commit') return 'Pas de dépôt git dans ce projet (git init pour en créer un).'
      await git(['init'], root)
    }
    if (action === 'status') return (await git(['status', '--short', '--branch'], root)).out || 'Arbre de travail propre.'
    if (action === 'diff') {
      const args = ['diff', '--stat', '--patch', '--no-color']
      if (input.staged) args.splice(1, 0, '--staged')
      if (str(input.path)) args.push('--', str(input.path))
      return clip((await git(args, root)).out || 'Aucune différence.', 24_000)
    }
    if (action === 'log') return (await git(['log', '--oneline', '--decorate', '-n', String(Math.min(50, num(input.limit, 15)))], root)).out || 'Aucun commit.'
    if (action === 'branches') return (await git(['branch', '--all', '--no-color'], root)).out
    if (action === 'create_branch') {
      const name = str(input.name).replace(/[^\w./-]/g, '-')
      if (!name) throw new Error('name requis')
      const r = await git(['checkout', '-b', name], root)
      if (!r.ok) throw new Error(r.out)
      return `Branche ${name} créée et active.`
    }
    if (action === 'commit') {
      const message = str(input.message).trim()
      if (!message) throw new Error('message requis')
      await git(['add', '-A'], root)
      // Sans identité Git configurée (machine neuve, CI), git refuse de commiter : identité de repli
      const hasIdentity = (await git(['config', 'user.email'], root)).out.trim() !== ''
      const identity = hasIdentity ? [] : ['-c', 'user.name=AppForge Agent', '-c', 'user.email=agent@appforge.local']
      const r = await git([...identity, 'commit', '-m', message, '--no-verify'], root)
      if (!r.ok && /nothing to commit/.test(r.out)) return 'Rien à commiter : arbre de travail propre.'
      if (!r.ok) throw new Error(r.out)
      return (await git(['log', '--oneline', '-n', '1'], root)).out
    }
    throw new Error(`Action inconnue : ${action}`)
  }
}

/* -------------------------------------------------------------------------- */
/*                               move_path                                     */
/* -------------------------------------------------------------------------- */

export const movePath: AgentTool = {
  risk: 'write',
  schema: {
    name: 'move_path',
    description: 'Déplace ou renomme un fichier ou un dossier du projet (crée les dossiers parents). Pense à mettre à jour les imports ensuite (search).',
    input_schema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to']
    }
  },
  async run(input, ctx) {
    const from = safeResolve(ctx.root, str(input.from))
    const to = safeResolve(ctx.root, str(input.to))
    if (!fs.existsSync(from)) throw new Error(`Introuvable : ${input.from}`)
    if (fs.existsSync(to)) throw new Error(`La destination existe déjà : ${input.to}`)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.renameSync(from, to)
    return `Déplacé : ${input.from} → ${input.to}`
  }
}

/* -------------------------------------------------------------------------- */
/*                              project_info                                   */
/* -------------------------------------------------------------------------- */

const KEY_DEPS = ['expo', 'react-native', 'react', 'expo-router', 'hono', 'drizzle-orm', 'expo-sqlite', 'next', 'vite', '@tanstack/react-query', 'zod', 'typescript']

export const projectInfo: AgentTool = {
  risk: 'read',
  schema: {
    name: 'project_info',
    description:
      "Vue d'ensemble du projet en un appel : architecture détectée, sous-projets, scripts npm, versions des dépendances clés (Expo SDK, React Native…), serveurs en cours et leurs URLs. À appeler en arrivant sur un projet existant.",
    input_schema: { type: 'object', properties: {} }
  },
  async run(_input, ctx) {
    const state = detectProjectState(ctx.root)
    const parts = [`Architecture : ${state.architecture ?? (state.empty ? 'aucune (dossier vide)' : 'indéterminée')}`]
    for (const sub of SUBPROJECTS) {
      const pkg = readPkg(path.join(ctx.root, sub))
      if (!pkg) continue
      const deps = { ...pkg.devDependencies, ...pkg.dependencies }
      const key = KEY_DEPS.filter((d) => deps[d]).map((d) => `${d} ${deps[d]}`)
      parts.push(
        `\n## ${sub === '.' ? 'racine' : sub}/`,
        `Scripts : ${Object.keys(pkg.scripts ?? {}).join(', ') || 'aucun'}`,
        `Dépendances clés : ${key.join(', ') || 'aucune'}`,
        `Autres dépendances : ${Object.keys(deps).length - key.length}`
      )
    }
    const procs = processManager.list(ctx.project.id)
    parts.push(
      `\n## Serveurs`,
      procs.length ? procs.map((p) => `- ${p.label} [${p.status}] ${p.command}${p.urls.length ? ' → ' + p.urls.join(', ') : ''}`).join('\n') : 'Aucun serveur lancé.'
    )
    if (fs.existsSync(path.join(ctx.root, 'AGENTS.md'))) parts.push('\nAGENTS.md présent : lis-le pour les conventions du projet.')
    return parts.join('\n')
  }
}
