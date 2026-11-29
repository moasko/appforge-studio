import { BrowserWindow } from 'electron'
import { processManager } from '../../services/processManager'
import { num, str, type AgentTool } from './types'

/**
 * Boucle « vibe coding » : l'agent voit ce qu'il a construit.
 * Ouvre la version web de l'app (Expo web / react-native-web) dans une fenêtre invisible
 * au format téléphone, attend le rendu, capture l'écran et remonte les erreurs de la console.
 * La capture est renvoyée au modèle comme une image (~500 tokens à 390 px de large).
 */

const DEFAULT_WEB = 'http://localhost:8081'

interface LayoutReport {
  textLength: number
  scrollWidth: number
  scrollHeight: number
  texts: { t: string; size: number; weight: string; y: number }[]
  smallTargets: string[]
  clipped: string[]
  offscreen: string[]
}

/** Exécuté dans la page capturée : structure visible, débordements, cibles tactiles trop petites. */
const LAYOUT_PROBE = `(() => {
  const vw = window.innerWidth
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.opacity !== '0' }
  const label = (el) => (el.innerText || el.getAttribute('aria-label') || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 40)
  const texts = []
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode() && texts.length < 30) {
    const n = walker.currentNode; const t = n.textContent.trim(); const el = n.parentElement
    if (!t || !el || !visible(el)) continue
    const s = getComputedStyle(el)
    texts.push({ t: t.slice(0, 60), size: parseFloat(s.fontSize), weight: s.fontWeight, y: Math.round(el.getBoundingClientRect().top) })
  }
  const clickable = [...document.querySelectorAll('button, a, [role=button], [tabindex]:not([tabindex="-1"]), input, select, textarea')].filter(visible)
  const smallTargets = clickable.filter((el) => { const r = el.getBoundingClientRect(); return r.width < 44 || r.height < 44 }).slice(0, 8).map((el) => { const r = el.getBoundingClientRect(); return label(el) + ' (' + Math.round(r.width) + '×' + Math.round(r.height) + ')' })
  const all = [...document.body.querySelectorAll('*')].filter(visible)
  const clipped = all.filter((el) => el.children.length === 0 && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== 'visible' && el.innerText).slice(0, 6).map(label)
  const offscreen = all.filter((el) => { const r = el.getBoundingClientRect(); return el.children.length === 0 && (r.right > vw + 1 || r.left < -1) }).slice(0, 6).map(label)
  return { textLength: document.body.innerText.trim().length, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight, texts, smallTargets, clipped, offscreen }
})()`

function describeLayout(l: LayoutReport, width: number): string {
  if (!l.textLength) return 'Page vide : aucun texte visible (écran blanc, erreur de rendu ou chargement non terminé).'
  const out = [`Hauteur du contenu : ${l.scrollHeight} px.`]
  if (l.scrollWidth > width + 1) out.push(`⚠ Débordement horizontal : le contenu fait ${l.scrollWidth} px pour ${width} px d'écran.`)
  if (l.offscreen.length) out.push(`⚠ Éléments hors de l'écran : ${l.offscreen.join(' ; ')}`)
  if (l.clipped.length) out.push(`⚠ Textes coupés : ${l.clipped.join(' ; ')}`)
  if (l.smallTargets.length) out.push(`⚠ Cibles tactiles < 44 px : ${l.smallTargets.join(' ; ')}`)
  out.push(
    'Textes visibles (du haut vers le bas, taille/graisse) :\n' +
      l.texts.sort((a, b) => a.y - b.y).map((t) => `- « ${t.t} » ${Math.round(t.size)} px/${t.weight}`).join('\n')
  )
  return out.join('\n')
}

function webUrlFor(projectId: string): string | null {
  const procs = processManager.list(projectId).filter((p) => p.status === 'running')
  const urls = procs.flatMap((p) => p.urls).filter((u) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)/.test(u))
  return urls.find((u) => /:8081/.test(u)) ?? urls.find((u) => !/:3000/.test(u)) ?? null
}

