// Explicit aliases are optional. Derive names from the public series and file ID.
const clean = value => String(value || '').toLowerCase().replace(/[\s_-]+/g, '');
const strings = value => Array.isArray(value) ? value.filter(v => typeof v === 'string' && v.trim()).slice(0, 32) : [];

export function selectCatalogModel(models, { modelName, vin } = {}, legacyVinSeries = {}) {
  const name = clean(modelName);
  const year = Number(name.match(/(?:19|20)\d{2}/)?.[0]);
  const code = String(vin || '').trim().toUpperCase();
  const validVin = /^[A-HJ-NPR-Z0-9]{17}$/.test(code);
  const legacy = validVin && legacyVinSeries[code.slice(0, 5)];
  const candidates = [];
  for (const model of models) {
    const { id, series, match } = model;
    const label = clean(series.replace(/(?:19|20)\d{2}(?:\s*[-~至]\s*(?:19|20)\d{2})?款?/g, ''));
    const slug = id.replace(/^[^-]+-/, '').replace(/-\d{4}$/, '');
    const names = [label, clean(slug), ...strings(match?.aliases).map(clean)];
    const family = slug.split('-')[0];
    if (family.length >= 3) names.push(clean(family));
    if (label.endsWith('pro')) names.push(label.slice(0, -3));
    const range = series.match(/((?:19|20)\d{2})\s*[-~至]\s*((?:19|20)\d{2})/);
    const yearMatch = year === model.year || (range && year >= Number(range[1]) && year <= Number(range[2]));
    const length = Math.max(0, ...names.filter(n => n.length >= 2 && name.includes(n)).map(n => n.length));
    const prefix = validVin && strings(match?.vinPrefixes).some(p => p.length >= 3 && code.startsWith(p.toUpperCase()));
    const rank = length ? 3 : prefix ? 2 : legacy && label === clean(legacy) ? 1 : 0;
    if (rank) candidates.push({ id, rank, length, yearMatch: Number(Boolean(yearMatch)), year: model.year });
  }
  candidates.sort((a, b) => b.rank - a.rank || b.length - a.length || b.yearMatch - a.yearMatch || b.year - a.year);
  return candidates[0]?.id || null;
}

export function preferredModelId(models, fallbackId) {
  return models.find(model => model.preferred)?.id ||
    models.find(model => model.id === fallbackId)?.id || models[0]?.id || fallbackId;
}
