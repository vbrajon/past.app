# Perf journal — galerie photos

Harnais : `bun test www/perf.test.ts` (serveur fs + proxy 40 ms RTT, 1800 photos / 6 ans, année la plus ancienne sans vignettes). Chaque run appende ses chiffres ici. Timings en ms depuis le début de navigation ; `probe(ms)` = borne basse de fiabilité (instrumentation posée après l'open).

## 2026-08-30 — diagnostic prod (drive.past.app, session réelle)

Boot → /photos : `/creds` 288+145, `/store` 434+62, `.index` (315 Ko gzip) 558+244, **`/ls` journal 143 Ko** 814+306, grille ≈ 1.15 s, vignettes 1.28 s → ≈ 2.5-3 s (17 visibles). `/sign` moyen **110 ms**, GET vignette moyen 124 ms — soit ~2 RTT par vignette.

Seek → 2013 : **20.1 s** pour stabiliser l'écran. 101 `/sign`, 64 GET vignettes, **46 × 404 `/o/t/…`** (vignettes jamais générées pour les photos ingérées), fallback = **33 originaux téléchargés, 67.2 Mo** décryptés/décodés/re-réduits côté client.

Causes classées :
1. Vignettes absentes en masse (ingest) → 404 + fallback original ~2 Mo/photo.
2. 2 RTT par objet (`GET /sign` puis GET blob), concurrence 3.
3. Aucun cache local : chaque session repaie tout.
4. Bug tuile blanche : re-render d'un mois pendant un chargement → `p.url` posé mais jamais appliqué au nouvel `<img>`, et jamais re-tenté (`enqueueThumb` sort si `p.url`).
5. `/ls` du journal complet (143 Ko, non purgé) au boot **et toutes les 15 s** (tick sync).

Remèdes retenus : batch `/sign` (POST, coalescing client) · cache vignettes déchiffrées (Cache API, namespacé par empreinte MK, doctrine = cache jetable comme `.index` local) · concurrence 3→8 + `decoding=async` · fix tuile blanche · `after=` sur `/ls` (delta journal sans listing complet) · backfill idle des vignettes manquantes (un `ls /t`, diff, régénération en fond) · pré-paint depuis le cache index au boot.

## Runs harnais

### 2026-08-30 13:17 — 6d4c47a **baseline** (1800 photos, 40ms RTT, 2019 sans vignettes)

| scénario | 404 | probe(ms) | grid(ms) | first-thumb(ms) | visible-full(ms) | signs | get-t | get-orig |
|---|---|---|---|---|---|---|---|---|
| cold | 0 | 294 | 402 | 595 | 1094 | 30 | 30 | 0 |
| seek | 30 | — | — | — | 1839 | 105 | 45 | 30 |
| warm | 0 | 292 | 394 | — | 1093 | 30 | 30 | 0 |

### 2026-08-30 13:19 — 6d4c47a **+ optimisations** (1800 photos, 40ms RTT, 2019 sans vignettes)

| scénario | 404 | probe(ms) | grid(ms) | first-thumb(ms) | visible-full(ms) | signs | get-t | get-orig |
|---|---|---|---|---|---|---|---|---|
| cold | 0 | 293 | 394 | 594 | 795 | 18 | 30 | 0 |
| seek | 30 | — | — | — | 1165 | 84 | 45 | 30 |
| warm | 0 | 286 | 387 | — | 387 | 0 | 0 | 0 |

Optimisations appliquées : `POST /sign` batch + coalescing client (fallback GET par item si vieux serveur) · cache Cache API des vignettes déchiffrées, namespacé MK, purge des autres empreintes au boot · concurrence vignettes 3→8, `decoding=async` · fix tuile blanche (ré-application de `p.url` dans `sweep`) · `after=` sur `/ls` (delta journal ~vide au lieu de 143 Ko/15 s) · pré-paint depuis le cache index versionné · backfill idle des vignettes manquantes (kick 5 s après l'ouverture de Photos, 1 à la fois, stop si onglet caché).

Lecture : cold 1094→795 ms ; seek 1839→1165 ms, borné par les 30 originaux 150 Ko — en prod (originaux ~2 Mo) c'est le backfill qui résorbe ; warm 1093→**387 ms** et **0 requête** vignette. `cross.test.ts` B (XCUITest création passkey) échoue à l'identique sur l'arbre vierge — environnemental, pas lié.

### 2026-08-30 13:44 — 6d4c47a **+ progressif (blur-up)** (1800 photos, 40ms RTT, 2019 sans vignettes)

| scénario | 404 | probe(ms) | grid(ms) | blur(ms) | first-thumb(ms) | visible-full(ms) | signs | get-t | get-orig |
|---|---|---|---|---|---|---|---|---|---|
| cold | 0 | 256 | 299 | 366 | 515 | 757 | 13 | 30 | 0 |
| seek | 30 | — | — | — | — | 1230 | 89 | 45 | 30 |
| warm | 0 | 255 | 95 | 95 | 179 | 356 | 0 | 0 | 0 |

Couche progressive : placeholder ≤8px RGB packé (`ph`, ~70 chars b64) porté par l'entrée d'index — toute la bibliothèque de flous arrive avec `.index`, **zéro requête** ; rendu `<img class="blur">` (blur 10px) sous la vignette, crossfade 180 ms au décodage (captures `flow/perf-blur.png` / `perf-loaded.png`). Nouvel op journal `{op:"meta", m:{id:patch}}` (merge batché — servira aussi likes/tags) ; upload/backup génèrent désormais vignette 384px q0.7 (~poids grille Google, ~3× plus léger que 512 q0.8) **et** `ph` à la source ; les 512 existantes restent servies telles quelles. Marks `performance.mark` (`boot:cache-paint`, `photos:grid`, `photos:first-thumb`) = timings exacts. Débloquant le <100 ms : `/health` et `isUVPAA()` sortis du chemin critique (top-level awaits), `modulepreload` des modules, restore optimiste sur le web (validation en fond, 401 → lock).

**Limite théorique.** Warm (visite répétée) : HTML (1 RTT, `no-cache` revalidé) ∥ JS revalidé (1 RTT, préchargé) + parse/pré-paint ~25 ms → **≈ 2 RTT + 25 ms** ; mesuré 95 ms à 40 ms RTT, données photos 0 requête. En prod les assets sortent du edge Cloudflare (RTT asset ~10-30 ms) → grille floue attendue **~50-90 ms**, objectif <100 ms tenu. Pour descendre à ~30 ms : service worker (assets sans réseau) — seule marche restante. Cold (première visite) : incompressible ≈ RTT(auth) + RTT(.index, ~300 Ko) + décodage : ~300 ms à 40 ms RTT, ~600-800 ms en prod ; le flou paint dès `.index`, les vignettes suivent en streaming.

### 2026-08-30 14:02 — 6d4c47a **+ backfill ph 2e passe** (1800 photos, 40ms RTT, 2019 sans vignettes)

Nota : le harnais partage le singleton `drive` — `perf.test.ts` doit tourner dans sa propre invocation `bun test`, pas combiné à `flow.test.ts`.

| scénario | 404 | probe(ms) | grid(ms) | blur(ms) | first-thumb(ms) | visible-full(ms) | signs | get-t | get-orig |
|---|---|---|---|---|---|---|---|---|---|
| cold | 0 | 304 | 363 | 417 | 567 | 812 | 16 | 30 | 0 |
| seek | 30 | — | — | — | — | 1247 | 80 | 45 | 30 |
| warm | 0 | 295 | 138 | 138 | 273 | 396 | 0 | 0 | 0 |

## 2026-08-30 — déploiement prod + régénération (drive.past.app)

Déployé (worker + assets, version 15288723). Vérifié via recovery code, vraies photos (9139 entrées, 7952 images) :
- `POST /sign` batch actif ; état du store : **6643/7952 images sans vignette** (ingest), 1309 vignettes existantes dont 1301 sans `ph`.
- Régénération lancée in-page (concurrence 4 — le DO sérialise, inutile au-delà) : passe 1 `ph` depuis vignettes existantes **1300/1301 en ~2 min** (1 HEIC fail) ; passe 2 vignettes 384q0.7 + `ph` depuis originaux ~1.3/s (~85 min pour 6643, poursuivie en fond ; le backfill in-app converge le reliquat au fil des sessions).
- Rendu vérifié session neuve : 30/32 tuiles avec blur-up, crossfade OK (screenshot /tmp/prod-blur.png).
- Warm reload prod : `boot:cache-paint` = grille+flous **419 ms**, premières vignettes 532 ms, **0 requête réseau vignette** (18/18 visibles depuis Cache API). Écart vs 95 ms harnais = DNS+TLS connexion neuve (~150 ms) + JSON.parse de 9139 entrées ; le <100 ms prod passe par le service worker (cf. limite théorique).
- Les ~125 records `meta` déclenchent la compaction au boot (delta ≥ 50) → les `ph` entrent dans `.index` : cold boots futurs peignent flou dès l'index.

**Régénération complète (même jour).** Boucle in-page (concurrence 4, chunks de 900 avec reload — un renderer a fini OOM après ~5000 décodages, les écritures sont durables donc reprise triviale par diff `ls /t`). Résultat audité après replay+compaction : **7971/7971 images avec vignette et `ph`** (0 manquante ; échecs transitoires retentés par recalcul du diff à chaque chunk). Contre-épreuve du scénario initial (seek année ancienne) : 15/15 vignettes visibles, 62 GET vignettes, **0 original, 0 404**, 3,6 Mo — contre 46×404, 33 originaux, 67 Mo et 20 s au diagnostic. Le journal porte ~170 records `meta` batchés, absorbés par compaction (`delta` retombé à 17).

### 2026-08-30 19:00 — 6d4c47a (1800 photos, 40ms RTT, 2019 sans vignettes)

| scénario | 404 | probe(ms) | grid(ms) | blur(ms) | first-thumb(ms) | visible-full(ms) | signs | get-t | get-orig |
|---|---|---|---|---|---|---|---|---|---|
| cold | 0 | 299 | 353 | 400 | 552 | 800 | 14 | 30 | 0 |
| seek | 30 | — | — | — | — | 1071 | 84 | 45 | 30 |
| warm | 0 | 289 | 133 | 133 | 223 | 390 | 0 | 0 | 0 |
