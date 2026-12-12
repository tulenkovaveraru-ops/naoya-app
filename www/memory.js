(function (root) {
  function normalize(text) {
    return String(text || '').toLowerCase().normalize('NFKC').replaceAll('ё', 'е')
      .replace(/\b(?:minecraft)\b|майнкрафт[а-я]*/giu, 'minecraft')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  function fingerprint(text) {
    const value = normalize(text);
    const preference = value.match(/^(?:(?:кави|она|ей|я) )?(любит|люблю|нравится) (.+)$/u);
    return preference ? 'любит ' + preference[2] : value;
  }

  function canonicalize(records) {
    const unique = new Map();
    for (const raw of records || []) {
      if (!raw || typeof raw.text !== 'string' || !fingerprint(raw.text)) continue;
      const item = { ...raw, kind: raw.kind || 'fact', imp: Number(raw.imp) || 1, category: raw.category || 'Другое' };
      const key = fingerprint(item.text);
      const old = unique.get(key);
      if (!old) unique.set(key, item);
      else {
        const earlier = !old.date || item.date && item.date < old.date ? item : old;
        unique.set(key, { ...earlier, imp: Math.max(old.imp, item.imp), kind: old.kind === 'core' || item.kind === 'core' ? 'core' : earlier.kind });
      }
    }
    return [...unique.values()];
  }

  function terms(text) {
    const stop = new Set(['хочет', 'хотела', 'люблю', 'любит', 'нравится', 'какая', 'какие', 'посоветуй', 'скажи', 'пожалуйста', 'просто', 'точно', 'сегодня', 'знаешь', 'помнишь', 'вообще', 'можно', 'кави']);
    return new Set(normalize(text).split(' ').filter(word => word.length >= 4 && !stop.has(word)).map(word => word.slice(0, 5)));
  }

  function recall(records, query, olderQuery, limit = 12) {
    const archived = canonicalize(records);
    const latest = terms(query), followup = terms(olderQuery);
    const frequencies = new Map();
    for (const record of archived) {
      for (const word of terms(record.text)) frequencies.set(word, (frequencies.get(word) || 0) + 1);
    }
    const scored = archived.map(item => {
      let score = 0;
      for (const word of terms(item.text)) {
        const weight = latest.has(word) ? 4 : followup.has(word) ? 1 : 0;
        score += weight / Math.sqrt(frequencies.get(word));
      }
      return { item, score };
    });
    const topical = scored.filter(match => match.score >= 1.6)
      .sort((a, b) => b.score - a.score || b.item.imp - a.item.imp).map(match => match.item);
    const pinned = archived.filter(item => item.kind === 'core' && !topical.includes(item)).slice(0, 3);
    return [...topical, ...pinned].slice(0, limit);
  }

  const api = { fingerprint, canonicalize, recall };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NaoyaMemory = api;
})(globalThis);
