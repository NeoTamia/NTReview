# NTReview

NTReview relit une pull request ou deux révisions Git locales. Mistral 5 Flash cherche les régressions. Si la première analyse ne signale rien, DeepSeek V4.1 Flash examine indépendamment la même révision. GLM 5.3 vérifie ensuite chaque alerte dans une session séparée. Seules les alertes confirmées sur des lignes ajoutées figurent dans `findings`.

## Démarrage local

Il faut Git, Bun ≥ 1.2 et une session Mistral Vibe connectée à l’abonnement avec `vibe-acp` dans le `PATH`. Sous Linux, le processus doit pouvoir accéder au trousseau de sa session si Vibe y conserve ses identifiants.

```sh
bun install --frozen-lockfile
bun run check
bun test
bun run handshake
```

Le contrôle ACP vérifie la création de session et le modèle sélectionné sans envoyer de prompt. La commande suivante utilise le quota du compte Vibe connecté. Remplacez le chemin et les révisions selon le dépôt à examiner.

```sh
bun run review --repo /chemin/vers/repo --base HEAD~1 --head HEAD \
  --goal "Préserver la capacité maximale du groupe" --out /tmp/rapport-ntreview.json
```

La CLI compare directement les deux révisions. Pour reproduire la comparaison d’une PR depuis le dossier NTReview, utilisez leur ancêtre commun.

```sh
repo=/chemin/vers/repo
base=$(git -C "$repo" merge-base origin/main HEAD) &&
  bun run review --repo "$repo" --base "$base" --head HEAD
```

Le rapport JSON est envoyé sur la sortie standard ou dans le fichier indiqué par `--out`. Le résumé va sur la sortie d’erreur. Le code de sortie vaut 0 pour une analyse terminée, même avec des alertes, 1 pour un échec et 2 pour des arguments invalides. Consultez `status` avant d’interpréter `findings`. Une erreur de vérification invalide le lot entier.

| Option | Valeur par défaut |
| --- | --- |
| `--model` | `mistral-5-0-flash` |
| `--verify-model` | `zai-glm-5-3` |
| `--review-timeout` | 360 000 ms par passe |
| `--verify-timeout` | 240 000 ms par alerte |
| `--max-findings` | 5 alertes à vérifier |

Les autres modèles autorisés sont `deepseek-v4-1-flash-1017`, `zai-glm-5-3-flash`, `mistral-5-0-nano` et `mistral-large-4-0`. La disponibilité dépend du compte. NTReview utilise uniquement Vibe ACP. Il ne transmet pas la variable `MISTRAL_API_KEY` et ne bascule vers aucune autre API. Vibe gère lui-même l’authentification et la facturation. Vérifiez le compte actif avant un déploiement.

## Interpréter le rapport

- `review.passes` indique pour chaque analyse terminée le modèle, le nombre de consultations et les propositions reçues. DeepSeek reçoit les mêmes éléments dans un répertoire neuf et n’a pas accès à la réponse précédente. Si DeepSeek est déjà le premier modèle, une seule passe a lieu. Une erreur ou une soumission invalide ne déclenche pas la seconde passe. Les rejets de GLM non plus.
- `review.tests` donne les fichiers, lignes et noms des tests fournis avec le diff. La sélection tient compte des noms, des appels et des messages de diagnostic communs aux tests. Elle prend notamment en charge les méthodes annotées JUnit et Kotlin, ainsi que les tests Rust intégrés aux modules. Les extraits proviennent exclusivement de la révision analysée. Pour un champ booléen inversé entre deux lignes adjacentes du diff, NTReview joint jusqu’à huit conditions susceptibles de le lire, sur trois champs au maximum. Ce rapprochement textuel peut inclure des homonymes. Le modèle doit vérifier que le code est accessible.
- `verification.verdicts` conserve le fichier, la ligne, le verdict et la justification de GLM pour chaque proposition examinée. Retrouvez la proposition dans `review.candidates` par fichier et ligne. Les verdicts déjà reçus restent disponibles pour le diagnostic même si une vérification ultérieure échoue.
- `confirm` alimente `findings` pour les régressions confirmées. `compatibility` alimente `compatibilityRisks` pour les changements observables dont le périmètre de prise en charge reste incertain. `reject` conserve uniquement la décision et sa justification. Seul `findings` peut déclencher une publication GitHub avec un rapport réussi.

