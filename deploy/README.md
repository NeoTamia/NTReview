# Déployer NTReview sur un PC Linux

Le dashboard écoute sur `127.0.0.1:8788`. Le webhook écoute sur `127.0.0.1:8787`.
Caddy transmet uniquement les requêtes `POST /webhook` reçues en HTTPS.
Les services tournent sous le compte de l’utilisateur connecté à Mistral Vibe.
Le mode dry-run laisse les résultats sur le PC.

## 1. Préparer le compte et les dossiers

Utiliser un compte Linux avec une session systemd utilisateur active, Bun ≥ 1.2
et `vibe-acp` dans le PATH. Pour recevoir les événements GitHub, prévoir Caddy,
un domaine qui pointe vers la machine et un accès HTTPS entrant.

```sh
cd ~/Dev/NeoTamia/NTReview
bun install --frozen-lockfile
bun run check
bun test
install -d -m 700 .ntreview .ntreview/dashboard
bun run handshake
```

Le dernier contrôle vérifie la connexion ACP et le modèle sans envoyer de prompt.
La session Vibe et le trousseau doivent rester accessibles au service. Si le PC
se met en veille, le webhook devient indisponible.

## 2. Essayer le dashboard sans identifiants GitHub

```sh
# Facultatif, si le lot historique existe sur cette machine
bun src/cli.ts import --from .ntreview/selective-20261221

# Le cache GitHub est aussi détecté automatiquement toutes les 30 secondes
bun --no-env-file src/cli.ts dashboard
```

