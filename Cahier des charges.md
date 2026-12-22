# Cahier des Charges Fonctionnel et Technique : Application de Gestion de Collection Urban Rivals

## 1. Vision Générale et Objectifs du Système

Le présent document établit le cahier des charges fonctionnel et technique pour la conception et le développement d'un outil de gestion centralisé de cartes du jeu de cartes à collectionner Urban Rivals. L'application a pour objet d'automatiser l'extraction, la structuration, le suivi et la mise à jour des cartes du jeu à partir d'injections de fichiers HTML exportés de la plateforme officielle.

L'outil répond à un double enjeu stratégique pour le joueur et l'analyste :
- **Gestion du Catalogue Global (Master Database)** : Constituer un référentiel exhaustif et perpétuellement mis à jour de toutes les évolutions et variantes de cartes existantes, incluant leurs caractéristiques de combat, leur valeur marchande et leurs restrictions de compétition.
- **Suivi de la Collection Personnelle (User Inventory)** : Permettre à un joueur d'importer l'état de son inventaire personnel afin de connaître la quantité exacte de cartes possédées pour chaque niveau d'évolution, d'évaluer la valeur totale de son patrimoine en Clintz et d'identifier ses cartes manquantes.

---

## 2. Modélisation du Domaine et Spécifications des Données

### 2.1 Définition de l'Unicité d'une Carte

Dans l'univers Urban Rivals, un personnage possède plusieurs niveaux d'évolution (représentés par des étoiles). Chaque niveau d'évolution modifie les illustrations, la puissance, les dégâts, le pouvoir débloqué et le statut au marché.

Afin de garantir l'intégrité de la base de données et d'éviter toute ambiguïté lors des rapprochements de données, l'unicité stricte d'une entrée dans la base est définie par la combinaison clé suivante :

\\[\text{Clé Primaire Composée} = (\text{Clan}, \text{Nom du Personnage}, \text{Niveau en Étoiles})\\]

### 2.2 Dictionnaire des Données

Chaque enregistrement du système doit respecter le schéma de données défini dans le tableau ci-dessous :

| Champ | Type de Donnée | Contrainte | Description / Exemple |
| :--- | :--- | :--- | :--- |
| **Clan** | Chaîne de caractères | Obligatoire | Clan d'appartenance du personnage (ex. *All Stars*, *Fang Pi Clang*, *Junkz*). |
| **Nom du personnage** | Chaîne de caractères | Obligatoire | Identifiant nominal du personnage (ex. *Aamir*, *Raoul*, *Robb Cr*). |
| **Niveau (Étoiles)** | Entier positif (\\(1 \le n \le 5\\)) | Obligatoire | Niveau d'évolution spécifique exprimé en nombre d'étoiles acquises. |
| **Prix du market** | Entier / Flottant | Optionnel (Null) | Valeur en Clintz au marché (ex. 1 700 000 Clintz pour 1.7M). `Null` si non coté. |
| **Quantité possédée** | Entier positif (\\(\ge 0\\)) | Obligatoire | Nombre d'exemplaires de ce niveau d'évolution présents dans la collection. |
| **Puissance** | Entier (\\(1 \le p \le 10\\)) | Obligatoire | Statistique brute de puissance du personnage à ce niveau. |
| **Dégâts** | Entier (\\(1 \le d \le 10\\)) | Obligatoire | Statistique brute de dégâts infligés par le personnage. |
| **Pouvoir** | Chaîne de caractères | Obligatoire | Capacité spéciale active du personnage (ex. *Pouvoir au niveau 3*, *Stop Pouvoir Adv.*). |
| **Bonus** | Chaîne de caractères | Obligatoire | Effet passif accordé par le Clan (ex. *-2 Puissance Adv., Min 1*). |
| **Statut Tournoi** | Énumération | Obligatoire | Statut d'autorisation compétitive en Tournoi officiel. |
| **Statut EFC** | Énumération | Obligatoire | Statut d'autorisation et de restriction dans le mode ELO Fight Club. |

---

## 3. Spécifications du Parser HTML et Cartographie DOM

L'outil doit intégrer un moteur d'analyse syntaxique (parser HTML) capable de lire la structure des éléments DOM présents dans les fichiers HTML d'exportation de la plateforme.

### 3.1 Structure du Conteneur de Carte

Chaque carte est encapsulée dans un élément de liste HTML identifié par la classe `.ur-card-container`. Les données de la carte sont structurées dans les sous-composants suivants :

