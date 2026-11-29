import { app } from 'electron'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import { IGNORED } from './fileService'

/**
 * Points de restauration du code, indépendants de Git.
 *
 * Avant chaque tour de l'agent, on photographie les fichiers du projet :
 * chaque contenu est stocké une seule fois (adressé par son hash), et un
 * manifeste liste chemin → hash. Restaurer réécrit les fichiers du manifeste
 * et supprime ceux créés depuis. Les dossiers générés (node_modules, builds,
 * android/ios) sont ignorés, comme les fichiers de plus de 5 Mo.
 *
 * Tout est asynchrone et traité par lots : le processus principal d'Electron
 * (IPC, flux de l'agent, terminal) n'est jamais bloqué, même sur un gros projet.
 * Un fichier dont la taille et la date n'ont pas changé n'est pas relu.
 */

const MAX_FILE = 5 * 1024 * 1024
const KEEP = 60
const BATCH = 32

interface Entry {
  hash: string
  size: number
  mtime: number
}
interface Manifest {
  id: string
  createdAt: number
  files: Record<string, Entry>
}

const baseDir = (projectId: string): string => path.join(app.getPath('userData'), 'checkpoints', projectId)
const objectPath = (projectId: string, hash: string): string => path.join(baseDir(projectId), 'objects', hash.slice(0, 2), hash)
const manifestDir = (projectId: string): string => path.join(baseDir(projectId), 'manifests')
const manifestPath = (projectId: string, id: string): string => path.join(manifestDir(projectId), `${id}.json`)

async function walk(root: string, rel = '', out: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[] = []
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (IGNORED.has(e.name) || e.name === '.DS_Store') continue
    const p = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) await walk(root, p, out)
    else if (e.isFile()) out.push(p)
  }
  return out
}

async function readManifest(projectId: string, id: string): Promise<Manifest | null> {
  try {
    return JSON.parse(await fsp.readFile(manifestPath(projectId, id), 'utf8'))
  } catch {
    return null
  }
}

/** Les identifiants commencent par l'horodatage : l'ordre alphabétique est l'ordre chronologique. */
async function manifestIds(projectId: string): Promise<string[]> {
  try {
    return (await fsp.readdir(manifestDir(projectId))).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort()
  } catch {
    return []
  }
}

async function latestManifest(projectId: string): Promise<Manifest | null> {
  const ids = await manifestIds(projectId)
  return ids.length ? readManifest(projectId, ids[ids.length - 1]) : null
}

async function inBatches<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH) await Promise.all(items.slice(i, i + BATCH).map(fn))
}

/** État actuel du projet. Réutilise les hash du manifeste précédent quand taille et date n'ont pas bougé. */
async function scan(projectId: string, root: string, previous: Manifest | null, store: boolean): Promise<Record<string, Entry>> {
  const files: Record<string, Entry> = {}
  await inBatches(await walk(root), async (rel) => {
    const abs = path.join(root, rel)
    let st: fs.Stats
    try {
      st = await fsp.stat(abs)
    } catch {
      return
    }
    if (st.size > MAX_FILE) return
    const prev = previous?.files[rel]
    if (prev && prev.size === st.size && prev.mtime === st.mtimeMs) {
      files[rel] = prev
      return
    }
    let data: Buffer
    try {
      data = await fsp.readFile(abs)
    } catch {
      return
    }
    const hash = createHash('sha1').update(data).digest('hex')
    if (store) {
      const obj = objectPath(projectId, hash)
      if (!fs.existsSync(obj)) {
        await fsp.mkdir(path.dirname(obj), { recursive: true })
        await fsp.writeFile(obj, data)
      }
    }
    files[rel] = { hash, size: st.size, mtime: st.mtimeMs }
  })
  return files
}

/** Photographie le projet et renvoie l'identifiant du point de restauration. */
export async function createCheckpoint(projectId: string, root: string): Promise<string> {
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const files = await scan(projectId, root, await latestManifest(projectId), true)
  await fsp.mkdir(manifestDir(projectId), { recursive: true })
  await fsp.writeFile(manifestPath(projectId, id), JSON.stringify({ id, createdAt: Date.now(), files } satisfies Manifest))
  await prune(projectId)
  return id
}

