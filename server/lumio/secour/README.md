# Lumio Secour (moteur intégré)

Fork de [WAStream](https://gitlab.com/10ho/wastream) v3.9.1 (licence MIT, voir `LICENSE`), transformé en moteur interne du serveur Lumio.

Changements par rapport à WAStream :

- plus d'addon Stremio : routes Stremio, page de configuration, tableau de bord web, images et vidéos supprimés ;
- API privée `/lumio/*` (`lumio_secour/api/lumio.py`) protégée par `LUMIO_API_KEY`, à l'écoute seulement sur 127.0.0.1 ;
- la clé AllDebrid arrive à chaque appel (`X-Debrid-Key`), elle n'est jamais enregistrée ; le jeton TMDB peut venir du serveur Lumio (`X-Tmdb-Key`) ;
- TMDB : clé v3 ou jeton v4 acceptés ;
- package renommé `lumio_secour`, `selectolax<1` (l'API utilisée a été retirée de selectolax 1.0).

Lancé par `server.js` (voir `../README.md`). Les réglages possibles sont listés dans `settings.example.env` :
dans le compose de Lumio, ajoute le préfixe `SECOUR_` (ex. `SECOUR_WAWACITY_URL`).

## Mise à jour du 29 novembre 2026
- Sources Wawacity, Free-Telecharger, Movix, Zone-Telechargement, Darki-API et WASource reprises de Wacustom 1.5.2
  (fork MIT de WAStream, github.com/dydy13014/wacustom) : pages lues 8 à la fois au plus, pages en échec signalées,
  année TMDB vide corrigée, tâches de fond qui ne disparaissent plus (`utils/tasks.py`), appel AllDebrid encodé proprement.
- Zone-Telechargement (zone-telechargement.org, sans www) et Webshare (webshare.cz) actifs par défaut ;
  `ZONE_TELECHARGEMENT_COOKIE` facultatif.

## Mise à jour du 16 décembre 2026
- Livres, BD et mangas sur Zone-Telechargement (essai, code original Lumio) : `scrapers/zone_telechargement/books.py`
  et la route `GET /lumio/books?q&kind`. Recherche dans tout le site, fiches des rubriques livres / BD / mangas,
  liens lus avec le lecteur des films (même gabarit de page).
