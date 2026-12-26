# NTReview

NTReview relit une pull request ou deux révisions Git locales. Mistral 5 Flash cherche les régressions. DeepSeek V4.1 Flash donne un second avis indépendant sur les changements importants sans alerte ou sur demande. GLM 5.3 vérifie ensuite chaque alerte dans une session séparée. Seules les alertes confirmées sur des lignes ajoutées figurent dans `findings`.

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
| `--deep` | Désactivé. Force une seconde passe DeepSeek après une première analyse valide |
| `--verify-model` | `zai-glm-5-3` |
| `--review-timeout` | Délai fixe par session si précisé. Par défaut, 360 000 ms d’inactivité et 600 000 ms au total |
| `--verify-timeout` | 240 000 ms par alerte |
| `--max-findings` | 5 alertes à vérifier |

Les autres modèles autorisés sont `deepseek-v4-1-flash-1017`, `zai-glm-5-3-flash`, `mistral-5-0-nano` et `mistral-large-4-0`. La disponibilité dépend du compte. NTReview utilise uniquement Vibe ACP. Il ne transmet pas la variable `MISTRAL_API_KEY` et ne bascule vers aucune autre API. Vibe gère lui-même l’authentification et la facturation. Vérifiez le compte actif avant un déploiement.

## Quand DeepSeek intervient