Ouvrir [le dashboard](http://127.0.0.1:8788) puis arrêter le processus avec
Ctrl+C avant de lancer son service. Pour un accès distant, utiliser
`ssh -N -L 8788:127.0.0.1:8788 user@hote` sur le poste client.
**Ne pas exposer le dashboard sur Internet.** La consultation ne demande aucune
authentification. Seules les actions sur la file sont protégées.

L’import conserve les originaux et déduplique les rapports par source, dépôt,
PR, révisions et mode. Les copies et les annotations restent dans
`.ntreview/dashboard`. Les fichiers `*.timing.json` donnent la durée des
nouvelles reviews. Le nombre de tokens reste indisponible si le rapport
n’est pas accompagné de mesures de consommation.

## 3. Configurer la GitHub App en lecture seule

Installer l’application sur les dépôts choisis. Accorder **Contents** et
**Pull requests** en lecture et souscrire à `pull_request`. Pour autoriser
`/review deep`, ajouter **Issues** en lecture et souscrire à `issue_comment`.
Choisir le format JSON et l’URL `https://votre-domaine.example/webhook`.
Configurer un secret partagé pour la signature HMAC et générer la clé privée de l’application.

```sh
test -e .env || install -m 600 deploy/env.example .env
chmod 600 .env
# Adapter le chemin source à la clé téléchargée
install -m 600 /chemin/vers/la-cle.pem .ntreview/github-app.pem
```

Renseigner `NTREVIEW_WEBHOOK_SECRET` et `NTREVIEW_GITHUB_APP_ID` dans `.env`.
Vérifier `NTREVIEW_GITHUB_PRIVATE_KEY_PATH`. Les chemins sont relatifs au dossier du
projet. Laisser **`NTREVIEW_PUBLISH=0`**. La publication nécessite à la fois
`NTREVIEW_PUBLISH=1`, la liste `NTREVIEW_PUBLISH_REPOS` des dépôts qui publient
(ou `*`) et le droit d’écriture sur **Pull requests**.

Tester avec `bun run serve`. Dans un autre terminal, vérifier
`curl -fsS http://127.0.0.1:8787/health`, puis arrêter le processus avec Ctrl+C.

## 4. Installer les services systemd utilisateur

Si le projet est ailleurs que dans `~/Dev/NeoTamia/NTReview`, adapter
`WorkingDirectory`, `ReadWritePaths` et `EnvironmentFile` dans les unités copiées.

```sh
install -d ~/.config/systemd/user
install -m 644 deploy/ntreview-*.service ~/.config/systemd/user/
systemd-analyze --user verify ~/.config/systemd/user/ntreview-*.service
systemctl --user daemon-reload
systemctl --user enable --now ntreview-dashboard ntreview-webhook
systemctl --user status ntreview-dashboard ntreview-webhook
```

Le webhook lit `.env` et peut écrire dans `.ntreview` et `~/.vibe`.
Le dashboard ignore `.env` pour éviter de charger les secrets GitHub.
Il peut écrire dans `.ntreview/dashboard`. Il lit les limites effectives et le
dernier relevé Vibe dans `usage.db`. Le webhook enregistre les limites au
démarrage. Pour actualiser le relevé sans lancer de review, utiliser `bun run budget`
sous le même compte. Voir le [fonctionnement des quotas](../README.md#suivi-du-forfait-vibe-et-limites-locales).
Si le cache du webhook ou le chemin de la base change,
aligner les chemins avec `systemctl --user edit ntreview-dashboard` et redémarrer
le service. Exemple de configuration pour les valeurs par défaut

```ini
[Service]
Environment=NTREVIEW_DASHBOARD_PORT=8788
Environment=NTREVIEW_DASHBOARD_GITHUB_CACHE=.ntreview/cache
Environment=NTREVIEW_USAGE_PATH=.ntreview/cache/usage.db
```

### Administrer la file depuis le dashboard

La vue « File » du dashboard lit `.ntreview/cache/queue.db` en lecture seule.
Les demandes d’annulation et de relance sont écrites dans
`.ntreview/dashboard/queue-admin.db`, le seul dossier modifiable par ce service.
Le webhook les applique, car il peut écrire dans tout `.ntreview`. Aucun droit
supplémentaire n’est nécessaire. Le webhook doit avoir redémarré avec cette
version pour traiter les demandes et pour passer `queue.db` en journal `DELETE`
lisible sans écriture. Sinon, la vue indique que la file est indisponible et
les demandes expirent après 10 minutes. Pendant la conversion depuis WAL, un
lecteur encore ouvert peut provoquer `SQLITE_BUSY` ; systemd relance le service
lorsque ce lecteur se ferme.

Les actions sont autorisées par défaut depuis la machine elle-même. Pour les
autoriser depuis l’adresse HTTPS Tailscale, créer un secret dédié puis
déclarer **son chemin** dans l’unité, jamais sa valeur.

```sh
install -d -m 700 ~/.config/ntreview
(umask 077 && openssl rand -hex 32 > ~/.config/ntreview/dashboard-admin.token)
systemctl --user edit ntreview-dashboard
# [Service]
# Environment=NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE=%h/.config/ntreview/dashboard-admin.token
systemctl --user restart ntreview-dashboard
```

Le dashboard refuse de démarrer si ce fichier est lisible par le groupe ou
les autres utilisateurs. La saisie du secret est refusée en HTTP sur le réseau
local. Ce réseau reste donc en lecture seule. `NTREVIEW_DASHBOARD_ADMIN=off`
désactive toutes les actions.

### Garde-fou du forfait et configuration par dépôt

Le garde-fou du forfait se règle dans `.env` avec `NTREVIEW_PLAN_*` (voir
[env.example](env.example)) puis `systemctl --user restart ntreview-webhook`.
`NTREVIEW_JOB_TIMEOUT_MINUTES` borne la durée d’un job, 90 minutes par défaut.
Laisser les plafonds `NTREVIEW_QUOTA_*` désactivés : seul le garde-fou du forfait
est prêt pour l’exploitation. Garder `NTREVIEW_PUBLISH=0` tant que les
[réserves sur la publication](../README.md#avant-dactiver-la-publication) ne sont
pas levées.
Un job arrêté pour cette raison ou par la limite d’une session n’est pas relancé
automatiquement : utiliser « Relancer » dans la vue « File » du dashboard.
Le modèle active les valeurs conseillées : 30 % du forfait en réserve, plus de
passe DeepSeek à partir de 60 % consommés et pause sans relevé récent. Un `.env`
créé auparavant ne change pas tout seul : y recopier ces quatre lignes. Sans
seuil défini, le garde-fou reste désactivé. Le webhook enregistre sa
politique dans `usage.db` et le dashboard l’affiche.

Chaque dépôt peut fournir un `.ntreview.yml` sur sa branche de base.
Voir [l’exemple](ntreview.example.yml) et la
[documentation](../README.md#configuration-par-dépôt-ntreviewyml).
`NTREVIEW_ALLOWED_MODELS` restreint les modèles que ces fichiers peuvent choisir.

## 5. Exposer le webhook avec Nook + Cloudflare

Après avoir renseigné `.env` avec les identifiants de la GitHub App et conservé
`NTREVIEW_PUBLISH=0`, lancer depuis le dossier du projet :

```sh
nook run --name ntreview-webhook --tunnel cloudflare --no-lan --no-tailscale -- bun src/cli.ts serve --port '{port}'
```

Le tunnel est **public**. Nook affiche l’URL à déclarer dans GitHub et la transmet
dans `NOOK_TUNNEL_URL`. Dans ce mode, `GET /health` est désactivé : seul
`POST /webhook` reste accessible, les autres routes répondent 404. Le dashboard
Nook existant est un processus séparé et n’est pas exposé par ce tunnel.
Vérifier dans les logs `publish=off, dry-run` avant la première livraison.

Pour arrêter le webhook et retirer le tunnel :

```sh
nook stop ntreview-webhook.localhost
```

Cette commande reste au premier plan : le webhook et le tunnel s’arrêtent avec
le terminal ou la session qui l’a lancée. Pour un essai qui dure, utiliser les
services systemd ou la [variante Docker Compose](#variante-docker-compose-avec-nook).

## 6. Raccorder Caddy et vérifier le routage

Intégrer le bloc de [Caddyfile](Caddyfile) dans la configuration existante en
remplaçant `review.example.com` par le domaine choisi. Conserver les autres sites.

```sh
sudoedit /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl -fsS http://127.0.0.1:8788/api/stats
curl -fsS http://127.0.0.1:8787/health

# Ces quatre requêtes GET doivent toutes renvoyer 404
for path in / /api/reviews /health /webhook; do
  curl -sS -o /dev/null -w "%{http_code}\n" "https://votre-domaine.example$path"
done
journalctl --user -u ntreview-dashboard -u ntreview-webhook -f
```

Vérifier la livraison signée dans GitHub, puis contrôler le rapport de la
première PR dans le dashboard après actualisation. En dry-run, aucun commentaire
ne doit apparaître sur GitHub.

## Variante Docker Compose avec Nook

Le [Dockerfile](../Dockerfile) construit une seule image avec Bun, Git et
Mistral Vibe. [compose.yaml](../compose.yaml) lance le webhook et le dashboard
avec `restart: unless-stopped`, système de fichiers en lecture seule et aucune
capacité Linux. Nook publie le dashboard sur `https://dashboard.ntreview.localhost`.
Le webhook n’a aucun port sur l’hôte. Il ne reçoit GitHub qu’à travers le
profil `tunnel`.

**Ne jamais lancer en même temps les services systemd et Compose** : ils
partagent `.ntreview` et la même file.

### Préparer les dossiers et la clé Vibe

```sh
install -d -m 700 .ntreview .ntreview/vibe .ntreview/dashboard .ntreview/cloudflared
```

Les montages appartiennent à l’utilisateur 1000. Si `id -u` donne une autre
valeur, définir `NTREVIEW_UID` et `NTREVIEW_GID` dans `.env`. Sans ces dossiers,
Docker les crée au nom de root et les services ne peuvent plus écrire.

Le conteneur n’a pas accès au trousseau de la session. Vibe lit alors sa clé
dans `~/.vibe/.env`, monté depuis `.ntreview/vibe`. Pour l’enregistrer avec la
commande interactive de Vibe :

```sh
docker compose build webhook
docker run --rm -it -v "$PWD/.ntreview/vibe:/home/bun/.vibe" \
  --entrypoint vibe ntreview:local --setup
```

Le fichier `.ntreview/vibe/.env` doit rester en `0600`. Seul le webhook le
monte. NTReview continue de retirer `MISTRAL_API_KEY` de l’environnement transmis
à `vibe-acp` : c’est Vibe lui-même qui lit ce fichier. Vérifier ensuite la
connexion sans envoyer de prompt :

```sh
bun run compose:up -- webhook
docker compose exec webhook bun scripts/acp-handshake.ts
```

### Lancer, consulter et arrêter

```sh
bun run compose:up       # nook compose -p ntreview --no-worktree up -d --build
bun run compose:logs
bun run compose:down     # retire conteneurs et route, garde volumes et images
```

Le nom de projet `ntreview` et `--no-worktree` donnent un nom d’hôte fixe. Il
doit correspondre à `NOOK_URL` dans `compose.yaml`, sinon le dashboard répond
403. Pour un autre nom, définir `NTREVIEW_DASHBOARD_URL` dans `.env`.

Le dashboard ne reçoit ni `.env`, ni la clé GitHub, ni `~/.vibe`. Il monte le
cache en lecture seule. Derrière Docker, aucune requête n’arrive en loopback :
le mode `local` laisse donc la file en lecture seule et masque le détail des
échecs, réservé aux administrateurs. Pour lire ce détail, annuler ou relancer
des jobs depuis le dashboard, placer un secret dédié dans
`.ntreview/dashboard/admin.token` en `0600`, puis ajouter à `.env` :

```sh
NTREVIEW_DASHBOARD_ADMIN=token
NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE=.ntreview/dashboard/admin.token
```

Après `bun run compose:up`, se connecter avec ce secret dans la vue « File »
(par `https://dashboard.ntreview.localhost`, en HTTPS) : la session
administrateur de 30 minutes affiche aussi « Détail du dernier échec ».

Seul le dashboard écoute sur toutes les interfaces du conteneur, et seulement
avec `NTREVIEW_CONTAINER=1`, défini par l’image. Le port publié sur l’hôte
reste limité à `127.0.0.1`.

### Tunnel Cloudflare permanent

Le profil `tunnel` ajoute `cloudflared`, relancé automatiquement comme les
autres services. Il transmet uniquement `POST /webhook`. `/health` et les autres
chemins renvoient 404. Créer le tunnel une fois sur l’hôte, avec
`~/.cloudflared/cert.pem` :

```sh
cloudflared tunnel create ntreview
install -m 600 ~/.cloudflared/<UUID>.json .ntreview/cloudflared/credentials.json
install -m 600 deploy/cloudflared.example.yml .ntreview/cloudflared/config.yml
# Remplacer <TUNNEL-UUID> et le nom d’hôte dans config.yml
cloudflared tunnel route dns ntreview ntreview-webhook.example.com
nook compose -p ntreview --no-worktree --profile tunnel up -d --build
```

Si le nom d’hôte pointe déjà vers un autre tunnel, par exemple celui de
`nook run --tunnel`, `route dns` refuse de le remplacer. Supprimer d’abord
l’ancien enregistrement dans Cloudflare ou ajouter `--overwrite-dns`.

## Arrêter les services

```sh
systemctl --user disable --now ntreview-dashboard ntreview-webhook
# ou, pour la variante Compose
bun run compose:down
```

Retirer également le bloc du domaine de Caddy et valider avant de recharger.
Les données locales sont conservées.
