(function (root) {
  function publicUrl(raw) {
    try {
      const url = new URL(String(raw || '').trim());
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !host.includes('.') || /^[\d.]+$/.test(host) ||
          /(^|\.)(localhost|local|internal|onion|example|invalid)$/.test(host)) return '';
      return url.href;
    } catch { return ''; }
  }

  function citations(annotations) {
    const source = Array.isArray(annotations) ? annotations : [];
    const seen = new Set();
    return source.flatMap(item => {
      const entry = item?.url_citation || item;
      const url = publicUrl(entry?.url);
      if (!url || seen.has(url)) return [];
      seen.add(url);
      return [{ url, title: String(entry.title || new URL(url).hostname).slice(0, 130) }];
    }).slice(0, 6);
  }

  function directImage(raw) {
    const url = publicUrl(raw);
    return url && /\.(?:png|jpe?g|webp|gif|avif)(?:$|\/)/i.test(new URL(url).pathname) ? url : '';
  }

  function imageFromMarkdown(markdown, source, query) {
    const words = String(query || '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
    const matches = String(markdown).matchAll(/!\[([^\]\n]*)\]\((https:\/\/[^\s]+?)(?:\s+"[^"]*")?\)/gi);
    const candidates = [];
    for (const [, alt, raw] of matches) {
      const url = directImage(raw);
      if (!url || /(?:\b|[\/_-])(?:logo|avatar|favicon|sprite|spinner|payment|banner|tracking|pixel|badge)(?:\b|[\/_-])/i.test(alt + ' ' + new URL(url).pathname)) continue;
      const label = (alt + ' ' + url).toLowerCase();
      const rank = words.filter(word => label.includes(word)).length * 3 + (alt && !/^image\s*\d*$/i.test(alt) ? 1 : 0);
      candidates.push({ url, source, rank });
    }
    return candidates.sort((a, b) => b.rank - a.rank)[0] || null;
  }

  async function findPageImage(sources, query, fetcher = fetch) {
    const links = [...new Set((sources || []).map(item => publicUrl(item?.url || item)).filter(Boolean))].slice(0, 4);
    const images = await Promise.all(links.map(async source => {
      const direct = directImage(source);
      if (direct) return { url: direct, source, rank: 1 };
      try {
        // The reader fetches public pages. The app does not open arbitrary URLs from the database.
        const res = await fetcher('https://r.jina.ai/' + source, {
          headers: { Accept: 'text/plain' },
          redirect: 'error',
          signal: AbortSignal.timeout(12000)
        });
        if (!res.ok) return null;
        return imageFromMarkdown((await res.text()).slice(0, 140000), source, query);
      } catch { return null; }
    }));
    return images.filter(Boolean).sort((a, b) => b.rank - a.rank)[0] || null;
  }

  function requestedMedia(text) {
    const value = String(text || '').toLowerCase();
    const asks = /(?:найди|поищи|сыщи|пришли|покажи|кинь|скинь|дай|дай-ка)/u.test(value);
    if (!asks) return '';
    if (/(?:фото|картинк|изображени|скриншот|иллюстраци)/u.test(value)) return 'image';
    if (/(?:сайт|ссылк|страниц|официальн|документаци)/u.test(value)) return 'site';
    return '';
  }

  const api = { publicUrl, citations, directImage, imageFromMarkdown, findPageImage, requestedMedia };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NaoyaWeb = api;
})(globalThis);