En mode automatique, une première passe valide et vide déclenche DeepSeek à partir de **300 lignes ajoutées et supprimées au total**. Un remplacement compte pour deux lignes. Ce seuil est une heuristique de taille. Le calcul exclut les fichiers de tests reconnus, les répertoires `doc/` et `docs/`, les fichiers Markdown, reStructuredText et AsciiDoc, les [fichiers de verrouillage](#diffs-volumineux). Une PR qui ne modifie que de la documentation, en dehors des tests et des fichiers de verrouillage, est mesurée sur cette documentation. Les tests intégrés à un fichier source restent comptés. Ces exclusions ne réduisent pas le diff fourni aux modèles. Un dépôt peut changer ce seuil avec `deepseek.threshold` dans son [`.ntreview.yml`](#configuration-par-dépôt-ntreviewyml).

Pour demander les deux avis indépendamment de la taille et des premières alertes, ajoutez `--deep` à la commande locale ou envoyez `/review deep` sur GitHub. Les propositions visant la même ligne du même fichier sont regroupées avant la vérification. La première est conservée. Le plafond de vérification reste commun aux deux passes.

## Interpréter le rapport

- `review.routing` indique si le mode approfondi a été demandé (`deep`), la taille retenue (`changedLines`) et la raison d’une deuxième passe (`secondPass` vaut `manual`, `complex` ou `null` en son absence).
- `review.passes` indique pour chaque analyse terminée le modèle, le nombre de consultations et les propositions reçues. DeepSeek reçoit les mêmes éléments dans un répertoire neuf et n’a pas accès à la réponse précédente. Si DeepSeek est déjà le premier modèle, une seule passe a lieu. Une erreur, ou une réponse sans proposition valide dont au moins une est mal formée, interrompt la review. Une proposition bien formée qui vise une ligne non ajoutée, dans un fichier seulement renommé par exemple, est notée dans `review.invalid`, avec son fichier, sa ligne et une version raccourcie du problème et de la suggestion : la session compte alors comme n’ayant rien trouvé. Le dashboard affiche ce nombre dans la liste et ces propositions dans le détail de la review, pour qu’une analyse qui n’ancre aucune proposition ne passe pas pour une review propre. Un `./` en tête du chemin est retiré, les autres préfixes ou anciens noms restent invalides. Un rejet de GLM ne relance aucune analyse.
- `review.tests` donne les fichiers, lignes et noms des tests fournis avec le diff. La sélection tient compte des noms, des appels et des messages de diagnostic communs aux tests. Elle prend notamment en charge les méthodes annotées JUnit et Kotlin, ainsi que les tests Rust intégrés aux modules. Les extraits proviennent exclusivement de la révision analysée. Pour un champ booléen inversé entre deux lignes adjacentes du diff, NTReview joint jusqu’à huit conditions susceptibles de le lire, sur trois champs au maximum. Ce rapprochement textuel peut inclure des homonymes. Le modèle doit vérifier que le code est accessible.
- `verification.verdicts` conserve le fichier, la ligne, le verdict et la justification de GLM pour chaque proposition examinée. Retrouvez la proposition dans `review.candidates` par fichier et ligne. Les verdicts déjà reçus restent disponibles pour le diagnostic même si une vérification ultérieure échoue.
- En cas d’échec, `error` décrit la cause, `errorCode` donne sa classe stable, lue par la file (voir [les catégories d’erreur](#catégories-derreur-et-détail-du-dernier-échec)), et `errorCause` le nom et le code de l’erreur d’origine, jamais son message.
- `confirm` alimente `findings` pour les régressions confirmées. `compatibility` alimente `compatibilityRisks` pour les changements observables dont le périmètre de prise en charge reste incertain. `reject` conserve uniquement la décision et sa justification. Seul `findings` peut déclencher des commentaires en ligne avec un rapport réussi. Sans alerte, une [review courte](#review-sans-problème-confirmé) peut être publiée.

Chaque passe dispose de son propre budget. Une analyse approfondie peut donc mobiliser deux sessions de review et jusqu’à 40 consultations. La limite `--max-findings` concerne le nombre de propositions envoyées à GLM pour toute la PR.

## GitHub App

1. Créez une GitHub App avec lecture de **Contents** et de **Pull requests**. Accordez l’écriture sur **Pull requests** uniquement pour publier des commentaires.
2. Choisissez le format JSON, souscrivez à **Pull request**, définissez un secret et dirigez le webhook HTTPS vers `POST /webhook`. Installez l’app sur les dépôts souhaités.
3. Démarrez une instance avec `bun run serve` sous le compte qui dispose de la session Vibe. Exposez le serveur derrière un proxy HTTPS. Le point de contrôle est `GET /health`.

| Variable | Rôle |
| --- | --- |
| `NTREVIEW_WEBHOOK_SECRET` | Secret partagé du webhook, obligatoire |
| `NTREVIEW_GITHUB_APP_ID` | Identifiant de l’application, obligatoire |
| `NTREVIEW_REQUEST_CHANGES` | `0` pour ne jamais demander de modifications, activé par défaut |
| `NTREVIEW_APPROVE` | `0` pour ne jamais approuver une PR sans alerte confirmée, activé par défaut |
| `NTREVIEW_GITHUB_APP_SLUG` | Nom de l’application mentionné par les [commandes](#commandes-facultatives-ntreview-et-review), `ntreview` par défaut |
| `NTREVIEW_GITHUB_PRIVATE_KEY_PATH` | Chemin du fichier PEM, ou contenu dans `NTREVIEW_GITHUB_PRIVATE_KEY` |
| `NTREVIEW_HOST` et `NTREVIEW_PORT` | Écoute sur `127.0.0.1:8787` par défaut |
| `NTREVIEW_CACHE_DIR` | Dépôts Git nus et rapports locaux dans `./.ntreview/cache` par défaut |
| `NTREVIEW_QUEUE_PATH` et `NTREVIEW_USAGE_PATH` | Bases SQLite dans le cache, respectivement `queue.db` et `usage.db` |
| `NTREVIEW_QUOTA_DAILY_TOKENS` | Plafond de tokens hors cache par jour UTC, [à laisser inactif](#suivi-du-forfait-vibe-et-limites-locales) |
| `NTREVIEW_QUOTA_PR_TOKENS` | Plafond de tokens hors cache par PR, [à laisser inactif](#suivi-du-forfait-vibe-et-limites-locales) |
| `NTREVIEW_STATE_PATH` | Suivi des analyses dans `./.ntreview/reviewed.json` par défaut |
| `NTREVIEW_MODEL` et `NTREVIEW_VERIFY_MODEL` | Mêmes modèles par défaut que la CLI |
| `NTREVIEW_ALLOWED_MODELS` | Modèles Vibe qu’un `.ntreview.yml` peut choisir, séparés par des virgules, facultatif |
| `NTREVIEW_PLAN_RESERVE_PERCENT` et `NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT` | [Garde-fou du forfait](#garde-fou-du-forfait-vibe), inactif sans valeur, réglé à 30 et 60 dans [env.example](deploy/env.example) |
| `NTREVIEW_JOB_TIMEOUT_MINUTES` | [Durée maximale d’un job](#durée-maximale-dun-job), 90 par défaut |
| `NTREVIEW_QUEUE_ADMIN_PATH` | Canal des demandes du dashboard, `queue-admin.db` dans `NTREVIEW_DASHBOARD_DATA` par défaut |
| `NTREVIEW_PUBLISH` | Seule la valeur `1` active la publication, voir [les réserves](#avant-dactiver-la-publication) |
| `NTREVIEW_PUBLISH_REPOS` | **Obligatoire avec `NTREVIEW_PUBLISH=1`** : dépôts qui publient (`organisation/dépôt`, séparés par des virgules, sans tenir compte de la casse), ou `*` pour tous les dépôts où l’app est installée. Les autres restent en dry-run. Sans cette variable, le démarrage échoue : une ligne perdue ou mal orthographiée n’ouvre jamais la publication à toute l’installation. Une valeur invalide bloque aussi le démarrage |

**Par défaut, aucun commentaire n’est publié.** Le rapport est enregistré localement, même si la publication est activée, dans `<cache>/reports/<organisation>/<dépôt>/<numéro>-<sha>.json`. Après activation, seule une nouvelle livraison avec un identifiant distinct peut demander une publication. Les commentaires sont regroupés dans une seule review, sans approbation : elle demande des modifications tant qu’une alerte confirmée reste présente, voir [Texte publié](#texte-publié), et reste un commentaire sinon. Son texte nomme les fichiers non relus, voir [les réserves](#avant-dactiver-la-publication).

### Texte publié

Chaque alerte confirmée devient un commentaire court sur sa ligne, écrit pour être lu et appliqué vite :

```markdown
**Major: retryAfterMs returns seconds, not milliseconds.**

Line 61 divides the deficit by a per-second rate.

Example: `retryAfterMs(4, 0)` after draining returns 2, expected 2000.

Fix: `return (deficit / this.refillPerSec) * 1000;`

<details><summary>Verification</summary>

Reproduced: `retryAfterMs(4, 0)` returns 2, so the wait is 2000 ms.

</details>
```

- La première ligne, en gras, donne la gravité puis la première phrase du problème : elle nomme le défaut. Le modèle choisit la gravité parmi `critical` (une version serait bloquée pour cela : faille de sécurité, perte de données, plantage ou résultat faux pour la plupart des utilisateurs), `major` (résultat faux ou échec pour une entrée ordinaire et atteignable, ou documentation qui trompe tout lecteur) et `minor` (entrée rare, cas limite, ou documentation qui trompe peu). GLM, qui reproduit le défaut, peut la corriger en le confirmant. NTReview écrit lui-même le libellé, jamais le texte du modèle. Pas d’en-tête, l’auteur de la review est déjà le bot NTReview. La phrase finit à un point, un point d’interrogation ou d’exclamation hors du code, suivi d’une majuscule, d’un accent grave ou de la fin de la ligne, sauf après une abréviation (`e.g.`, `etc.`, `Dr.`, des initiales comme `U.S.`…). Le titre perd seulement les paires `**` que GitHub lirait comme du gras (`**Bug:**`) ; `2**3`, `**kwargs` ou `**/*.ts` restent. Ses `*`, `_` et accents graves isolés sont échappés, dans le commentaire comme dans la liste du résumé, pour ne pas ouvrir d’italique. Un `\r` seul compte comme un retour à la ligne, comme pour le reste du texte, et `parseFinding` le remplace dès la soumission. Un titre qui ne tient pas sur une ligne n’est pas mis en gras : le problème entier est alors affiché comme texte.
- Suivent le reste du problème, `Example:`, `Fix:` (le code reste du code), puis la vérification de GLM, repliée. Seules les balises `<details>` et `<summary>` viennent de NTReview : le texte des modèles qu’elles entourent reste neutralisé, et une ligne vide après `</summary>` laisse GitHub rendre son Markdown. Les libellés sont en anglais, comme le texte des modèles.
- Le skill de review, les prompts et la description des outils MCP demandent des alertes courtes : problème en une ou deux phrases dont la première nomme le défaut (300 caractères au plus), exemple concret en une ligne (200), correction avec le code d’abord, en code en ligne ou en bloc, jamais en texte nu (300), vérification en une ou deux phrases sur ce qui a été reproduit, sans répéter le problème (250).
- Ce sont des cibles, pas des limites : une alerte plus longue n’est jamais refusée, car une alerte refusée peut faire perdre un vrai bug. L’outil refuse seulement un champ de plus de 1 500 caractères, avec un message qui demande au modèle de raccourcir et de soumettre à nouveau. À l’affichage, chaque champ est coupé au double de sa cible, dans la prose seulement, après un mot. Un code en ligne ou un bloc n’est jamais coupé : il reste entier, avec le retour à la ligne qui le précède, tant que le champ ne dépasse pas 2 000 caractères, et il est retiré au-delà. La note de coupe n’apparaît que si un morceau a été raccourci ou retiré. Une coupe ne laisse jamais en dernière ligne une ligne qui pourrait séparer un tableau. Une correction n’est donc jamais publiée à moitié. Un champ coupé finit par `(cut, the full text is in the NTReview report)`, un titre coupé par `[...]`. Le rapport local garde le texte entier.
- Dans la prose écrite par les modèles, les tirets longs (U+2014, et U+2013 employé comme tiret) deviennent ` - `, et U+2013 entre deux mots ou deux nombres, comme dans une plage de pages, devient `-`. Un tiret en début de ligne, ou après les marques d’une citation ou d’un élément de liste (`> `, `- `, `1. `), devient un trait d’union échappé, qui n’ouvre pas de liste et ne fait pas un titre de la ligne précédente. Le code, en ligne ou en bloc, garde ses octets : un tiret long écrit dans une correction proposée y reste.

Le texte de la review résume l’analyse, en une vingtaine de lignes pour une review courante :

```markdown
**3 confirmed issues** · Risk: 4/5 High (2 major, 1 minor)

- **Major** [`src/rate-limit.ts:61`](https://github.com/…/blob/<sha>/src/rate-limit.ts#L61): retryAfterMs returns seconds, not milliseconds.
- …

Not posted: 1 rejected by verification, 1 set aside as invalid.

**Not reviewed.** …

Full review of 4 files at [`37ef90a`](https://github.com/…/commit/<sha>), by `mistral-5-0-flash`, verified by `zai-glm-5-3`.
```

- D’abord le verdict : le nombre d’alertes confirmées, ou `No confirmed issue`, celui des alertes déjà publiées sur une révision précédente, et le risque de fusion sur une échelle de 1 à 5, suivi de sa justification (nombres d’alertes par gravité, ou lignes modifiées). Il vaut `5/5 Critical` avec une alerte `critical` encore présente, `4/5 High` avec une alerte `major` ou sans gravité (rapport antérieur au champ), `3/5 Moderate` avec des alertes `minor` seulement. Avec des alertes, une review partielle l’indique dans la justification. Sans alerte, il vaut `1/5 Minimal` jusqu’à 200 lignes modifiées dans toute la PR (même pour une review incrémentale) et `2/5 Low` au-delà ou avec un risque de compatibilité, mais seulement pour une review complète : il vaut `Unknown (partial review)` quand un fichier a été reporté, qu’une candidate est restée invérifiée ou au-delà du plafond, qu’une vérification a échoué ou qu’une seconde passe prévue a été sautée.
- Puis dix alertes au plus, suivies de `and N more` : la gravité, `fichier:ligne`, lié à la ligne dans la révision relue, et le titre.
- Une ligne compte ce qui n’est pas publié, quand ce n’est pas nul : rejets de la vérification, vérifications impossibles, risques de compatibilité, soumissions écartées (`review.invalid`) et candidates au-delà du plafond de vérification.
- Enfin les fichiers non relus et la portée : review complète, incrémentale (avec le nombre de fichiers inchangés repris de la révision précédente) ou approfondie, nombre de fichiers, révision et modèles. Le modèle de vérification n’est nommé que si au moins une candidate a été vérifiée.
- Ces liens sont les seuls de la review, et NTReview les construit lui-même à partir de données sûres : organisation et dépôt de la livraison, SHA, numéro de ligne, et chemin dont chaque segment est encodé (`encodeURIComponent`, plus `!'()*`). Un chemin avec un segment vide, `.` ou `..` n’a pas de lien, car le navigateur le résoudrait vers une autre page, même encodé ; une organisation ou un dépôt nommés `.` ou `..` non plus. Un chemin dont un `]` ne ferme aucun `[`, ou qui contient une barre oblique inverse, n’a pas de lien : en début d’élément de liste, GitHub lirait la ligne comme une définition de référence, et l’élément disparaîtrait. Des crochets équilibrés (`app/[id]/page.tsx`) gardent le lien. Le texte du lien est du code. Les titres passent par `src/github/model-text.ts` comme tout le texte des modèles : ils ne contiennent ni lien ni mention.

Tant qu’une alerte confirmée reste présente, nouvelle ou déjà publiée, la review demande des modifications (`REQUEST_CHANGES`). Sinon elle reste un commentaire. Si l’alerte revient sur une ligne déjà commentée alors que l’application n’a plus de demande en cours, une review courte la demande à nouveau. Sur une PR ouverte par l’application elle-même, que GitHub refuse de bloquer, la review est publiée en commentaire.

Quand une review complète (même définition que pour le risque) ne trouve plus aucune alerte confirmée, NTReview écarte (`dismiss`) toutes ses demandes de modifications sur la PR, avec le message `No confirmed issue remains at <sha>.`. Il reconnaît les siennes à l’identité de l’application, lue auprès de GitHub (`GET /app`), jamais au nom configuré. Sur une branche protégée, GitHub peut réserver cette action aux administrateurs : la demande reste alors en place et l’échec n’arrête pas la review. Une demande écartée à la main revient au push suivant si l’alerte est toujours confirmée : pour un faux positif, corrigez le code ou désactivez la demande. `NTREVIEW_REQUEST_CHANGES=0` publie toujours de simples commentaires.

Une review complète sans aucune alerte confirmée approuve la PR (`APPROVE`), comme un relecteur. Sans autre chose à publier, une review courte approuve à nouveau quand le dernier verdict de l’application n’est pas une approbation : modifications demandées plus tôt, ou approbation écartée par un push. Tant que l’approbation tient, un push propre ne publie rien. Une review partielle, une révision avec un risque de compatibilité et une PR ouverte par l’application elle-même ne sont jamais approuvées. Une approbation précédente est retirée (`dismiss`, `Approval withdrawn at <sha>: …`) dès qu’une révision relue a une alerte confirmée, un risque de compatibilité ou n’a pas été réglée en entier, même quand les demandes de modifications sont désactivées. Une review échouée ou périmée ne la retire pas : la suivante s’en charge. Sur une branche protégée qui exige une approbation, celle de NTReview peut suffire à débloquer la fusion : `NTREVIEW_APPROVE=0` publie alors un simple commentaire à la place.

Ces règles d’écriture s’inspirent du skill [i-have-adhd](https://github.com/ayghri/i-have-adhd) d’Ayoub Ghriss, sous licence MIT : le défaut et l’action d’abord, ni préambule ni rappel de ce que le diff montre déjà, un exemple concret, la correction en code, un ton factuel. Elles sont adaptées aux alertes de review, sans reprendre le texte du skill.

Le serveur vérifie la signature HMAC-SHA256 et accepte les actions `opened`, `synchronize` et `ready_for_review`. Il relit la PR via Octokit avant et après l’analyse, ignore les brouillons, les PR fermées et les révisions périmées, puis mémorise les analyses réussies. Le jeton d’installation sert à lire les références GitHub, y compris pour les dépôts privés. Git ne le stocke pas dans l’URL du dépôt. Le diff commence à l’ancêtre commun des deux branches.

### Commandes facultatives `@ntreview` et `/review`

Activez la permission **Issues** en lecture et abonnez l’application à [Issue comment](https://docs.github.com/en/webhooks/webhook-events-and-payloads#issue_comment). Un utilisateur disposant au minimum du [droit d’écriture sur le dépôt](https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user) peut publier dans la conversation d’une PR un nouveau commentaire contenant uniquement une commande, sans tenir compte de la casse ni des espaces :

| Commande | Effet |
|---|---|
| `@neotamia review`, `@ntreview`, `@ntreview review` ou `/review` | Nouvelle review complète de la révision courante, même déjà analysée |
| `@neotamia deep`, `@ntreview deep`, `@ntreview review deep` ou `/review deep` | Review approfondie, avec les deux modèles |

Le nom mentionné est celui de l’application GitHub, `ntreview` par défaut. Une autre installation le change avec `NTREVIEW_GITHUB_APP_SLUG`. GitHub ne fait un lien que vers un compte existant, pas vers le nom d’une application : l’organisation propriétaire du dépôt (`@neotamia` pour NeoTamia) fonctionne donc aussi, toujours suivie de `review` ou `deep` pour qu’une simple mention de l’organisation ne lance rien. Pas pour un dépôt personnel, où `@pseudo review` peut s’adresser à une personne. Les modifications de commentaire, les bots, les issues, les brouillons et les PR fermées sont ignorés.

Quand la publication est active sur le dépôt, NTReview vérifie le droit d’écriture de l’auteur et ajoute 👀 au commentaire de commande. Un seul commentaire de suivi indique la mise en file, le début de la review puis son résultat. Il indique la révision, le nombre de problèmes confirmés, le risque et, si une review est publiée, son lien. Une analyse partielle, un abandon, une pause ou un échec sont signalés dans ce même commentaire. Les relances réutilisent son identifiant enregistré dans la file. Un échec de ce suivi ne relance pas la review et ne bloque pas sa publication. Les analyses automatiques et le mode dry-run restent sans accusé de réception.

Une commande cible la révision courante au traitement de l’événement et relit tous les fichiers, sans reprendre une review précédente. `deep` écrit un rapport distinct suffixé `-deep.json`. Ses demandes répétées sur la même paire de révisions sont ignorées après une analyse à deux passes réussie, y compris si elle était automatique. Une relance simple est ignorée quand une review de la même révision s’est terminée après l’écriture du commentaire, par exemple pour un commentaire répété ou écrit pendant une review en file, et quand l’issue d’une publication précédente est inconnue. Une relance qui échoue garde le rapport de la review qu’elle répète. En publication, les lignes déjà commentées et enregistrées pour ces révisions ne sont pas commentées à nouveau. Une commande respecte le mode dry-run.

### Réponses aux alertes et réactions

Répondez dans le fil ouvert par NTReview sur une ligne de la PR. Quand la publication est active, le serveur synchronise les discussions via l’API GraphQL avec ses jetons d’installation. Il interroge jusqu’à douze PR par cycle de deux minutes, en rotation parmi les PR ayant reçu une review publiée par cette instance. Les PR fermées sont revues une fois par jour pour les compteurs. Aucun nouvel abonnement webhook n’est requis.

La résolution automatique est facultative. En plus de **Pull requests** en écriture, [GitHub requiert aussi **Contents** en écriture pour résoudre un fil](https://github.com/github/gh-aw/issues/35726). Ce droit autorise aussi la modification du dépôt. Si vous l’activez, approuvez la nouvelle permission sur l’installation. NTReview réserve ce droit à un jeton limité au dépôt concerné, demande sa révocation après chaque tentative et conserve **Contents** en lecture pour les autres opérations. Sans ce droit, le serveur conserve les résolutions en attente et les réexamine à la prochaine synchronisation. Les votes et la vérification des réponses restent actifs.

| Début de la réponse | Traitement |
|---|---|
| `Fixed in 49ecaad`, `Corrigé`, `Resolved`, `Addressed` | Le vérificateur contrôle le défaut sur la version actuelle de la PR. NTReview demande la résolution du fil si la révision a changé et que le vérificateur a constaté directement la correction. |
| `False positive`, `Faux positif`, `Not a bug` | Le vérificateur tente de reproduire le défaut avec les arguments fournis. Un contre-exemple directement vérifié permet la résolution, même sans nouveau commit. |
| Autre explication technique | Le vérificateur contrôle l’explication et laisse le fil ouvert. |
| 👍 ou 👎 sur le commentaire initial | Le tableau de bord affiche les totaux actuels dans **Retours GitHub**. Retirer une réaction décrémente le compteur. Les votes n’influencent pas les verdicts. |

Seule la dernière réponse humaine parmi les dix derniers commentaires d’un fil ouvert est examinée. L’auteur doit avoir le droit d’écriture. Le serveur compare le chemin et la ligne au rapport original conservé localement. Un rapport absent, un fichier indisponible ou ignoré, un brouillon ou une PR fermée empêchent la résolution. Avant toute résolution, le serveur relit le fil, les révisions et les droits. Le contrôle utilise une session de vérification distincte, sans exécution de code, soumise au forfait et aux quotas habituels. Il ne modifie ni le rapport complet, ni les approbations ou demandes de modifications. Une nouvelle review de la PR reste nécessaire pour changer ces verdicts.

Le vérificateur reçoit au plus 1 500 caractères de la réponse, comme données non fiables. La table `discussions` de la file SQLite conserve une empreinte de la réponse, les compteurs et, en cas de preuve directe, le problème et la justification du vérificateur. Une réponse modifiée ou supprimée invalide cette justification lors de la synchronisation. Les prochaines analyses consultent jusqu’à cinq éléments concernant les mêmes fichiers parmi les cent plus récents du dépôt, identifié par son identifiant GitHub. Les modèles doivent vérifier à nouveau ces éléments sur le code actuel. Aucune règle d’exclusion n’est créée.

### Review sans problème confirmé

Sans nouvelle alerte confirmée, NTReview publie une review courte, sans commentaire en ligne : `**No confirmed issue**`, les fichiers non relus et l’étendue de l’analyse. Elle est publiée à la première review publiée de la PR, après une commande, ou quand des fichiers source ont été reportés faute de places de vérification. Un push suivant sans nouvelle alerte ne publie rien, pour ne pas répéter ce message à chaque push. Rien n’est publié quand aucun modèle n’a rien lu (fichiers supprimés ou ignorés seulement), ni quand l’issue d’une publication précédente est inconnue.

## Dashboard local

Avec Nook et Caddy déjà configurés, lancer `nook run` depuis la racine du dépôt
puis ouvrir [NTReview](https://ntreview.localhost) ou l’URL annoncée par Nook.
Le port interne est attribué au lancement. Le dashboard utilise les rapports
locaux sans charger `.env`. Ctrl+C arrête cette session et retire sa route.
Seul le dashboard passe par Nook. Le webhook GitHub garde son service séparé.

Pour consulter le dashboard sur un téléphone, utiliser `nook run --lan --tailscale`.
Nook annonce l’adresse HTTP du réseau local et l’adresse HTTPS privée de Tailscale
avec son port. Pour conserver ces options sur cette machine, ajouter `lan = true`
et `tailscale = true` dans `nook.local.toml` avec `format_version = 1`.
La consultation ne demande pas de connexion. Les actions sur la file restent réservées à la
machine locale ou au [secret administrateur](#administration-de-la-file-depuis-le-dashboard).
Sur un réseau partagé, privilégier `nook run --no-lan --tailscale`.
Garder Funnel et les tunnels publics désactivés.

### Lancement direct et import

Le dashboard est un service HTTP séparé du webhook GitHub. Il écoute sur `127.0.0.1:8788` (loopback forcé) et ne nécessite aucun identifiant GitHub. L’interface en français affiche les statistiques et l’historique filtrable. Chaque rapport détaille les régressions, les verdicts GLM et les faux positifs signalés localement.

```sh
# Importer les rapports historiques (idempotent, originaux préservés)
bun src/cli.ts import --from .ntreview/selective-20261221
bun src/cli.ts import --github-cache .ntreview/cache

# Lancer le dashboard
bun src/cli.ts dashboard
# Ouvrir http://127.0.0.1:8788
```

Les nouvelles reviews GitHub apparaissent automatiquement (scan périodique du cache). Les durées proviennent du lot ou des fichiers `*.timing.json`. Le nombre de tokens hors cache vient de `usage.json` ou des champs du lot importé. Quand une mesure n'est pas disponible, le dashboard affiche « indisponible » au lieu d'inventer une valeur.

### Navigation et consommation par modèle

Chaque vue possède une URL partageable. Les filtres et le tri restent dans l’URL de l’historique après actualisation ou retour depuis une review.

- `#/` ouvre la synthèse.
- `#/historique?repo=night-config&status=deep&sort=duration` affiche les analyses approfondies de ce dépôt, triées par durée.
- `#/review/<id-encodé>` ouvre une analyse précise. Le bouton « Retour » revient à la vue précédente ou à l’historique si le lien a été ouvert directement.
- `#/file?status=dead` affiche la file du webhook filtrée par statut.

La synthèse indique les tokens hors cache par modèle, vérification comprise. Pour les rapports historiques, NTReview utilise les modèles déclarés par chaque analyse pour répartir les compteurs par famille. Si plusieurs modèles correspondent ou si aucun ne correspond, les tokens concernés restent « Non attribués ». Aucun réimport n’est nécessaire.

Les annotations (faux positifs) sont stockées dans `.ntreview/dashboard/annotations.json` et ne quittent jamais la machine. Seuls les `file:line` présents dans les findings confirmés ou les risques de compatibilité peuvent être annotés. Les rejets GLM (verdict `reject`) sont affichés séparément des annotations humaines.

| Variable | Rôle |
| --- | --- |
| `NTREVIEW_DASHBOARD_PORT` | Port d'écoute (défaut : 8788) |
| `NTREVIEW_DASHBOARD_DATA` | Répertoire de données (défaut : `./.ntreview/dashboard`) |
| `NTREVIEW_DASHBOARD_GITHUB_CACHE` | Cache GitHub à scanner automatiquement |
| `NTREVIEW_QUEUE_PATH` | File du webhook lue en lecture seule (défaut : `queue.db` du cache GitHub) |
| `NTREVIEW_DASHBOARD_ADMIN` | `local` par défaut, `token` pour exiger le secret partout, `off` pour la lecture seule |
| `NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE` | Fichier `0600` contenant le secret administrateur dédié, facultatif |

Voir [deploy/README.md](deploy/README.md) pour la procédure de déploiement systemd --user + Caddy.
Pour une installation conteneurisée, routée par Nook, voir la [variante Docker Compose](deploy/README.md#variante-docker-compose-avec-nook).

## Fonctionnement et limites

- NTReview lit les objets Git sans checkout ni exécution des tests du projet. Les modèles reçoivent le diff et des extraits de tests sélectionnés par heuristique. L’outil MCP de consultation travaille sur une copie en lecture seule de la révision examinée. Chaque session dispose de 20 consultations et de 60 000 caractères au total.
- Le [skill de review](skills/review/SKILL.md) traite le code comme une donnée non fiable. Le modèle compare les mêmes entrées avant et après le changement, y compris les cas limites. Il soumet chaque alerte avec un exemple et une correction ou indique explicitement qu’il n’en a trouvé aucune. Un second avis reste une évaluation par modèle.
- Quand le diff touche de la documentation ou une spécification (Markdown, reStructuredText, AsciiDoc), le [skill de documentation](skills/docs/SKILL.md) s’ajoute. Il cherche deux affirmations incompatibles, une affirmation contredite par le code ou les tests, un exemple dont le résultat annoncé est faux et une référence absente. Chaque alerte cite les deux côtés ou le calcul de l’exemple. Le style, la formulation et les fautes de frappe ne sont pas signalés. GLM vérifie ces alertes avec ses propres règles de documentation. Le code placé dans un répertoire `docs/` reste vérifié comme du code.
- Une session reçoit au plus 400 000 caractères de diff. Au-delà, voir [Diffs volumineux](#diffs-volumineux). La copie de travail est limitée à 200 000 octets par fichier, 8 Mo et 3 000 fichiers. Le rapport liste les fichiers ignorés. Une suppression pure ne fournit aucune ligne ajoutée à commenter.
- Les extraits consultés sont envoyés à Vibe. Protégez le compte de service, les journaux Vibe, les dépôts en cache et les rapports. Les répertoires temporaires sont supprimés après la review. L’isolation du contexte ne constitue pas un bac à sable système.
- [ReviewProvider](src/provider.ts) permet de changer de fournisseur. Les tests hors ligne utilisent des dépôts Git temporaires, un serveur MCP réel, de faux modèles et un client GitHub simulé. Ils n’envoient aucun commentaire.

## Diffs volumineux

Un diff de plus de 400 000 caractères est réparti par fichiers entiers en **trois lots au maximum**, soit 1,2 million de caractères par passe. Un fichier n’est jamais coupé : les numéros de ligne restent ceux de la révision. Chaque lot a sa session, avec la liste des autres fichiers modifiés et l’accès à toute la copie de travail.

- Les fichiers sont placés du plus grand au plus petit pour remplir les lots, puis relus dans l’ordre du diff.
- Le nombre de sessions reste borné : trois par modèle, donc six avec DeepSeek, plus une vérification par alerte retenue. `max_findings` et le dédoublonnage par ligne s’appliquent à l’ensemble des lots. Les quotas et le forfait sont contrôlés avant chaque session.
- Dans une review automatique, quand toutes les places de vérification sont prises, les lots suivants ne sont pas lancés. Leurs fichiers figurent dans `diff.deferred`, dans la review publiée, et sont relus au push suivant. Les alertes sans verdict figurent dans `review.dropped` et repassent en vérification au push suivant.
- `/review deep` et `--deep` n’appliquent pas cet arrêt : les deux modèles lisent tous les lots. Le plafond `max_findings` reste commun. Si le premier modèle le remplit, les propositions supplémentaires de DeepSeek ne sont pas vérifiées et figurent dans `review.dropped`.
- Les fichiers de verrouillage des dépendances (`*.lock`, `bun.lockb`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `gradle.lockfile`, `go.sum`, `packages.lock.json`) sont retirés d’un diff trop grand. **Aucun modèle ne les relit alors.** Ils figurent dans `diff.omitted`, dans le résumé de la CLI, dans le dashboard et dans la review publiée. Un diff de taille normale les conserve.
- Si un fichier dépasse seul la limite, s’il faut plus de trois lots ou s’il ne reste que des fichiers de verrouillage dans une review complète, la review échoue sans appeler de modèle, avec `errorCode: "diff_too_large"`. Le job passe en `dead` avec cette catégorie, sans nouvel essai. Un motif `ignore` dans [`.ntreview.yml`](#configuration-par-dépôt-ntreviewyml) permet d’exclure des fichiers générés.

## Reviews incrémentales

À chaque `synchronize`, NTReview compare la nouvelle révision au rapport de la dernière révision analysée avec succès pour cette PR. Les fichiers identiques entre les deux ne sont pas renvoyés aux modèles de review.

| Élément du rapport précédent | Traitement |
| --- | --- |
| Fichier inchangé déjà relu | Non renvoyé. Son nom est signalé au modèle, qui peut le consulter |
| Fichier modifié, ajouté ou jamais relu | Tout son diff `base..head` est relu |
| Alerte, risque, proposition non vérifiée ou rejetée dont la ligne existe encore | Repris au nouveau numéro de ligne et **revérifié par GLM**, car un autre fichier a pu corriger le problème ou le rendre atteignable |
| Alerte dont la ligne a changé | Abandonnée, son fichier étant relu |
| Verdicts et tokens | Jamais repris |
| Suppression ou fichier binaire, sans autre ligne ajoutée à relire | Pas de session. Noms dans `incremental.unanchoredFiles`, contenu joint à la prochaine session |
| Fichier de verrouillage trop volumineux, seul | Omis (`diff.omitted`), sans session de review |

Un fichier est réutilisé si son contenu est identique dans les deux ancêtres communs **et** dans les deux révisions, et si les modèles verraient exactement le même diff. Un rebase ou une fusion de la branche cible ne provoque donc pas toujours une review complète.

`incremental.baseChanges` compte les fichiers modifiés seulement par la branche cible depuis la révision précédente et en nomme 20 au plus. Le dashboard l’affiche, comme le résumé de la CLI pour un rapport incrémental. Deux cas :

- Si le push apporte des lignes à relire, la review reste incrémentale. **Les fichiers réutilisés ne sont pas relus avec les changements de la branche cible.** Seules leurs anciennes propositions sont revérifiées.
- Si aucune session de review n’était prévue, la PR est relue en entier (`base_moved`), car une signature modifiée sur la branche cible peut casser un appel inchangé.

`/review deep` relit toujours tout.

`max_findings` borne aussi les vérifications d’une review incrémentale. Les alertes confirmées passent en premier, mais la moitié des places, une au minimum, reste disponible pour les nouvelles alertes. Les places inutilisées reviennent aux anciennes propositions.

Le rapport produit décrit toujours la PR entière et sert de référence au push suivant. Le champ `incremental` indique les fichiers réutilisés. Les alertes et risques déjà présents dans le rapport précédent portent `carriedFrom` et ne comptent qu’une fois dans les totaux du dashboard. Le seuil DeepSeek ne considère que les fichiers renvoyés.

La review est **complète** si aucun rapport n’est disponible ou dans l’un de ces cas, indiqué dans `incremental.reason` :

- `settings_changed` : modèle, prompt, skill, règle, exclusion ou plafond différent, ou rapport écrit avec d’anciennes règles de réutilisation.
- `second_pass_skipped` : DeepSeek devait relire la révision précédente et ne l’a pas fait. Tant que le seuil DeepSeek du forfait est dépassé, chaque push d’une grande PR est donc relu en entier par le premier modèle.
- `change_reverted` : la PR ne modifie plus un fichier qu’elle modifiait.
- `base_moved` : la branche cible a changé d’autres fichiers et aucune session n’aurait eu lieu.
- `finding_affected` : le push n’ajoute aucune ligne mais touche un fichier portant une proposition.
- `too_many_candidates` : plus de 20 propositions à revérifier.
- `previous_revision_unavailable`, `previous_failed` ou `invalid_report` : rapport ou révision inutilisable.

`/review deep`, les autres événements et la CLI font toujours une review complète. En publication, les lignes déjà commentées sont suivies d’un push à l’autre et ne sont pas commentées à nouveau tant que leur contenu ne change pas. Les lignes sont enregistrées **avant** l’appel à GitHub. Si le processus s’arrête ou si l’issue de l’appel est inconnue, elles comptent comme publiées : un commentaire peut alors manquer. Seul un refus explicite de GitHub (400, 401, 403, 404, 422 ou 429) les libère.

### Avant d’activer la publication

Les points bloquants relevés jusqu’ici sont traités :

- **Fichiers non relus.** Le texte de la review publiée nomme les fichiers qu’aucun modèle n’a lus : fichiers de verrouillage omis (`diff.omitted`), lots reportés (`diff.deferred`) et fichiers sans ligne ajoutée d’une review incrémentale (`incremental.unanchoredFiles`). Dix noms au plus par cause, puis leur nombre. Les noms viennent de la PR : ils sont affichés comme du code, caractères de contrôle, d’inversion bidirectionnelle et invisibles remplacés, et ne peuvent ni mettre en forme la review ni mentionner quelqu’un. Les textes sont coupés sur des caractères entiers : GitHub refuserait un texte qui n’est pas de l’UTF-8 valide.
- **Review sans nouvelle alerte.** Rien n’est publié, comme avant, sauf si des fichiers ont été reportés faute de place en vérification : une review sans commentaire en ligne les liste alors, car le silence laisserait croire que toute la PR a été relue. Des fichiers de verrouillage omis ou des suppressions seules, y compris à côté d’un fichier de verrouillage omis, ne déclenchent pas de review, puisque chaque push les répéterait. Ils figurent dans toute review publiée.
- **Refus de GitHub.** Seuls 400, 401, 403, 404, 422 et 429 garantissent que rien n’a été publié : le job quitte alors `publishing` et perd sa clé de publication. Avec 400, 401, 403, 404 ou 422, il passe en `dead` avec `publication_refused:<catégorie>:<code>`, et peut être relancé depuis le dashboard. Une limitation de débit (429, limite secondaire) suit le délai demandé par GitHub, puis **relance toute la review**, au prix de nouvelles sessions.
- **422 sur les commentaires en ligne.** GitHub refuse une review entière quand il ne peut pas placer un commentaire, par exemple sur une ligne sortie du diff. Les alertes sont alors envoyées une seule fois de plus, dans le texte d’une review sans commentaire en ligne. La liste des fichiers non relus y précède les alertes, et seules les alertes sont coupées sous la limite de GitHub. Le job se termine avec `published:body`. Un second refus suit la règle précédente : pas de troisième envoi **dans cette tentative**. Après un 429 sur ce second envoi, la tentative suivante relance la review et renvoie la review avec ses commentaires en ligne.
- **Issue inconnue.** Erreur réseau, 5xx, 408, 409, autre code 4xx ou arrêt du processus pendant l’appel : un 408 peut venir d’un proxy après la réception par GitHub, un 409 signale un conflit avec une modification concurrente. Dans tous ces cas, le job reste en `publishing` avec `publishing_uncertain:<catégorie>` et demande un contrôle manuel. Il n’est jamais renvoyé.
- **Écritures durables.** `reviewed.json`, ainsi que les fichiers du dashboard, passent par un fichier temporaire synchronisé (`fsync`) avant le renommage, puis le répertoire est synchronisé. Les fichiers temporaires laissés par un arrêt brutal sont supprimés au démarrage du webhook. `queue.db` fixe `PRAGMA synchronous = FULL` : le statut `publishing` est sur le disque avant l’appel à GitHub.
- **Jeton d’installation.** Un jeton GitHub vaut une heure, un job jusqu’à `NTREVIEW_JOB_TIMEOUT_MINUTES`. Un nouveau jeton est demandé après la review, pour la relecture de la PR et la publication.
- **Texte écrit par les modèles.** Une PR malveillante peut pousser un modèle à écrire une mention (`@utilisateur`, `@org/équipe`), qui notifie, ou une référence (`#12`, `owner/repo#12`, `GH-12`, une URL d’issue), qui ajoute un événement au fil d’une autre issue. Le problème, l’exemple, la correction proposée et la vérification de chaque alerte passent donc par `src/github/model-text.ts` avant les commentaires en ligne, les titres de la liste du résumé et le texte d’une review après un 422. Le texte n’est pas corrigé à partir d’une lecture du Markdown du modèle, qui contrôle aussi les délimiteurs : il est réécrit avec trois formes au rendu connu.
  - Le **code** écrit par le modèle (bloc délimité, `~~~` compris, ou code en ligne) est réécrit avec un délimiteur plus long que toute suite d’accents graves qu’il contient, un bloc toujours en début de ligne et fermé. GitHub ne notifie personne depuis du code : il reste octet pour octet, et une correction proposée peut être copiée telle quelle. Un bloc ne garde son étiquette que si c’est un simple nom de langage (`ts`, `c++`) : une étiquette avec une espace, ou que GitHub affiche autrement (`suggestion`, `math`, `mermaid`, `geojson`, `topojson`, `stl` et ses alias), est retirée. Un code en ligne contenant `|` (`a || b`, `string | null`) reste tel quel, sauf si une ligne du champ peut servir de ligne de séparation d’un tableau (seulement `-`, `:`, `|`, espaces et marques de citation ou de liste) : une cellule de tableau couperait ce code, qui est alors réécrit comme du texte. Les tirets longs comptent comme des `-`, puisque la prose les remplace par des traits d’union, et la ligne est cherchée deux fois : dans le texte du modèle, puis dans le texte produit. Une transformation de la prose ne peut donc pas créer une ligne de séparation que la première lecture n’a pas vue.
  - Hors code, une **mention**, une **référence** ou un mot contenant une **URL** (y compris `mailto:` et `xmpp:`) devient du code en ligne : lisible et exact, mais sans notification, sans lien et sans référence. `GH-12` compte aussi après `_`, que l’italique retire, et les `_` qui l’entourent restent hors du code : `_GH-12_` reste en italique. Deux morceaux de code côte à côte n’en font qu’un (`` `x`@a `` devient `` `x@a` ``) : leurs délimiteurs formeraient sinon une seule suite d’accents graves, et GitHub les apparierait autrement. Une adresse e-mail (`user@example.com`) n’est pas une mention pour GitHub : son texte reste tel quel, et GitHub en fait un lien `mailto:`. Elle doit commencer un mot, après une espace ou du code. Une arobase après une autre adresse (`a@b.co@v`), après un SHA possible (`abc1234@v`) ou collée à une ponctuation (`(user@example.com)`) est traitée comme une mention, car GitHub peut lier ce qui précède et lire la suite seule. Un décorateur ou une balise JSDoc écrits hors code (`@Override`, `@param`) deviennent du code.
  - Le reste est du **texte**, où `\`, `` ` ``, `<`, `&`, `[`, `~` et `$` sont échappés : ni HTML, ni commentaire HTML qui cache la suite, ni entité, ni lien, ni image (pixel de suivi), ni bloc `~~~`, ni formule. GitHub les affiche tels quels. Gras, italique, listes, titres et tableaux restent. Un espace sépare `$` d’un code qui le suit, puisque ``$`…`$`` est une formule sur GitHub. Que GitHub respecte `\$` n’a pas été vérifié en ligne.

  Le texte ne pouvant rien ouvrir, chaque morceau de code de la sortie s’affiche comme du code, quoi qu’ait écrit le modèle : un bloc non fermé est fermé à la fin de son champ et ne cache plus le champ suivant. Une lecture différente de celle de GitHub ne coûte que l’affichage, par exemple un bloc indenté de quatre espaces montré avec ses échappements. Les tests le vérifient avec un vrai moteur CommonMark (markdown-it, liens automatiques et HTML actifs), sur des cas fixes et des textes aléatoires. Une relecture l’a aussi vérifié hors des tests avec cmark-gfm, le moteur de GitHub, sur plusieurs millions de textes. Aucun caractère invisible n’est ajouté. Les caractères qui ne s’affichent pas ou retournent le texte sont remplacés dans les noms de fichiers comme dans le texte des modèles, code compris, sauf tabulation et retour à la ligne : tous les points de code ignorables par défaut d’Unicode (marques bidirectionnelles, caractères de largeur nulle, opérateurs invisibles, trait d’union conditionnel, caractères de remplissage, sélecteurs de variante et caractères d’étiquette, qui peuvent épeler des instructions cachées), les séparateurs de ligne et les annotations interlinéaires. U+FE0F reste après un caractère, car il donne sa couleur à un emoji comme ⚠️ ; une suite de U+FE0F est remplacée. Chaque champ est coupé au double de sa cible, dans la prose seulement (voir [le texte publié](#texte-publié)) ; un modèle n’en écrit pas plus de 1 500. La coupe sous la limite de GitHub ne tombe jamais dans un morceau de code en ligne. Le rapport local, la CLI et le dashboard gardent le texte brut. Les mots-clés de fermeture (`fixes #12`) n’ont pas d’effet dans une review, et la référence est de toute façon neutralisée. Les risques de compatibilité ne sont pas publiés sur GitHub.

Commencez par un dépôt de test avec `NTREVIEW_PUBLISH_REPOS=organisation/dépôt-de-test` : la ligne de démarrage affiche alors `publish=ON for organisation/dépôt-de-test, dry-run elsewhere`. Chaque job reçoit un jeton limité à son dépôt. Celui d’un job qui ne publie pas est en lecture seule (`contents`, `metadata`, `pull_requests`) : GitHub refuserait toute écriture.

Reste à savoir avant d’activer `NTREVIEW_PUBLISH=1` :

- Le texte des alertes reste celui d’un modèle qu’une PR peut influencer : il ne notifie plus personne, mais peut toujours mentir, par exemple imiter le texte statique de NTReview ou conseiller une mauvaise correction. Les commandes d’autres bots écrites sans mention (`/approve`) ne sont pas filtrées.
- Les tests rendent le texte avec markdown-it, qui suit CommonMark comme GitHub : le code y passe avant l’italique et le gras. Un moteur qui ferait l’inverse, comme marked, lirait certains textes autrement. Le rendu de GitHub lui-même n’a pas été vérifié en ligne.
- Les références à un commit (SHA, `owner/repo@sha`) restent des liens : elles ne notifient personne et n’ajoutent rien au fil d’une issue.
- Les lignes d’une publication à l’issue inconnue comptent comme publiées : un commentaire peut manquer, jamais être répété.
- Les alertes reportées dans le texte après un 422 ne forment pas de fils de discussion sur les lignes.

## Nouveaux essais après une coupure

Si la connexion à `vibe-acp` se ferme ou si le transport échoue, seule la session interrompue recommence, après 2 puis 10 secondes, soit trois tentatives au maximum. Chaque tentative contrôle les quotas, dispose de son propre délai et part d’un répertoire vide : les propositions de la session perdue ne sont pas reprises, mais ses tokens mesurés sont comptés. `review.sessionRetries` indique le nombre de reprises. Une annulation interrompt aussi l’attente.

Par défaut, une session de review peut durer **10 minutes**. Elle s’arrête après **6 minutes sans activité**. Seuls les appels d’outils et les nouveaux fragments de texte ou de raisonnement de la session en cours réinitialisent ce délai. Les notifications de consommation seules ne suffisent pas. L’option `--review-timeout` remplace ces deux limites par un délai fixe en millisecondes. Chaque vérification conserve son propre délai fixe de 4 minutes, réglable avec `--verify-timeout`.

Une session qui dépasse son délai ferme également la connexion. Elle est signalée par `errorCode: "session_timeout"`. **Ni la session ni le job ne sont relancés**, car la review repartirait du début au même prix. Le job passe en `dead` et peut être relancé depuis le dashboard ou par un nouveau push. Les erreurs de modèle, de protocole ou de contenu ne sont pas relancées non plus : le job passe en `dead` avec une catégorie précise, par exemple `invalid_submission` ou `acp_protocol`. Une connexion perdue précise comment `vibe-acp` s’est arrêté, avec son code de sortie ou son signal, et reste une coupure ordinaire (`vibe_acp`). Si les trois tentatives perdent la connexion, la file applique sa propre politique, avec cinq tentatives au maximum par job. **Chacune reprend la review au premier lot** et consomme à nouveau les sessions déjà réussies.

Avec un plafond de tokens actif, une session coupée avant toute mesure est aussi remplacée. Sa consommation reste inconnue : la review en cours se termine, puis les autres appels soumis à ce plafond sont suspendus, comme pour toute mesure manquante.

## Durée maximale d’un job

`NTREVIEW_JOB_TIMEOUT_MINUTES` borne chaque tentative de traitement d’un job par le webhook, 90 minutes par défaut, de 10 à 1 440. La préparation du dépôt, les lots, les deux passes éventuelles, les vérifications et les relances de sessions partagent ce délai. Si une erreur transitoire remet le job en file, la tentative suivante dispose d’un nouveau délai complet. La durée cumulée peut donc dépasser la valeur configurée. Une grosse PR peut l’atteindre même si chaque session respecte son délai. À l’échéance, la session ou l’attente en cours s’arrête et le job passe en `dead` avec `review_deadline`, sans nouvel essai. Une publication commencée n’est jamais interrompue. La CLI n’a pas cette limite. Une valeur invalide bloque le démarrage.

## Intégration continue

Le workflow [CI](.github/workflows/ci.yml) installe les dépendances avec Bun, puis lance `bun run check` et `bun test` sur chaque pull request et chaque push vers `main`. Il n’utilise aucun secret, aucun modèle et ne déploie rien.

## File durable du webhook

Après vérification de la signature et filtrage, le webhook enregistre la livraison dans SQLite avant de répondre `202 accepted`. L’en-tête `X-GitHub-Delivery` est obligatoire pour ces événements. Une relivraison du même identifiant reçoit `202 duplicate`.

Un seul worker détient le verrou SQLite `queue.db.worker` et traite les jobs dans l’ordre de disponibilité. À l’arrêt, il termine le job en cours. Après un incident, les jobs `running` reprennent au démarrage dans la limite de cinq tentatives. Les erreurs réseau, les limitations de débit et les erreurs HTTP 5xx déclenchent un délai exponentiel aléatoire. Le worker respecte aussi les délais indiqués par GitHub. Les échecs définitifs passent en `dead`. La file conserve la catégorie d’erreur et le code HTTP éventuel dans `last_error`, et le détail du dernier essai en échec dans `last_error_detail`.

Une publication nécessite `NTREVIEW_PUBLISH=1` à la réception **et** au traitement, et, si `NTREVIEW_PUBLISH_REPOS` est définie, que le dépôt y figure aux deux moments. Retirer un dépôt de la liste arrête donc aussi la publication des jobs déjà en file. Avant l’appel GitHub, le job passe en `publishing`. Un refus explicite de GitHub (voir [les réserves](#avant-dactiver-la-publication)) l’en fait sortir, car rien n’a été publié. Si l’issue reste incertaine, le worker bloque toute autre publication de la même révision. Contrôlez les commentaires sur GitHub avant de traiter manuellement ces jobs. La vue « File » du dashboard les signale. Sans dashboard, ouvrez la base de la file en lecture seule et lancez la requête suivante.

```sql
SELECT id, delivery_id, status, attempts, last_error, last_error_detail, publication_key
FROM jobs WHERE status IN ('dead', 'publishing', 'quota_wait', 'cancelled');
```

La base utilise désormais le journal SQLite classique (`DELETE`) au lieu de WAL, comme `usage.db`, pour que le dashboard puisse la lire sans droit d’écriture sur le cache. Le changement s’applique au prochain démarrage du webhook. Si une autre connexion garde l’ancienne base WAL ouverte, la conversion peut échouer temporairement avec `SQLITE_BUSY` ; systemd relance le webhook après la fermeture du lecteur.

### Catégories d’erreur et détail du dernier échec

`last_error` garde une catégorie courte, éventuellement suivie du code HTTP (`http_5xx:502`). Le dashboard et les requêtes s’appuient sur elle. Seules `network`, `http_429`, `http_5xx`, `vibe_acp`, `timeout` et `rate_limit` déclenchent un nouvel essai automatique. Les autres catégories sont définitives.

- **GitHub et réseau** : `network`, `http_429`, `http_5xx`, `http_4xx`, `github_auth`, `github_not_found`, `rate_limit`, `timeout`.
- **Vibe** : `vibe_acp` pour une connexion perdue, `acp_protocol` pour une erreur JSON-RPC renvoyée par `vibe-acp`, `terminal` pour une authentification refusée ou un modèle inattendu, `quota_exhausted` pour un quota local définitif.
- **Review** : `diff_too_large`, `session_timeout`, `review_deadline`, `invalid_submission` (aucune proposition valide dans une session et au moins une mal formée, ou des propositions contradictoires), `missing_submission` (session terminée sans proposition), `invalid_verdict` (vérification sans verdict valide), `model_stopped` (arrêt du modèle, refus ou limite de tokens), `repo_config` (`.ntreview.yml` invalide ou chemin ignoré dans le diff).
- **Environnement** : `git` pour une commande Git en échec ou un objet absent du miroir, `filesystem` pour une erreur de fichier (droits, disque plein), `parse_error` pour un JSON illisible. Pour une commande Git, seule sa sortie d’erreur compte, jamais la ligne de commande : une coupure réseau donne `network`, un accès refusé `github_auth`, un dépôt introuvable `github_not_found`, un disque plein `filesystem`.
- **Repli** : `review_failed` pour une review en échec sans cause identifiée. Le rapport enregistré en donne le message. `unknown` reste réservé à une erreur que rien n’identifie.

`last_error_detail` décrit le dernier essai en échec, en JSON : nom de l’erreur, message tronqué à 500 caractères, `errorCode` ou code de sortie, statut HTTP et cause éventuelle. Il ne contient jamais de pile d’appels. Avant l’enregistrement, puis à chaque lecture, NTReview masque les jetons GitHub (`ghs_`, `ghp_`, `github_pat_`…), les en-têtes `Authorization`, les identifiants dans les URL (`x-access-token:…@`), les clés privées, les paires `clé=valeur` sensibles et les longues chaînes opaques, sauf les SHA Git et les UUID. Les répertoires personnels deviennent `~`. Ce masquage reste une protection de dernier recours : le message peut citer un chemin ou un nom de fichier de la PR. Le détail disparaît dès que `last_error` ne décrit plus un échec : job terminé, annulé, mis en attente par un quota ou le garde-fou du forfait, ou relancé manuellement. Un job `done` garde seulement la catégorie de son dernier essai en échec.

Le worker écrit la même information dans son journal au moment de l’échec, sur une seule ligne, par exemple `job 12: dead (invalid_submission) - ReviewFailedError [code=invalid_submission]: No valid finding submitted` pour une session dont la seule proposition est mal formée.

Au premier démarrage, le webhook ajoute la colonne aux bases existantes. Les jobs plus anciens restent sans détail. Tant que le webhook n’a pas redémarré, le dashboard lit l’ancienne base sans cette colonne.

## Administration de la file depuis le dashboard

La vue « File » (`#/file`) liste au plus 200 jobs, les plus récents en premier, avec le dépôt, la PR, le statut, les tentatives, les relances manuelles, les dates et la catégorie d’erreur. Pour un job en échec (`dead`), en attente d’un nouvel essai (`pending`) ou à la publication incertaine (`publishing`), « Détail du dernier échec » déplie sous la catégorie le détail masqué décrit [plus haut](#catégories-derreur-et-détail-du-dernier-échec), affiché comme du texte. Ce détail reste du texte libre : `/api/queue` ne le renvoie qu’à un administrateur ou à une requête locale, en loopback direct ou par la route `.localhost` de Nook. Un lecteur anonyme sur le réseau local ou Tailscale voit seulement la catégorie. **Avec Docker Compose, aucune requête n’est locale**, même par `https://dashboard.ntreview.localhost` : le conteneur voit la passerelle Docker, que NTReview ne considère pas comme sûre, puisqu’une route LAN arrive par elle aussi. Pour lire le détail, configurez le [secret administrateur](#administration-de-la-file-depuis-le-dashboard) (`NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE`, voir [deploy/README.md](deploy/README.md)) et connectez-vous dans la vue « File ». La vue n’affiche jamais la charge utile du webhook ni de message d’erreur non masqué. Le bouton « Actualiser » relit la file, qui se recharge aussi toutes les 10 secondes.

- **Annuler** concerne les jobs en attente, reportés ou en cours. Le worker interrompt alors la session Vibe en cours. Il refuse ensuite de passer le job en `publishing`, et aucun résultat ne remplace l’annulation.
- **Relancer** concerne les jobs en échec (`dead`) ou annulés. Les tentatives repartent de zéro, dans la limite de dix relances par job. Le mode de publication capturé à la réception est conservé. Une publication exige donc toujours aussi `NTREVIEW_PUBLISH=1` au traitement.
- Un job en `publishing` ou ayant déjà commencé une publication n’est jamais annulé ni relancé. Vérifiez GitHub. Seule exception : un job dont GitHub a refusé la publication (`publication_refused:…`) peut être relancé, puisque rien n’a été publié.

Le dashboard n’écrit jamais `queue.db`. Il dépose chaque demande dans `queue-admin.db`, dans son propre répertoire de données. Le webhook, seul propriétaire de la file, applique la demande en une seconde environ et indique son résultat : appliquée, refusée ou expirée. Une demande non traitée dans les 10 minutes expire, par exemple quand le webhook est arrêté. Le service du dashboard garde ainsi ses droits limités.

Les écritures exigent un jeton CSRF, une en-tête `Origin` identique à l’adresse du dashboard **et** un administrateur.

- **Local** (`NTREVIEW_DASHBOARD_ADMIN=local`, par défaut) : connexion directe en loopback, ou route HTTPS `.localhost` de Nook quand chaque saut `X-Forwarded-For` est en loopback. Caddy remplace cet en-tête par l’adresse réelle du client. Les routes LAN et Tailscale ne sont jamais considérées comme locales.
- **Secret dédié** : `NTREVIEW_DASHBOARD_ADMIN_TOKEN_FILE` désigne un fichier `0600` contenant au moins 32 caractères. Il se saisit dans la vue « File » et ouvre une session administrateur de 30 minutes, renouvelée à la connexion. La saisie est refusée en HTTP sur le réseau local et limitée à cinq échecs par 10 minutes. Le secret ne figure ni dans l’URL, ni dans la page, ni dans les journaux. Seule son empreinte SHA-256 reste en mémoire.
- `NTREVIEW_DASHBOARD_ADMIN=token` exige le secret même en local. `off` rend la file en lecture seule.

Un accès anonyme par le réseau local reste donc en lecture seule. Tout processus local du même poste peut en revanche administrer la file en mode `local`.

## Exécution en bac à sable

Pour trancher une alerte, GLM peut écrire un court script et l’exécuter sur la révision relue, au lieu de raisonner sur le code. Le script est doublement non fiable : une PR peut orienter le modèle qui l’écrit, et il s’exécute sur les fichiers de cette PR. Il ne tourne donc jamais dans NTReview ni dans son conteneur.

- **Activation :** un dépôt l’active avec `execution: true` dans son [`.ntreview.yml`](#configuration-par-dépôt-ntreviewyml), lu sur la branche de base, et l’opérateur doit avoir lancé un runner. Le code d’une PR venant d’un fork n’est jamais exécuté. En local, `ntreview review --execute` l’active sans réglage du dépôt.
- **Outil :** pendant la vérification, GLM dispose de `run_code` (`python` ou `typescript` exécuté par Bun), trois fois au plus, 60 secondes chacune. Le script s’exécute à la racine d’une copie de la révision et peut importer les fichiers modifiés. GLM reçoit le code de sortie et les 4 000 premiers caractères de chaque sortie. Un résultat obtenu ainsi compte comme une preuve directe. Le rapport compte les exécutions dans `verification.runs`.
- **Runner :** `ntreview runner` tourne sur l’hôte, hors de Docker, et écoute sur `.ntreview/runner/runner.sock` (mode 0660), protégé par un jeton créé au premier lancement dans `.ntreview/runner/token` (mode 0600). Le conteneur du webhook y accède par le dossier `.ntreview` déjà monté. Il ne reçoit jamais le `.env` du webhook.
- **Isolation par défaut, `sbx` :** une micro-VM [Docker Sandboxes](https://docs.docker.com/sandboxes-cli/) par job, avec son propre noyau, créée sans dossier de l’hôte et avec tous les hôtes refusés (`--deny-network "**"`), puis supprimée à la fin du job. Le script s’exécute avec un environnement vide (`env -i`). Le proxy de sbx ne peut donc injecter aucun identifiant, et un script ne voit même pas les jetons de remplacement de la VM. Le modèle `ntreview-runner:1`, construit par `scripts/sandbox-template.sh`, ajoute Bun, `jsonschema` et `pyyaml` : la construction est la seule étape qui accède au réseau.
- **Repli, Docker et gVisor :** `--backend docker` lance un conteneur par exécution, sans réseau, en lecture seule, sans capacité, avec un utilisateur sans droits et des limites de mémoire, de CPU et de processus. Il utilise le runtime `runsc` de [gVisor](https://gvisor.dev/docs/user_guide/install/) par défaut, car `runc` partage le noyau de l’hôte avec le code exécuté.

Mise en place sur l’hôte, Debian 13 ou autre :

```bash
# KVM (Intel VT-x activé dans le BIOS) et l’utilisateur dans le groupe kvm.
sudo usermod -aG kvm "$USER"
# Docker Sandboxes : https://docs.docker.com/sandboxes-cli/install/ (Ubuntu 24.04 et plus
# officiellement ; sur Debian 13, l’installation pour Ubuntu fonctionne en général), puis :
sbx login
scripts/sandbox-template.sh
# Le runner, en service utilisateur :
cp deploy/ntreview-runner.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now ntreview-runner
```

Sur la machine du runner, n’enregistrez aucun secret dans sbx (`sbx secret ls` doit rester vide) et ne connectez pas `gh` : même si une règle réseau était mal réglée, le proxy n’aurait rien à injecter. Avec Docker Compose, renseignez ensuite `NTREVIEW_RUNNER_SOCKET=/app/.ntreview/runner/runner.sock` et `NTREVIEW_RUNNER_TOKEN_FILE=/app/.ntreview/runner/token` dans `.env`, puis relancez le webhook.

## Configuration par dépôt (`.ntreview.yml`)

Un dépôt peut placer un fichier `.ntreview.yml` à sa racine. Voir l’[exemple commenté](deploy/ntreview.example.yml). NTReview le lit **dans la branche de base**, jamais dans la PR. Le webhook utilise la pointe de la branche cible récupérée pour la review. La CLI lit la révision `--base`, ou `--config-rev REV` pour une autre révision de confiance, et `--no-repo-config` désactive le fichier. Une PR qui modifie `.ntreview.yml` ne change donc pas sa propre review. Le fichier est lu comme un objet Git ordinaire, sans checkout ni exécution de code du dépôt. Les liens symboliques et les sous-modules sont refusés.

| Clé | Effet et bornes |
| --- | --- |
| `version` | Obligatoire, vaut `1` |
| `models.review` | Modèle Vibe de la première passe, parmi les modèles autorisés et `NTREVIEW_ALLOWED_MODELS` si défini |
| `models.verify` | `zai-glm-5-3` ou `zai-glm-5-3-flash` : la vérification reste sur GLM |
| `deepseek.threshold` | Seuil de la seconde passe automatique, de 1 à 100 000 lignes, 300 par défaut |
| `max_findings` | De 1 à 20, sans dépasser le plafond global |
| `execution` | `true` pour laisser GLM exécuter des scripts en [bac à sable](#exécution-en-bac-à-sable), si un runner est en place |
| `skills` | Listes intégrées `java`, `kotlin`, `typescript`, `minecraft`. Rien n’est chargé depuis le dépôt |
| `rules` | 20 règles au maximum, 300 caractères, sur une ligne. Ajoutées aux prompts de review et de vérification |
| `ignore` | 50 motifs au maximum, ancrés à la racine. `*` et `?` dans un segment, `**` pour des dossiers |

Les fichiers ignorés sont retirés du diff avant le plafond de taille et ne comptent pas pour le seuil DeepSeek. Ils sont aussi retirés de la copie de travail, donc des consultations, des extraits de tests et des conditions associées. NTReview vérifie que Git et son propre filtre donnent le même résultat. En cas de divergence, la review est refusée. Le rapport résume la configuration dans `repoConfig` et compte les fichiers exclus dans `snapshot.ignored`.

L’analyse reste stricte : seul un sous-ensemble de YAML est accepté, sans ancres, alias, balises, blocs multilignes ni documents multiples. Le fichier est limité à 16 Ko et 400 lignes. Une clé inconnue ou une valeur hors bornes fait échouer la review avec `status: "error"`, sans session de modèle. Le fichier ne peut ni activer la publication, ni lever une limite, ni désactiver la vérification. `NTREVIEW_MODEL`, `NTREVIEW_VERIFY_MODEL` et les options de la CLI priment sur ses modèles.

## Suivi du forfait Vibe et limites locales

Le dashboard affiche le dernier relevé du **compte Vibe entier**. Après chaque session, NTReview demande le pourcentage consommé, la date de renouvellement et l’état du dépassement payant via `_account/read`. Il conserve ces valeurs et la date du relevé. Si la lecture échoue, le dernier relevé reste daté. Pour l’actualiser sans envoyer de prompt, lancez `bun run budget`.

> **Ne pas activer `NTREVIEW_QUOTA_*` pour l’instant.** Le [garde-fou du forfait](#garde-fou-du-forfait-vibe) est la protection à utiliser. Avant d’activer un plafond de tokens, il reste à :
>
> - compter les vérifications des nouvelles alertes et le travail de la dernière session dans l’estimation préalable ;
> - remplacer les constantes par des valeurs réalistes pour chaque modèle ;
> - facturer une estimation prudente aux sessions perdues sans mesure ;
> - pouvoir réinitialiser une PR : une seule mesure inconnue bloque définitivement son plafond `NTREVIEW_QUOTA_PR_TOKENS`, y compris pour les pushes suivants.

Les **limites locales** portent sur les sessions NTReview enregistrées dans la même base. Elles sont désactivées par défaut. Définissez un entier positif pour chaque limite souhaitée puis redémarrez le webhook. Une configuration invalide bloque le démarrage.

- `NTREVIEW_QUOTA_DAILY_TOKENS` couvre le webhook et les reviews CLI de la journée UTC. Le webhook reporte les jobs à minuit UTC. Une tentative sans appel modèle est restituée. Une tentative déjà entamée compte et la review reprend depuis le début. La CLI s’arrête immédiatement si la limite est atteinte.
- `NTREVIEW_QUOTA_PR_TOKENS` couvre toutes les révisions d’une même PR GitHub. À épuisement, le job passe en `dead` même si le quota quotidien est également épuisé.
- Avant le premier appel, NTReview estime les sessions déjà prévues : lots, seconde passe attendue et anciennes propositions à revérifier. Cette estimation est grossière et optimiste. Il compte un token pour 4 caractères de diff, plus 40 000 par review et 10 000 par vérification, sauf pour la dernière session. Si le solde ne suffit pas, **aucun modèle n’est appelé** : le job attend minuit UTC, ou passe en `dead` si même une journée entière ou le solde de la PR ne suffit pas. Les vérifications de nouvelles alertes ne sont pas comptées : une review acceptée peut donc encore épuiser le plafond avant la fin.
- Une review qui épuise à elle seule une journée entière passe en `dead` au lieu de recommencer chaque jour depuis le premier lot.
- Le contrôle précède aussi chaque session de review et de vérification. La session en cours peut dépasser la limite. Les plafonds locaux sont indépendants du pourcentage Vibe. Sans [garde-fou](#garde-fou-du-forfait-vibe), le relevé du forfait reste informatif.
- Chaque session compte une fois, y compris les tentatives échouées dont les mesures sont disponibles. Les tokens hors cache valent `totalTokens - cachedReadTokens`. À défaut de réponse chiffrée, NTReview utilise la dernière notification cumulative de la session à prompt unique. Une mesure manquante rend le total inconnu et suspend les appels soumis à la limite concernée. Un arrêt brutal avant réception des compteurs peut empêcher l’enregistrement de cette session.

## Garde-fou du forfait Vibe

Sans variable, le garde-fou est **inactif**. Le modèle [env.example](deploy/env.example) fournit les valeurs conseillées pour un compte partagé avec un usage personnel :

```sh
NTREVIEW_PLAN_RESERVE_PERCENT=30      # pause à partir de 70 % consommés
NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT=60  # plus de DeepSeek à partir de 60 %
NTREVIEW_PLAN_MAX_AGE_SECONDS=900     # relevé relu au-delà de 15 minutes
NTREVIEW_PLAN_ON_UNKNOWN=pause        # pas de relevé fiable, pas de review
```

Il s’active dès qu’un des deux seuils est défini, côté webhook comme côté CLI. Une valeur invalide bloque le démarrage. NTReview ne modifie aucun paramètre du compte Vibe et ne bascule vers aucune offre payante.

| Variable | Rôle |
| --- | --- |
| `NTREVIEW_PLAN_RESERVE_PERCENT` | Réserve personnelle, de 0 à 90 %. Les reviews s’arrêtent à partir de `100 − réserve` % du forfait |
| `NTREVIEW_PLAN_DEEP_CUTOFF_PERCENT` | À partir de ce pourcentage, de 1 à 100, plus de passe DeepSeek automatique ni manuelle |
| `NTREVIEW_PLAN_MAX_AGE_SECONDS` | Âge maximal du relevé avant relecture, 900 s par défaut, de 60 à 86 400 |
| `NTREVIEW_PLAN_ON_UNKNOWN` | Sans relevé exploitable : `pause` par défaut, ou `continue` sans passe approfondie |

- Avant chaque job, NTReview consulte le dernier relevé du compte. S’il manque, s’il dépasse l’âge maximal ou s’il précède un renouvellement déjà passé, NTReview relit le forfait via `_account/read` **sans envoyer de prompt**. La relecture a lieu au plus une fois par minute.
- À partir de `100 − réserve` %, ou à 100 % même sans réserve, le webhook reporte le job en `quota_wait` jusqu’à la date de renouvellement annoncée plus une minute. À défaut de date, il retente après 15 minutes. La tentative non consommée est restituée. La CLI s’arrête avec le code 1 sans appeler de modèle.
- Au-delà du seuil DeepSeek, la seconde passe est sautée et le rapport l’indique dans `review.routing.secondPassSkipped`. Une demande `/review deep` est reportée jusqu’au renouvellement au lieu de produire une review simple en double. Ce seuil ne concerne jamais la vérification GLM.
- Le contrôle est refait **avant chaque session**, reprises et vérifications comprises, avec le dernier relevé. Si la réserve est atteinte en cours de review, aucune session de plus n’est lancée et le job est reporté en `quota_wait` jusqu’au renouvellement. La review reprendra du début et la tentative est comptée. La CLI s’arrête avec le code 1.
- Si DeepSeek est configuré comme modèle principal et que le seuil est atteint, la review échoue explicitement avant tout appel modèle (`DeepSeek pass disabled`) au lieu de tourner à vide ou de changer silencieusement de modèle. Le job passe en `dead` et pourra être relancé après renouvellement ou sur un nouveau push.
- Les limites locales (`NTREVIEW_QUOTA_*`) restent appliquées indépendamment. Quand la CLI et le webhook ont chacun une politique, la CLI retient la valeur la plus stricte de chaque réglage.
- Chaque décision est enregistrée dans `usage.db` avec son motif, le pourcentage, la date du relevé et la reprise prévue. Les 200 dernières décisions et les 200 derniers relevés du forfait sont conservés. La synthèse du dashboard affiche la politique et la dernière décision. La vue « File » affiche les jobs reportés et leur prochain essai.

Le dashboard lit `GET /api/quotas` pour la synthèse et `GET /api/quotas?review=NeoTamia%2FNTReview%2342` pour le détail d’une PR. Les rapports historiques importés alimentent les indicateurs du dashboard sans modifier les quotas. Les personnes ayant accès au dashboard voient aussi le relevé du forfait.
