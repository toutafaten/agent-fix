# WASSLA AI Agent – analyse de menus avec validation avant envoi en base

Photos de menu -> IA (Gemini ou OpenAI) -> écran de relecture -> vous validez -> écriture dans MySQL.

## Installation
1. `npm install`
2. Copiez `.env.example` en `.env` (nom exact) et remplissez :
   - `GEMINI_API_KEY` (gratuite : https://aistudio.google.com/apikey)
   - `DB_*` : mêmes accès MySQL que le backend (base `wassla`)
   - `JWT_ACCESS_TOKEN_KEY` : même valeur que dans le `.env` du backend
   - `DEFAULT_MEAL_PICTURE` : URL d'une image par défaut pour les plats
3. `npm run test:gemini` : liste les modèles accessibles avec votre clé. Reportez le bon nom dans `GEMINI_MODEL`.
4. `npm start` puis ouvrez http://localhost:4100 et connectez-vous avec votre compte admin WASSLA.

## Sources acceptées
Photos du menu, image d'un QR code (le lien qu'il contient est lu), lien web (page de menu, PDF ou image en ligne), PDF (Gemini uniquement), Excel (.xlsx), CSV, texte collé, captures collées avec Ctrl+V. Plusieurs sources peuvent être mélangées.
- Les liens sont téléchargés par le serveur avec un filtre qui refuse les adresses internes (localhost, réseau local).
- Une page qui ne se charge que par JavaScript n'est pas lisible : utilisez des captures d'écran.
- Photos des plats : l'IA repère les photos sur le menu et le serveur les recadre ; vous pouvez les changer, les retirer ou les appliquer à toute une section avant de valider.

## Utilisation
Déposez les photos > Analyser > relisez les onglets (Restaurant, Horaires, Plats, Points à vérifier) > corrigez > « Valider et envoyer en base ».
Test sans interface : `npm run analyze -- menu1.jpg menu2.png > resultat.json`, puis « Charger un JSON » dans la page.

## Ce qui est écrit en base (une seule transaction : tout ou rien)
Nouveau restaurant : Users (partner) + Accounts + Partners (mot de passe haché), Restaurants (état `subscriptionFilling`, comme l'ajout admin), RestaurantCandidacies, Schedules, RestaurantPhoneNumbers, RestaurantCategories, Meals (état `accepted`).
Restaurant existant : uniquement des plats (les doublons nom + catégorie sont ignorés).

## Limites connues
- Photos d'un fichier Excel : non extraites (seul le texte est lu).
- Les photos de plats d'un menu papier sont souvent des photos de section (une pour tous les burgers) : elles sont marquées « photo de la section ».
- Promotions, formules et suppléments sont affichés mais pas enregistrés (pas de table WASSLA correspondante).
- Jours fermés non gérés par `Schedules` : un jour vide garde 08:00-17:00.
- Photo du restaurant : lue sur la page web (image de couverture) ou repérée par l'IA sur une capture ; sinon ajoutez-la à la main dans la zone Restaurant. Elle est enregistrée à la création d'un nouveau restaurant, dans la colonne de `Restaurants` indiquée par `RESTAURANT_PICTURE_COLUMN` (détection automatique : picture, image, photo, cover). Un menu papier sans photo du restaurant n'en donne pas.
- La position GPS n'est calculée que si `GOOGLE_MAPS_API_KEY` est renseignée.
- Un plat à plusieurs tailles devient un plat par taille (« Pizza Grande », « Pizza Petite »).
- Le code n'a pas pu être exécuté contre votre base : faites un premier essai sur une base de test.
