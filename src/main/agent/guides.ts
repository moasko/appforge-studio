/**
 * Guides chargés à la demande par l'agent (outil « guide »).
 * Le prompt système ne garde que l'essentiel ; le détail d'un domaine n'est envoyé
 * que lorsque la tâche le touche (une retouche de texte ne paie pas les règles de déploiement).
 */
import fs from 'fs'
import path from 'path'

export interface GuideContext {
  root: string
  /** Texte de l'entrée design de la mémoire, si le projet en a une */
  designMemory?: string
}

export const GUIDES: Record<string, { title: string; body: string }> = {
  design: {
    title: 'Conception de l’interface (adaptative) et boucle visuelle',
    // Le corps réel est construit par designGuide() selon l'état du projet
    body: ''
  },
  expo: {
    title: 'Standards Expo / React Native et vérification mobile',
    body: `- Expo SDK 58 (React Native 0.88, React 19.3), expo-router par fichiers (app/ ou src/app/ selon le template : vérifie). Supprime les écrans de démo du template.
- TypeScript strict, composants dans components/, état serveur avec @tanstack/react-query si plusieurs écrans de données.
- Modules natifs : \`npx expo install <pkg>\` (jamais npm install pour un module Expo).
- app.json : userInterfaceStyle "automatic" + expo-system-ui ; icône 1024×1024 sans transparence + android.adaptiveIcon ; splash via le plugin expo-splash-screen (bloc dark) — le splash ne se voit qu'en build natif.
- Polices : @expo-google-fonts/<famille> ou assets/fonts, chargées avec useFonts dans le layout racine en incluant Ionicons.font.
- Thème : useColorScheme() piloté par les tokens de theme.ts.
- Listes longues : FlashList ; images distantes : expo-image ; animations : react-native-reanimated (respecter la réduction de mouvement).
- Clavier : KeyboardAvoidingView avec behavior sur iOS ET Android ; tabBarHideOnKeyboard: true.
- Stockage : expo-secure-store pour token et secrets, AsyncStorage pour préférences et favoris, expo-sqlite pour l'architecture local.

# Vérification
- Repère la structure réelle (app/ ou src/app/). Vérification principale : bundling sans erreur.
- \`npx tsc --noEmit\` dans mobile/ : corrige TON code ; les erreurs des fichiers *.web.tsx du template peuvent être corrigées ou les fichiers d'exemple supprimés.
- \`npx expo install --check\`, \`npx expo-doctor\`, \`npx expo config --type introspect\`.
- Démarre \`npx expo start\` (start_process label "mobile", cwd "mobile") et lis les logs. Export de contrôle possible : \`npx expo export --platform android --output-dir .expo-check\` puis supprime le dossier.`
  },
  'local-db': {
    title: 'Architecture local : SQLite sur l’appareil',
    body: `- expo-sqlite : envelopper le layout racine dans <SQLiteProvider databaseName={DATABASE_NAME} onInit={migrateDbIfNeeded}>, puis useSQLiteContext() dans les écrans.
- SQL uniquement dans lib/repositories/ ; les écrans appellent des fonctions typées.
- Migrations : une entrée ajoutée à la FIN de MIGRATIONS (mobile/lib/db.ts) ; ne jamais modifier une migration livrée.
- Prévoir export/import JSON (expo-file-system + expo-sharing) si les données ont de la valeur pour l'utilisateur.
- Aucune donnée de démonstration en dur dans les écrans ; l'état vide guide vers la première création.
- Passage à une architecture avec backend (comptes, synchronisation) : migration explicite, données conservées (export puis import).`
  },
  backend: {
    title: 'Backend Hono + Drizzle et vérification de l’API',
    body: `- Hono + zod + Drizzle ORM, couches routes → services → db. Erreurs via HttpError. Secrets dans .env, jamais en dur.
- Après tout changement de schema.ts : \`npx drizzle-kit push --force\` dans api/.
- Base : SQLite locale (file:local.db) en dev ; Turso (libSQL) en production via DATABASE_URL=libsql://… + DATABASE_AUTH_TOKEN. Postgres sur demande : drizzle-orm/node-postgres (Neon, Supabase, Railway).
- Sécurité : mots de passe hashés (bcryptjs), JWT, validation zod de toutes les entrées, CORS configuré.
- Mobile : tous les appels passent par mobile/lib/api.ts ; un téléphone joint l'API via l'IP LAN, jamais localhost.

# Vérification
- \`npx tsc --noEmit\` dans api/, démarre l'API (start_process label "api", "npm run dev", cwd "api").
- Teste chaque endpoint avec http_request (inscription, connexion, CRUD, erreurs 400/401/404) et lis process_logs.`
  },
  admin: {
    title: 'Architecture api-admin : rôles et panneau d’administration',
    body: `- Chaque entité gérable a ses routes /admin (liste, création, modification, suppression) protégées par requireAuth + requireAdmin, et sa page dans admin/ (tableau, formulaire, confirmation avant suppression, états chargement / vide / erreur).
- Le panneau admin/ (Vite + React) utilise admin/src/lib/api.ts ; adapte les types, pages et la navigation de App.tsx au domaine.
- Premier compte : \`npm run admin:create -- email motdepasse\` dans api/.
- L'app mobile ne contient aucun écran d'administration.

# Vérification
- \`npx tsc --noEmit\` puis \`npm run build\` dans admin/ ; démarre-le (start_process label "admin", "npm run dev", cwd "admin").
- Avec http_request : une route /admin répond 401 sans jeton, 403 avec un compte non admin, 200 avec un admin.
- Déploiement : admin/dist sur Vercel ou Netlify ; VITE_API_URL vers l'API de production, CORS_ORIGIN de l'API vers l'URL du panneau.`
  },
  deploy: {
    title: 'Hébergement et déploiement (CLI non interactive)',
    body: `- Mobile : EAS. \`npx eas-cli@latest build --platform android --profile preview --non-interactive --no-wait\` (APK) ; \`eas update --auto --non-interactive\` (mise à jour OTA) ; \`eas submit\` (stores). Nécessite EXPO_TOKEN. Projet non lié : \`npx eas-cli@latest init --non-interactive --force\`.
- Backend : Fly.io (\`flyctl launch --no-deploy --copy-config --yes\` puis \`flyctl deploy --remote-only\`, FLY_API_TOKEN), Railway (\`railway up --ci\`, RAILWAY_TOKEN), Render, ou VPS en SSH + Docker.
- Base : Turso (\`turso db create\`, TURSO_API_TOKEN), ou Neon / Supabase pour Postgres.
- Web : \`npx expo export --platform web\` puis Vercel (\`vercel deploy --prod --yes --token $VERCEL_TOKEN\`) ou Netlify.
- Après déploiement : vérifie l'URL publique avec http_request, mets EXPO_PUBLIC_API_URL à jour pour le build de production, note les URLs en mémoire (catégorie deployment).
- Secret manquant : dis lequel ajouter dans Réglages → Secrets et où l'obtenir, puis continue tout ce qui peut l'être.`
  }
}