Chaque passe dispose de son propre budget. Une analyse sans alerte peut donc mobiliser deux sessions de review et jusqu’à 40 consultations. La limite `--max-findings` concerne le nombre de propositions envoyées à GLM pour toute la PR.

## GitHub App

1. Créez une GitHub App avec lecture de **Contents** et de **Pull requests**. Accordez l’écriture sur **Pull requests** uniquement pour publier des commentaires.
2. Choisissez le format JSON, souscrivez à **Pull request**, définissez un secret et dirigez le webhook HTTPS vers `POST /webhook`. Installez l’app sur les dépôts souhaités.
3. Démarrez une instance avec `bun run serve` sous le compte qui dispose de la session Vibe. Exposez le serveur derrière un proxy HTTPS. Le point de contrôle est `GET /health`.

| Variable | Rôle |
| --- | --- |
| `NTREVIEW_WEBHOOK_SECRET` | Secret partagé du webhook, obligatoire |
| `NTREVIEW_GITHUB_APP_ID` | Identifiant de l’application, obligatoire |
| `NTREVIEW_GITHUB_PRIVATE_KEY_PATH` | Chemin du fichier PEM, ou contenu dans `NTREVIEW_GITHUB_PRIVATE_KEY` |
| `NTREVIEW_HOST` et `NTREVIEW_PORT` | Écoute sur `127.0.0.1:8787` par défaut |
| `NTREVIEW_CACHE_DIR` | Dépôts Git nus et rapports locaux dans `./.ntreview/cache` par défaut |
| `NTREVIEW_STATE_PATH` | Suivi des analyses dans `./.ntreview/reviewed.json` par défaut |
| `NTREVIEW_MODEL` et `NTREVIEW_VERIFY_MODEL` | Mêmes modèles par défaut que la CLI |
| `NTREVIEW_PUBLISH` | Seule la valeur `1` active la publication |

**Par défaut, aucun commentaire n’est publié.** Le rapport est enregistré localement, même si la publication est activée, dans `<cache>/reports/<organisation>/<dépôt>/<numéro>-<sha>.json`. Après avoir activé la publication, une nouvelle livraison du même événement peut publier les résultats. Les commentaires sont regroupés dans une seule review de type `COMMENT`, sans approbation ni blocage de la PR.

Le serveur vérifie la signature HMAC-SHA256 et accepte les actions `opened`, `synchronize` et `ready_for_review`. Il relit la PR via Octokit avant et après l’analyse, ignore les brouillons, les PR fermées et les révisions périmées, puis mémorise les analyses réussies. Le jeton d’installation sert à lire les références GitHub, y compris pour les dépôts privés. Git ne le stocke pas dans l’URL du dépôt. Le diff commence à l’ancêtre commun des deux branches.

## Fonctionnement et limites

- NTReview lit les objets Git sans checkout ni exécution des tests du projet. Les modèles reçoivent le diff et des extraits de tests sélectionnés par heuristique. L’outil MCP de consultation travaille sur une copie en lecture seule de la révision examinée. Chaque session dispose de 20 consultations et de 60 000 caractères au total.
- Le [skill de review](skills/review/SKILL.md) traite le code comme une donnée non fiable. Le modèle compare les mêmes entrées avant et après le changement, y compris les cas limites. Il soumet chaque alerte avec un exemple et une correction ou indique explicitement qu’il n’en a trouvé aucune. Un second avis reste une évaluation par modèle.
- Au-delà de 400 000 caractères de diff, l’analyse échoue. La copie de travail est limitée à 200 000 octets par fichier, 8 Mo et 3 000 fichiers. Le rapport liste les fichiers ignorés. Une suppression pure ne fournit aucune ligne ajoutée à commenter.
- Les extraits consultés sont envoyés à Vibe. Protégez le compte de service, les journaux Vibe, les dépôts en cache et les rapports. Les répertoires temporaires sont supprimés après la review. L’isolation du contexte ne constitue pas un bac à sable système.
- Un seul processus traite les événements en série après avoir répondu HTTP 202. La file en mémoire est perdue au redémarrage. Relivrez les événements interrompus si nécessaire. Une coupure entre publication et écriture de l’état peut causer un doublon.
- [ReviewProvider](src/provider.ts) permet de changer de fournisseur. Les tests hors ligne utilisent des dépôts Git temporaires, un serveur MCP réel, de faux modèles et un client GitHub simulé. Ils n’envoient aucun commentaire.