- `li.ur-card-container` : Noeud racine de la carte.
  - `div.ur-card` : Conteneur principal avec les attributs `data-id`, `data-level`, `data-state`.
    - `div.card-top` : En-tête de la carte contenant l'image du clan (`img.card-clan`) et le nom du personnage (`a.card-name`).
    - `div.card-bottom` : Corps de la carte contenant :
      - `div.card-data-container` : Prix au marché en Clintz.
      - `div.card-progress` : Niveau d'étoiles (`i.fa-star.text-yellow`).
      - `div.card-power` & `div.card-damage` : Caractéristiques de combat.
      - `div.card-ability` & `div.card-bonus` : Pouvoir spécifique et Bonus de clan.
      - `div.card-bans` : Balises images indiquant les restrictions de compétition.

### 3.2 Règles d'Extraction des Champs

| Champ | Sélecteur DOM HTML / Attribut | RegEx & Logique de Transformation |
| :--- | :--- | :--- |
| **Clan** | `img.card-clan` (`alt` ou `src`) | Extraire l'attribut `alt` (ex. `"All Stars"`). Si indisponible, déduire de l'URL du fichier d'image. |
| **Nom** | `a.card-name` (`textContent`) | Nettoyer les espaces inutiles en début et fin de chaîne (`trim()`). |
| **Niveau** | `div.card-stars i.fa-star` ou `div.ur-card` (`data-level`) | Compter les balises `i` possédant la classe `text-yellow`, ou extraire la valeur de l'attribut `data-level`. |
| **Prix Market** | `div.card-data-container p` | Analyser le texte (ex. `"1.7M"`). Convertir les suffixes : `K` (\\(\times 1\,000\\)), `M` (\\(\times 1\,000\,000\\)). Si indisponible ou absente, attribuer `Null`. |
| **Pouvoir** | `div.card-ability span` | Extraire le texte descriptif du pouvoir à ce niveau précis. |
| **Bonus** | `div.card-bonus` | Extraire le texte du bonus de clan. |
| **Restrictions** | `div.card-bans img` | Inspecter la liste des images contenues dans le noeud des bannissements (voir Section 5). |

---

## 4. Spécifications des Modes d'Injection HTML

L'utilisateur doit pouvoir charger un ou plusieurs fichiers HTML dans le système selon deux cas d'usage distincts. L'application doit proposer une interface claire permettant de sélectionner le mode d'injection souhaité avant le traitement.

### 4.1 Mode 1 : Mise à jour de la Base de Données Globales (Upsert Master)

Ce mode est destiné à alimenter et maintenir à jour le catalogue général des cartes du jeu :
- **Mécanisme d'Upsert (Update or Insert)** : Pour chaque carte présente dans le fichier HTML analysé, le système interroge la base de données sur la clé tripartie `(Clan, Nom, Niveau)`.
- **Cas 1 (Nouvelle Carte)** : Si la carte n'existe pas dans le référentiel, elle est créée avec l'ensemble de ses caractéristiques (Clan, Nom, Niveau, Prix, Pouvoir, Bonus, Restrictions). Sa quantité possédée par défaut est initialisée à `0`.
- **Cas 2 (Carte Existante)** : Si la carte est déjà présente, ses caractéristiques variables sont immédiatement actualisées avec les valeurs lues dans le HTML :
  - Mise à jour du **Prix au market** (prise en compte des variations de cotation).
  - Mise à jour du **Pouvoir** et du **Bonus** (correctifs ou équilibrages du jeu).
  - Mise à jour des **Restrictions de compétition** (Tournoi et EFC).
  - *Remarque* : La quantité possédée par l'utilisateur reste inchangée lors de cette opération.

### 4.2 Mode 2 : Mise à jour de la Collection du Joueur (User Inventory Import)

Ce mode est réservé à l'actualisation du stock de cartes possédées par l'utilisateur connecté :
- **Ingestion du Stock** : Pour chaque carte détectée dans le fichier d'inventaire fourni par l'utilisateur, l'application recherche l'enregistrement correspondant dans la base de données générale.
- **Mise à jour des Quantités** : La quantité possédée pour le tuple `(Clan, Nom, Niveau)` est incrémentée du nombre d'exemplaires figurant dans l'import (ou définie à la valeur absolue du fichier si l'export représente l'intégralité du deck/collection).
- **Gestion des Cartes Orphelines** : Si le fichier d'inventaire contient une carte absente de la base générale, l'application crée automatiquement la fiche de la carte dans le catalogue maître tout en lui affectant sa quantité possédée.

---

## 5. Spécifications Complètes des Formats de Jeu et Bannissements

La gestion de la légalité des cartes en compétition constitue une fonction essentielle du système. Le parser doit interpréter la div `.card-bans` et catégoriser les statuts selon les règles officielles d'Urban Rivals.

### 5.1 Format Tournoi

Une carte peut présenter trois statuts distincts en Tournoi quotidien/officiel :

