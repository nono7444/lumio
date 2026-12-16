# ——— Lumio : livres, BD et mangas sur Zone-Telechargement (essai) ———
# WAStream ne lit que les films, séries et animes. Ici : recherche dans tout le site, on garde les fiches dont
# l'adresse est dans une rubrique livres / BD / mangas, puis on lit leurs liens comme pour un film
# (même gabarit de page). Code original Lumio, construit sur le lecteur Zone-Telechargement du fork.
import asyncio
import html
import re
from typing import Dict, List, Optional
from urllib.parse import urlparse

from selectolax.parser import HTMLParser

from lumio_secour.config.settings import settings
from lumio_secour.scrapers.zone_telechargement.base import BaseZoneTelechargement
from lumio_secour.utils.http_client import http_client
from lumio_secour.utils.logger import scraper_logger

# Rubriques des livres dans l'adresse d'une fiche (« /ebooks/1234-titre.html », « /mangas/… », « /bd/… »)
BOOK_PATH = re.compile(r"/(e-?books?|livres?|mangas?|scans?|bd|bandes?-dessinees?|comics?|journaux|magazines?|audio-?books?|livres-audio)[^/]*/", re.I)
KIND_PATH = {
    "mangas": re.compile(r"manga|scan", re.I),
    "bd": re.compile(r"\bbd\b|bande|comic", re.I),
    "comics": re.compile(r"comic|\bbd\b|bande", re.I),
    "livres": re.compile(r"e-?book|livre(?!s?-audio)|roman", re.I),
    "audio": re.compile(r"audio", re.I),
}


class BookScraper(BaseZoneTelechargement):
    async def _search_urls(self, query: str) -> List[str]:
        base = (settings.ZONE_TELECHARGEMENT_URL or "").rstrip("/")
        if not base:
            return []
        urls: List[str] = []
        headers = {"Referer": f"{base}/", **BaseZoneTelechargement._auth_headers()}
        # 1) Le moteur du site sans catégorie, 2) la recherche classique du site (DLE)
        attempts = [
            (f"{base}/engine/ajax/controller.php", {"mod": "filter", "catid": "0", "q": query, "art": "0", "AiffchageMode": "0", "inputTirePar": "0", "cstart": "0"},
             {"X-Requested-With": "XMLHttpRequest", **headers}),
            (f"{base}/index.php", {"do": "search", "subaction": "search", "story": query}, headers),
        ]
        for url, params, hdrs in attempts:
            try:
                response = await http_client.get_source("Zone-Telechargement", url, base, params=params, headers=hdrs)
            except Exception as e:
                scraper_logger.error(f"[Zone-Telechargement] Livres : recherche impossible ({type(e).__name__}: {e})")
                continue
            if response.status_code != 200:
                scraper_logger.debug(f"[Zone-Telechargement] Livres : HTTP {response.status_code} sur {url}")
                continue
            page_url = str(getattr(response, "url", "") or base)
            for node in HTMLParser(response.text).css("a[href]"):
                full = self._internal_url(html.unescape(node.attributes.get("href", "")), page_url, base)
                if full and re.search(r"/\d+-[^/]+\.html$", urlparse(full).path, re.I) and BOOK_PATH.search(urlparse(full).path):
                    urls.append(full)
            if urls:
                break
        return list(dict.fromkeys(urls))

    @staticmethod
    def _page_title(page_html: str, url: str) -> str:
        parser = HTMLParser(page_html)
        # Titre de la fiche tel qu'affiché (grand texte en tête de page)
        for node in parser.css("div[style]"):
            if "font-size:24px" in re.sub(r"\s+", "", node.attributes.get("style", "").lower()):
                text = node.text(strip=True)
                if text:
                    return text
        for sel in ("h1", "meta[property='og:title']", "title"):
            node = parser.css_first(sel)
            if node:
                text = node.attributes.get("content") if node.tag == "meta" else node.text(strip=True)
                if text:
                    return re.sub(r"\s*[-|»].*zone.*$", "", text.strip(), flags=re.I)
        slug = urlparse(url).path.rsplit("/", 1)[-1]
        return re.sub(r"^\d+-|\.html$", "", slug).replace("-", " ")

    def _collect_book_pairs(self, page_html: str) -> List[Dict]:
        """Liens d'hébergeurs d'une fiche : avec ou sans ligne « release » (un livre n'en a pas toujours)."""
        parser = HTMLParser(page_html)
        pairs: List[Dict] = []
        blocks = list(parser.css("div.postinfo"))
        if not blocks and parser.body is not None:
            blocks = [parser.body]
        for block in blocks:
            release = None
            host = None
            for kind, value in self._extract_content_markers(block, "movie"):
                if kind == "release":
                    release = value
                    host = None
                elif kind == "host":
                    host = value
                elif kind == "link" and host:
                    link_url, label = value
                    pairs.append({"hoster": host, "release": release, "label": label, "_link_url": link_url})
        return pairs

    async def _page(self, url: str, page_cache: Dict) -> Optional[Dict]:
        page_html = await self._fetch(url, page_cache)
        if not page_html:
            return None
        pairs = self._collect_book_pairs(page_html)
        resolved = await asyncio.gather(*[self._resolve_zoneurs(p["_link_url"], p["hoster"]) for p in pairs[:12]], return_exceptions=True)
        links = []
        for p, r in zip(pairs, resolved):
            if isinstance(r, str) and r:
                links.append({"link": r, "hoster": p["hoster"].title(), "release": p["release"], "label": p["label"]})
        return {"title": self._page_title(page_html, url), "page": url, "path": urlparse(url).path, "links": links}

    async def search_books(self, query: str, kind: Optional[str] = None, limit: int = 12) -> Dict:
        urls = await self._search_urls(query)
        if kind in KIND_PATH:
            wanted = [u for u in urls if KIND_PATH[kind].search(urlparse(u).path)]
            urls = wanted or urls
        page_cache: Dict = {}
        pages = await asyncio.gather(*[self._page(u, page_cache) for u in urls[:limit]], return_exceptions=True)
        items = [p for p in pages if isinstance(p, dict) and p.get("links")]
        return {"found": len(urls), "items": items}