/** Fichiers ajoutés, modifiés ou supprimés depuis le point de restauration. */
export async function changedSince(projectId: string, root: string, id: string): Promise<string[]> {
  const m = await readManifest(projectId, id)
  if (!m) return []
  const now = await scan(projectId, root, m, false)
  const changed = new Set<string>()
  for (const [p, e] of Object.entries(now)) if (m.files[p]?.hash !== e.hash) changed.add(p)
  for (const p of Object.keys(m.files)) if (!now[p]) changed.add(p)
  return [...changed].sort()
}

/** Fichiers qui diffèrent entre deux points de restauration (ex. fin d'une mission → début de la suivante). */
export async function changedBetween(projectId: string, fromId: string, toId: string): Promise<string[]> {
  const [a, b] = await Promise.all([readManifest(projectId, fromId), readManifest(projectId, toId)])
  if (!a || !b) return []
  const changed = new Set<string>()
  for (const [p, e] of Object.entries(b.files)) if (a.files[p]?.hash !== e.hash) changed.add(p)
  for (const p of Object.keys(a.files)) if (!b.files[p]) changed.add(p)
  return [...changed].sort()
}

/**
 * Remet le projet dans l'état du point de restauration. Un point est pris juste
 * avant, pour pouvoir annuler la restauration elle-même. `missing` compte les
 * fichiers dont le contenu n'a pas pu être retrouvé (ils sont laissés tels quels).
 */
export async function restoreCheckpoint(
  projectId: string,
  root: string,
  id: string
): Promise<{ restored: number; removed: number; missing: number; undoId: string }> {
  const m = await readManifest(projectId, id)
  if (!m) throw new Error('Point de restauration introuvable (supprimé ou trop ancien).')
  const undoId = await createCheckpoint(projectId, root)
  const current = (await readManifest(projectId, undoId))!
  let restored = 0
  let removed = 0
  let missing = 0
  for (const [rel, e] of Object.entries(m.files)) {
    if (current.files[rel]?.hash === e.hash) continue
    const obj = objectPath(projectId, e.hash)
    if (!fs.existsSync(obj)) {
      missing++
      continue
    }
    const abs = path.join(root, rel)
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    await fsp.copyFile(obj, abs)
    restored++
  }
  for (const rel of Object.keys(current.files)) {
    if (m.files[rel]) continue
    try {
      await fsp.rm(path.join(root, rel), { force: true })
      removed++
    } catch {
      /* fichier verrouillé : laissé en place */
    }
  }
  await removeEmptyDirs(root)
  return { restored, removed, missing, undoId }
}

async function removeEmptyDirs(root: string, rel = ''): Promise<boolean> {
  const abs = path.join(root, rel)
  let entries: fs.Dirent[] = []
  try {
    entries = await fsp.readdir(abs, { withFileTypes: true })
  } catch {
    return false
  }
  let empty = true
  for (const e of entries) {
    if (e.isDirectory() && !IGNORED.has(e.name)) {
      if (!(await removeEmptyDirs(root, rel ? `${rel}/${e.name}` : e.name))) empty = false
    } else empty = false
  }
  if (empty && rel) {
    try {
      await fsp.rmdir(abs)
    } catch {
      return false
    }
  }
  return empty && !!rel
}

/** Garde les derniers points et supprime les contenus qui ne sont plus référencés. */
async function prune(projectId: string): Promise<void> {
  const ids = await manifestIds(projectId)
  if (ids.length <= KEEP) return
  for (const id of ids.slice(0, ids.length - KEEP)) await fsp.rm(manifestPath(projectId, id), { force: true })
  const used = new Set<string>()
  for (const id of ids.slice(-KEEP)) {
    const m = await readManifest(projectId, id)
    if (m) for (const e of Object.values(m.files)) used.add(e.hash)
  }
  const objects = path.join(baseDir(projectId), 'objects')
  let subs: string[] = []
  try {
    subs = await fsp.readdir(objects)
  } catch {
    return // aucun contenu stocké (projet vide)
  }
  for (const sub of subs) {
    for (const h of await fsp.readdir(path.join(objects, sub))) {
      if (!used.has(h)) await fsp.rm(path.join(objects, sub, h), { force: true })
    }
  }
}

export async function deleteProjectCheckpoints(projectId: string): Promise<void> {
  await fsp.rm(baseDir(projectId), { recursive: true, force: true })
}
