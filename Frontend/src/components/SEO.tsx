import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import seo from '../config/seo-routes.json';

const routes: Record<string, { title: string; description: string }> = seo.routes;

function setMeta(attribute: 'name' | 'property', key: string, content: string) {
  let meta = document.querySelector<HTMLMetaElement>(`meta[${attribute}="${key}"]`);
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute(attribute, key);
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', content);
}

/**
 * Balises de la page courante pendant la navigation. Au premier chargement, le
 * HTML les porte déjà (scripts/prerender-head.mjs, même source :
 * src/config/seo-routes.json). Toute page absente du fichier est en noindex.
 */
function SEO() {
  const { pathname } = useLocation();
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;

  useEffect(() => {
    const route = routes[path];
    const title = route?.title ?? seo.siteName;
    document.title = title;
    setMeta('property', 'og:title', title);
    setMeta('name', 'robots', route ? 'index, follow, max-image-preview:large' : 'noindex, nofollow');

    let canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!route) {
      canonical?.remove();
      return;
    }
    if (!canonical) {
      canonical = document.createElement('link');
      canonical.rel = 'canonical';
      document.head.appendChild(canonical);
    }
    const url = `${seo.siteUrl}${path}`;
    canonical.href = url;
    setMeta('property', 'og:url', url);
    setMeta('name', 'description', route.description);
    setMeta('property', 'og:description', route.description);
  }, [path]);

  return null;
}

export default SEO;