export const previewScreenshot: AgentTool = {
  risk: 'read',
  schema: {
    name: 'preview_screenshot',
    description:
      "Capture l'app en cours d'exécution (version web, au format téléphone) et renvoie l'image et les erreurs de la console. À utiliser après chaque étape visible pour vérifier le rendu, comparer à une maquette et corriger. Nécessite Expo lancé avec le web (start_process label \"mobile\", \"npx expo start --web\", cwd \"mobile\").",
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Route à afficher (ex : "/", "/profile")' },
        url: { type: 'string', description: 'URL complète si ce n’est pas le serveur Expo du projet' },
        theme: { type: 'string', enum: ['light', 'dark'], description: 'Thème simulé (défaut : light)' },
        width: { type: 'integer', description: 'Largeur en px (défaut 390 ; 360 pour un petit Android)' },
        height: { type: 'integer', description: 'Hauteur en px (défaut 844)' },
        wait_ms: { type: 'integer', description: 'Attente après chargement (défaut 2500)' }
      }
    }
  },
  async run(input, ctx) {
    const base = str(input.url) || webUrlFor(ctx.project.id) || DEFAULT_WEB
    const target = new URL(str(input.path) || '/', base).toString()
    const width = Math.min(1280, Math.max(320, num(input.width, 390)))
    const height = Math.min(2000, Math.max(480, num(input.height, 844)))
    const dark = input.theme === 'dark'

    const win = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    const errors: string[] = []
    win.webContents.on('console-message', (e) => {
      const { level, message } = e as unknown as { level: string; message: string }
      // Avertissements de sécurité d'Electron : propres à la fenêtre de capture, pas à l'app
      if (/Electron Security Warning/.test(message)) return
      if ((level === 'error' || level === 'warning') && errors.length < 15) errors.push(`${level === 'error' ? 'erreur' : 'avertissement'} : ${message.slice(0, 400)}`)
    })
    // Les pages ouvertes par l'app capturée restent bloquées (pas de nouvelle fenêtre)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const work = (async () => {
      if (dark) {
        // L'émulation exige une page chargée : sans elle la commande ne répond jamais
        await win.loadURL('about:blank')
        win.webContents.debugger.attach('1.3')
        await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: 'dark' }]
        })
      }
      ctx.onOutput(`Chargement de ${target}…\n`)
      try {
        await Promise.race([
          win.loadURL(target),
          new Promise((_, reject) => setTimeout(() => reject(new Error('délai dépassé (30 s)')), 30_000))
        ])
      } catch (err) {
        throw new Error(
          `Impossible d'ouvrir ${target} (${(err as Error).message}). Lance Expo avec le web : start_process label "mobile", commande "npx expo start --web", cwd "mobile", attends le message « Web is waiting on », puis réessaie.`
        )
      }
      await new Promise((r) => setTimeout(r, Math.min(15_000, Math.max(500, num(input.wait_ms, 2500)))))
      // Rapport de mise en page lisible par tous les modèles, y compris ceux qui ne voient pas les images
      const layout = (await win.webContents.executeJavaScript(LAYOUT_PROBE, true).catch(() => null)) as LayoutReport | null
      const image = await win.webContents.capturePage()
      if (image.isEmpty()) throw new Error('Capture vide : la page ne s’est pas encore affichée. Réessaie avec wait_ms plus grand.')
      const jpeg = image.resize({ width }).toJPEG(80)
      const report = [
        `Capture de ${target} (${width}×${height}, thème ${dark ? 'sombre' : 'clair'}).`,
        layout ? describeLayout(layout, width) : '',
        errors.length ? `Erreurs de la console (${errors.length}) :\n- ${errors.join('\n- ')}` : 'Aucune erreur dans la console.',
        'Regarde la capture : hiérarchie, espacements, contraste, textes coupés, éléments hors de l’écran. Corrige puis reprends une capture si besoin.'
      ].join('\n')
      return { text: report, images: [{ mediaType: 'image/jpeg' as const, data: jpeg.toString('base64') }] }
    })()
    try {
      // Garde-fou global : la capture ne peut jamais bloquer la mission
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Capture abandonnée après 45 s.')), 45_000))
      ])
    } finally {
      if (!win.isDestroyed()) win.destroy()
    }
  }
}
