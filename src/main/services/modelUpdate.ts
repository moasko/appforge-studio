import type { ProviderConfig } from '@shared/types'
import { recommendModel } from '@shared/types'
import { listModels } from '../ai/registry'
import { loadSettings, saveSettings } from './settings'

/**
 * Mise à jour automatique des modèles retirés.
 *
 * Les fournisseurs retirent ou renomment leurs modèles tous les quelques mois. Quand le modèle
 * enregistré n'apparaît plus dans la liste réelle du fournisseur, on passe au modèle conseillé
 * par le catalogue. Un modèle toujours proposé n'est JAMAIS changé : le choix de l'utilisateur prime.
 */

export interface ModelChange {
  providerId: string
  provider: string
  from: string
  to: string
}

const LOCAL = new Set(['ollama', 'lmstudio', 'local'])

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('délai dépassé')), ms))])
}

/** Remplaçant pour ce fournisseur, ou null si le modèle existe toujours ou si la liste est inaccessible. */
export async function replacementFor(p: ProviderConfig): Promise<string | null> {
  if (!p.model || LOCAL.has(p.kind)) return null // les serveurs locaux sont gérés par localDetect
  let ids: string[]
  try {
    ids = (await withTimeout(listModels(p), 15_000)).map((m) => m.id)
  } catch {
    return null // pas de clé, hors ligne, liste non publiée : on ne touche à rien
  }
  if (!ids.length || ids.includes(p.model)) return null
  const next = recommendModel(p, ids) ?? sameFamily(p.model, ids)
  return next && next !== p.model ? next : null
}

/**
 * Fournisseur hors catalogue : le modèle le plus proche de l'ancien (même famille, ex.
 * « demo-coder-1 » → « demo-coder-2 »), seulement si au moins 6 caractères en commun au début.
 */
export function sameFamily(old: string, ids: string[]): string | null {
  const a = old.toLowerCase()
  let best: string | null = null
  let bestLen = 5
  for (const id of ids) {
    const b = id.toLowerCase()
    let n = 0
    while (n < a.length && n < b.length && a[n] === b[n]) n++
    if (n > bestLen || (n === bestLen && best && id.length < best.length)) {
      best = id
      bestLen = n
    }
  }
  return best
}

/** Applique un remplacement et l'enregistre. */
function apply(providerId: string, to: string): ModelChange | null {
  const s = loadSettings()
  const p = s.providers.find((x) => x.id === providerId)
  if (!p || p.model === to) return null
  const change = { providerId, provider: p.name, from: p.model, to }
  p.model = to
  saveSettings(s)
  return change
}

/** Vérifie tous les fournisseurs configurés (au démarrage, en arrière-plan). */
export async function updateRetiredModels(): Promise<ModelChange[]> {
  const s = loadSettings()
  if (s.autoUpdateModels === false) return []
  const candidates = s.providers.filter((p) => p.model && !LOCAL.has(p.kind) && (p.apiKey || p.kind === 'openai-compatible'))
  const found = await Promise.all(candidates.map(async (p) => ({ id: p.id, to: await replacementFor(p) })))
  return found.flatMap(({ id, to }) => (to ? [apply(id, to)].filter((c): c is ModelChange => !!c) : []))
}

/** Pendant une mission : le fournisseur a répondu « modèle introuvable ». */
export async function fixMissingModel(p: ProviderConfig): Promise<ModelChange | null> {
  if (loadSettings().autoUpdateModels === false) return null
  const to = await replacementFor(p)
  return to ? apply(p.id, to) : null
}

/** Erreur d'API signifiant que le modèle demandé n'existe pas (ou plus). */
export const isModelNotFound = (msg: string): boolean =>
  /model[^.]{0,40}(not[ _-]?found|does not exist|doesn['’]t exist|not exist|is not supported|deprecated|decommissioned|retired|unknown|invalid)|(unknown|invalid|no such) model|model_not_found|not_found_error.*model/i.test(msg)