export const GUIDE_IDS = Object.keys(GUIDES)

/** Corrections « d'ambiance » demandées en langage naturel → changements concrets des tokens */
const VIBES = `# Ajustements d'ambiance (vibe) → tokens, jamais réécrire les écrans
Quand l'utilisateur demande une ambiance, modifie mobile/lib/theme.ts (et seulement les primitives si nécessaire) :
- « plus premium / haut de gamme » : plus d'espace (pas de 4 → 6-8), palette resserrée (1 accent, neutres chauds ou froids), contraste typographique fort (titres plus grands, corps plus léger), ombres très douces, rayons modérés.
- « plus fun / jeune / ludique » : rayons plus ronds, accent saturé + 1 couleur secondaire, icônes remplies, micro-animations de rebond (reanimated, ≤ 250 ms), titres plus gras.
- « plus minimal / épuré » : moins de couleurs (neutres + 1 accent), bordures fines à la place des ombres, plus d'espace, moins de cartes.
- « plus pro / dense / outil » : espacements réduits, tailles de texte resserrées, chiffres tabulaires, listes plutôt que cartes, accent discret.
- « plus chaleureux » : neutres tirant vers le beige, accent orangé ou terre, rayons doux, photos ou illustrations.
- « plus sombre / mode sombre » : surfaces étagées (fond < surface < surface élevée), texte non blanc pur, accent légèrement désaturé.
Après l'ajustement : preview_screenshot (clair et sombre) pour constater le changement, et mets à jour l'entrée design de la mémoire.`