1. **Autorisée** : Aucune icône de bannissement Tournoi dans `.card-bans`.
2. **Bannie** : Présence de l'image `icon-tourney-ban.png` (Attribut alt: *"Banni par le staff du Tournoi"*).
3. **Interdite à son niveau max** : Présence de l'image `icon-tourney-ban-maxed.png` (Attribut alt: *"Évolution maximale interdite par le staff du Tournoi"*).

### 5.2 Format EFC (ELO Fight Club)

Le mode EFC applique des restrictions dynamiques basées sur les décisions du Staff et le vote hebdomadaire des joueurs. Le système doit interpréter les icônes suivantes :

| Statut EFC | Icône DOM HTML (`src` / `alt`) | Règle Métier Applicatif |
| :--- | :--- | :--- |
| **Autorisée** | Aucune icône EFC présente | La carte est jouable à ce niveau sans restriction. |
| **Bannie par le Staff** | `icon-efc-ban-staff.png` | Carte strictly interdite par l'administration du jeu. |
| **Bannie par le Vote** | `icon-efc-ban-vote.png` | Carte bannie suite au vote de la communauté de joueurs. |
| **Interdite au Niveau Max** | `icon-efc-ban-maxed.png` | Carte jouable aux niveaux inférieurs mais interdite à son niveau d'étoiles maximal. |
| **Bonus de Points Réduit** | `icon-efc-bonus-low.png` | Carte autorisée mais subissant un malus/réduction de points EFC. |

---

## 6. Spécifications d'Interface Utilisateur et Calculs Analytics

### 6.1 Tableau de Bord et Vue Grille

L'interface principale doit afficher un tableau dynamique et réactif récapitulant les éléments suivants pour chaque carte :
- Vignette visuelle & Clan
- Nom du personnage & Étoiles
- Prix du marché (avec formatage des grands nombres, ex. 1.7M Clintz)
- Quantité possédée (avec indicateur visuel de possession / carte manquante)
- Statuts synthétiques de restriction Tournoi et EFC (badges de couleur)
- Détail du Pouvoir et du Bonus

### 6.2 Modules de Filtrage et Recherche Multi-Critères

L'application doit fournir un panneau de filtres combinables en temps réel :
- **Filtre Texte** : Recherche instantanée sur le nom du personnage.
- **Filtre par Clan** : Menu déroulant multi-sélection des clans.
- **Filtre par Niveau** : Sélection par nombre d'étoiles (1 à 5).
- **Filtre de Collection** : *Toutes*, *Possédées (\\(\ge 1\\))*, *Manquantes (\\(= 0\\))*, *En double (\\(\ge 2\\))*.
- **Filtre de Restriction Tournoi** : *Autorisées*, *Bannies*, *Interdites Niveau Max*.
- **Filtre de Restriction EFC** : *Autorisées*, *Bannies Staff*, *Bannies Vote*, *Interdites Niveau Max*, *Bonus Réduit*.

### 6.3 Indicateurs Synthétiques (KPIs)

En haut de l'interface, un module de reporting calculera en direct :
- **Nombre total de cartes uniques en base**
- **Taux de complétion de la collection** (pourcentage de cartes possédées au moins une fois)
- **Valeur totale estimée de la collection en Clintz** :

\\[\text{Valeur Totale} = \sum_{i=1}^{N} (\text{Prix}_i \times \text{Quantité}_i)\\]

---

## 7. Architecture Technique et Recommandations d'Implémentation

### 7.1 Pile Technique Recommandée

- **Frontend** : Framework réactif moderne (React, Vue.js ou Web Components) avec interface responsive Tailwind CSS / Bootstrap.
- **Moteur HTML Parser** : DOMParser natif (JavaScript navigateur) ou Cheerio / BeautifulSoup (côté serveur / Python).
- **Stockage de Données** :
  - *Mode Local / Client-side* : IndexedDB ou LocalStorage pour une utilisation autonome en SPA (Single Page Application).
  - *Mode Serveur / Multi-utilisateurs* : Base de données relationnelle PostgreSQL ou SQLite, tirant parti de l'index unique composé `(clan, nom, niveau)`.

### 7.2 Validation et Traitement des Erreurs lors de l'Injection

- **Tolérance aux fichiers corrompus** : Si un fichier HTML ne contient pas la structure attendue `.ur-card-container`, l'application doit rejeter l'import avec un message d'erreur explicatif ("Aucune carte détectée dans le fichier HTML").
- **Journal d'Importation (Audit Log)** : À la fin de chaque traitement d'injection, l'application doit présenter un rapport succinct à l'utilisateur (ex. *35 cartes mises à jour, 4 nouvelles cartes créées, 12 cartes ajoutées à la collection*).

***