const ANTI_SLOP = `# À éviter (signes d'une interface « générée »)
Grand dégradé en fond, effet verre (glassmorphism), halos lumineux, carte géante arrondie qui contient tout l'écran, emojis à la place d'icônes, bouton bleu par défaut sur fond blanc, piles de cartes identiques, textes de remplissage, écrans de démo du template, 4 couleurs d'accent concurrentes.`

const LOOP = `# Boucle visuelle (à chaque écran ou ajustement visible)
1. Construis la plus petite étape visible (un écran, un état, un composant).
2. Expo doit tourner avec le web (start_process label "mobile", "npx expo start --web", cwd "mobile") ; puis preview_screenshot sur la route concernée.
3. Critique la capture contre la direction : liste 3 problèmes concrets maximum (hiérarchie, espacement, contraste, alignement, texte coupé, état manquant). Lis aussi les erreurs de console renvoyées.
4. Corrige, recapture. 3 tours maximum par écran ; ensuite passe à la suite et note ce qui reste.
5. Avant de conclure : une capture en thème sombre et une à 360 px de large sur les écrans principaux.
Si l'utilisateur joint une maquette ou une capture : reproduis-la fidèlement (mise en page, proportions, hiérarchie, couleurs relevées sur l'image) et compare ta capture à la sienne.`

/** Guide de conception construit selon le projet : nouvelle direction ou itération sur l'existante. */
export function designGuide(ctx: GuideContext): string {
  const hasTheme = ['mobile/lib/theme.ts', 'mobile/src/lib/theme.ts', 'mobile/theme/tokens.ts'].some((p) => fs.existsSync(path.join(ctx.root, p)))
  const parts: string[] = []
  if (ctx.designMemory || hasTheme) {
    parts.push(`# Itération sur la direction existante
${ctx.designMemory ? `Direction enregistrée :\n${ctx.designMemory}\n` : 'Un fichier de tokens existe : lis-le avant toute modification visuelle.\n'}- Reste cohérent avec cette direction ; ne la remplace que si l'utilisateur le demande ou si elle ne fonctionne visiblement pas (dis-le).
- Une nouvelle couleur, taille ou rayon s'ajoute d'abord dans les tokens, puis s'utilise dans les écrans.
- Un nouvel écran réutilise les primitives de components/ ; crée une primitive seulement si le besoin revient deux fois.`)
  } else {
    parts.push(`# Nouvelle direction (déduite du projet, jamais d'un modèle tout fait)
Déduis la direction de l'usage réel : qui utilise l'app, où, à quel moment, avec quelle émotion. Exemples de points de départ (à adapter, pas à copier) : finances → calme, dense, chiffres lisibles ; cuisine → chaleureux, photographique ; enfants → rond, coloré, gros éléments tactiles ; santé → doux, rassurant, lisible ; productivité → sobre, rapide, peu de décor ; sport → énergique, contrasté.
Rédige un BRIEF court (6 à 8 lignes) avant le premier écran :
- Direction : 3 adjectifs + une référence concrète (une app, un magazine, un objet).
- Palette par rôles (fond, surface, texte, texte secondaire, accent, danger, succès) en HEX ; clair, sombre ou les deux.
- Typographie : 1 à 2 polices, échelle (titre, section, corps ≥ 15 px, légende).
- Forme : rayons, ombres ou bordures, densité (pas de 4).
- Navigation et liste des écrans avec leur état vide.
- Signature : UN détail mémorable appliqué partout.
Les contraintes de l'utilisateur (marque, couleurs, maquette) priment. Enregistre le brief avec memory_save (catégorie design), puis :
1. mobile/lib/theme.ts (tokens clair/sombre) ; 2. polices et app.json (icône, splash, userInterfaceStyle automatic) ; 3. primitives (Button, Input, Card, ListItem, EmptyState, Skeleton, ErrorState) ; 4. navigation ; 5. écrans un par un avec la boucle visuelle.`)
  }
  parts.push(`# Règles constantes
- Contenu réaliste du domaine (noms, prix, dates plausibles), microcopy en français, jamais de lorem ipsum.
- Quatre états par écran de données : chargement (skeleton), vide (message + action), erreur (message + réessayer), succès.
- Aucune couleur littérale dans les écrans : un garde-fou refuse l'écriture ; ajoute le token dans theme.ts puis référence-le.
- Zones tactiles ≥ 44 px, contraste AA, accessibilityLabel sur les boutons à icône, réduction de mouvement respectée.`)
  parts.push(LOOP, VIBES, ANTI_SLOP)
  return parts.join('\n\n')
}
