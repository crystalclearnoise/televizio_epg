import fs from 'node:fs';
import path from 'node:path';

const LANG_ALIASES = {
  cz: 'cs',
  cze: 'cs',
  ces: 'cs',
  czech: 'cs',
  eng: 'en',
  english: 'en',
  rus: 'ru',
  russian: 'ru',
  slk: 'sk',
  slo: 'sk',
  slovak: 'sk',
};

const COUNTRY_TO_LANG = {
  cz: 'cs',
  sk: 'sk',
  ru: 'ru',
  by: 'ru',
  uk: 'en',
  gb: 'en',
  us: 'en',
  ca: 'en',
  au: 'en',
  nz: 'en',
  ie: 'en',
};

const normalizeLang = (lang = '') => {
  const clean = lang.trim().toLowerCase().split(/[-_]/)[0];
  return LANG_ALIASES[clean] || clean;
};

const M3U_URLS = (process.env.M3U_URLS || '')
  .split(/[\r\n,]+/)
  .map((s) => s.trim())
  .filter((s) => s.startsWith('http://') || s.startsWith('https://'));

const SITES_DIR = process.argv[2] || './epg/sites';
const OUT_FILE = process.argv[3] || './epg/custom.channels.xml';
const PRIORITY_FILE = process.env.PRIORITY_FILE || './priority-channels.txt';

const CHANNEL_LANGS = (process.env.CHANNEL_LANGS || 'cs,en,ru,sk')
  .split(',')
  .map(normalizeLang)
  .filter(Boolean);
const CHANNEL_LANG_SET = new Set(CHANNEL_LANGS);

const EPG_LANGS = (process.env.EPG_LANGS || 'cs,en,ru')
  .split(',')
  .map(normalizeLang)
  .filter(Boolean);
const EPG_LANG_SET = new Set(EPG_LANGS);

const ALLOW_SK_EPG_FALLBACK =
  (process.env.ALLOW_SK_EPG_FALLBACK || 'false').toLowerCase() === 'true';

const PREFERRED_SITES = (process.env.PREFERRED_SITES || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const EXCLUDE_SITES = new Set(
  (process.env.EXCLUDE_SITES || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

const MAX_CHANNELS = Number(process.env.MAX_CHANNELS || '2000');

if (M3U_URLS.length === 0) {
  console.error('ERROR: Secret M3U_URLS is empty or missing valid http(s) URLs.');
  process.exit(1);
}

const escapeXml = (str = '') =>
  str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const decodeXml = (str = '') =>
  str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

const stripFeedSuffix = (id = '') => id.split('@')[0].trim().toLowerCase();

const normalizeName = (name = '') =>
  name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(fhd|uhd|4k|hd|sd|hevc|h265|cz|sk|ru|tv)\b/g, ' ')
    .replace(/[^a-z0-9\u0400-\u04ff]+/g, '')
    .trim();

// Tokenizace pro bezpečné porovnávání značek na celá slova (latinka + azbuka)
const tokenizeForPriority = (str = '') => {
  const cleaned = str
    .replace(/\+/g, ' plus ')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/([a-z\u0400-\u04ff])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-z\u0400-\u04ff])/g, '$1 $2')
    .replace(/[^a-z0-9\u0400-\u04ff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? ` ${cleaned} ` : '';
};

const loadPriorityTokens = (filePath) => {
  if (!filePath || !fs.existsSync(filePath)) {
    console.log(`Priority file "${filePath}" not found; skipping priority boost.`);
    return [];
  }
  const rawLines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const tokens = [];
  const seen = new Set();
  for (const raw of rawLines) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const tok = tokenizeForPriority(line);
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      tokens.push(tok);
    }
  }
  console.log(`Loaded ${tokens.length} priority channel patterns from ${filePath}.`);
  return tokens;
};

const priorityTokens = loadPriorityTokens(PRIORITY_FILE);

const isPriorityChannel = (name, rawTvgId) => {
  if (priorityTokens.length === 0) return false;
  const paddedName = tokenizeForPriority(name);
  const rawIdCore = (rawTvgId || '').split('@')[0].replace(/\.[a-z]{2}$/i, '');
  const paddedId = tokenizeForPriority(rawIdCore);
  return priorityTokens.some(
    (tok) => (paddedName && paddedName.includes(tok)) || (paddedId && paddedId.includes(tok))
  );
};

const detectLangFromM3u = (rawTvgLang, rawTvgId, name) => {
  if (rawTvgLang) {
    const langs = rawTvgLang.split(/[;,/\s]+/).map(normalizeLang).filter(Boolean);
    const hit = CHANNEL_LANGS.find((l) => langs.includes(l));
    if (hit) return hit;
    if (langs.length > 0) return langs[0];
  }

  const baseId = stripFeedSuffix(rawTvgId);
  const ccMatch = baseId.match(/\.([a-z]{2})$/);
  if (ccMatch) {
    if (COUNTRY_TO_LANG[ccMatch[1]]) return COUNTRY_TO_LANG[ccMatch[1]];
    return `country:${ccMatch[1]}`;
  }

  if (/[\u0400-\u04ff]/.test(name)) return 'ru';

  return '';
};

// 1. Načtení kanálů z aktivních M3U playlistů
const m3uChannels = [];
const seenKeys = new Set();

for (const url of M3U_URLS) {
  const host = new URL(url).host;
  console.log(`Fetching M3U from ${host}...`);
  const res = await fetch(url);
  if (!res.ok) {
    console.warn(`Warning: M3U from ${host} returned HTTP ${res.status}, skipping.`);
    continue;
  }
  const text = await res.text();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('#EXTINF')) continue;
    const tvgIdMatch = line.match(/tvg-id="([^"]*)"/i);
    const tvgNameMatch = line.match(/tvg-name="([^"]*)"/i);
    const tvgLangMatch = line.match(/tvg-language="([^"]*)"/i);
    const commaIdx = line.lastIndexOf(',');
    const displayName = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
    const resolvedName = (displayName || tvgNameMatch?.[1] || '').trim();
    const rawTvgId = (tvgIdMatch?.[1] || '').trim();
    const effectiveTvgId =
      rawTvgId || resolvedName.toLowerCase().replace(/[^a-z0-9]+/g, '_');

    if (!effectiveTvgId && !resolvedName) continue;
    const dedup = `${effectiveTvgId.toLowerCase()}|${normalizeName(resolvedName)}`;
    if (seenKeys.has(dedup)) continue;
    seenKeys.add(dedup);

    m3uChannels.push({
      order: m3uChannels.length,
      tvgId: effectiveTvgId,
      rawTvgId,
      baseTvgId: stripFeedSuffix(rawTvgId),
      m3uLang: detectLangFromM3u(tvgLangMatch?.[1] || '', rawTvgId, resolvedName),
      name: resolvedName,
      normName: normalizeName(resolvedName),
      isPriority: isPriorityChannel(resolvedName, rawTvgId),
    });
  }
}

console.log(`Loaded ${m3uChannels.length} unique channels from M3U.`);
if (m3uChannels.length === 0) {
  console.error('ERROR: No channels parsed from M3U_URLS.');
  process.exit(1);
}

// 2. Načtení všech sites/*/*.channels.xml z iptv-org/epg
function walkChannelXmls(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkChannelXmls(full, out);
    else if (entry.isFile() && entry.name.endsWith('.channels.xml')) out.push(full);
  }
  return out;
}

const xmlFiles = walkChannelXmls(SITES_DIR);
console.log(`Scanning ${xmlFiles.length} *.channels.xml files...`);

const byExactXmltvId = new Map();
const byBaseXmltvId = new Map();
const byNormName = new Map();

const addToMap = (map, key, val) => {
  if (!key) return;
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(val);
};

const channelRegex = /<channel\s+([^>]+)>([\s\S]*?)<\/channel>/gi;
const attrRegex = /(\w+)="([^"]*)"/g;

for (const file of xmlFiles) {
  const content = fs.readFileSync(file, 'utf8');
  channelRegex.lastIndex = 0;
  let m;
  while ((m = channelRegex.exec(content)) !== null) {
    const attrs = {};
    attrRegex.lastIndex = 0;
    let am;
    while ((am = attrRegex.exec(m[1])) !== null) {
      attrs[am[1]] = decodeXml(am[2]);
    }
    if (!attrs.site || !attrs.site_id) continue;
    if (EXCLUDE_SITES.has(attrs.site.toLowerCase())) continue;

    const entry = {
      site: attrs.site,
      lang: normalizeLang(attrs.lang || ''),
      xmltv_id: attrs.xmltv_id || '',
      baseXmltvId: stripFeedSuffix(attrs.xmltv_id || ''),
      site_id: attrs.site_id,
      name: decodeXml(m[2].trim()),
    };

    if (entry.xmltv_id) {
      addToMap(byExactXmltvId, entry.xmltv_id.toLowerCase(), entry);
      addToMap(byBaseXmltvId, entry.baseXmltvId, entry);
    }
    addToMap(byNormName, normalizeName(entry.name), entry);
  }
}

const rankChannelLang = (lang) => {
  const idx = CHANNEL_LANGS.indexOf(lang);
  return idx >= 0 ? idx : 999;
};

const rankEpgCandidate = (e) => {
  const langIdx = EPG_LANGS.indexOf(e.lang);
  const langScore = langIdx >= 0 ? langIdx : 500;
  const siteIdx = PREFERRED_SITES.indexOf(e.site.toLowerCase());
  const siteScore = siteIdx >= 0 ? siteIdx : 100;
  return langScore * 1000 + siteScore;
};

// 3. Filtrování stanic na cs/en/ru/sk a výběr EPG zdroje v cs/en/ru
const matched = [];
const usedSiteKeys = new Set();
let skippedNonTargetStationLang = 0;
let skippedNoAllowedEpgLang = 0;

for (const ch of m3uChannels) {
  if (ch.m3uLang && !CHANNEL_LANG_SET.has(ch.m3uLang)) {
    skippedNonTargetStationLang++;
    continue;
  }

  let candidates = [];
  if (ch.rawTvgId && byExactXmltvId.has(ch.rawTvgId.toLowerCase())) {
    candidates = byExactXmltvId.get(ch.rawTvgId.toLowerCase());
  } else if (ch.baseTvgId && byBaseXmltvId.has(ch.baseTvgId)) {
    candidates = byBaseXmltvId.get(ch.baseTvgId);
  } else if (ch.normName && byNormName.has(ch.normName)) {
    candidates = byNormName.get(ch.normName);
  }
  if (candidates.length === 0) continue;

  let stationLang = ch.m3uLang;
  if (!stationLang) {
    const candidateLangs = new Set(candidates.map((c) => c.lang).filter(Boolean));
    stationLang = CHANNEL_LANGS.find((l) => candidateLangs.has(l)) || '';
  }

  if (!CHANNEL_LANG_SET.has(stationLang)) {
    skippedNonTargetStationLang++;
    continue;
  }

  let epgCandidates = candidates.filter((c) => EPG_LANG_SET.has(c.lang));
  if (epgCandidates.length === 0 && ALLOW_SK_EPG_FALLBACK && stationLang === 'sk') {
    epgCandidates = candidates.filter((c) => c.lang === 'sk');
  }
  if (epgCandidates.length === 0) {
    skippedNoAllowedEpgLang++;
    continue;
  }

  const best = [...epgCandidates].sort((a, b) => rankEpgCandidate(a) - rankEpgCandidate(b))[0];
  const uniqueKey = `${best.site}|${best.site_id}|${ch.tvgId}`;
  if (usedSiteKeys.has(uniqueKey)) continue;
  usedSiteKeys.add(uniqueKey);

  const isPriority = ch.isPriority || isPriorityChannel(best.name, best.xmltv_id);

  matched.push({
    order: ch.order,
    isPriority,
    stationLang,
    stationRank: rankChannelLang(stationLang),
    site: best.site,
    epgLang: best.lang,
    xmltv_id: ch.tvgId,
    site_id: best.site_id,
    name: ch.name || best.name,
  });
}

// 4. Řazení: prioritní značky (cs->en->ru->sk) -> ostatní (cs->en->ru->sk) -> pořadí v M3U
matched.sort(
  (a, b) =>
    Number(b.isPriority) - Number(a.isPriority) ||
    a.stationRank - b.stationRank ||
    a.order - b.order
);

const selected = matched.slice(0, MAX_CHANNELS);

const priorityTotalMatched = matched.filter((c) => c.isPriority).length;
const prioritySelected = selected.filter((c) => c.isPriority).length;

const stationLangStats = new Map();
const epgLangStats = new Map();
const siteStats = new Map();

for (const c of selected) {
  stationLangStats.set(c.stationLang, (stationLangStats.get(c.stationLang) || 0) + 1);
  epgLangStats.set(c.epgLang, (epgLangStats.get(c.epgLang) || 0) + 1);
  siteStats.set(c.site, (siteStats.get(c.site) || 0) + 1);
}

console.log(
  `Matched ${matched.length} eligible channels (selected ${selected.length}, limit ${MAX_CHANNELS}).`
);
console.log(
  `Priority channels: ${prioritySelected} selected (out of ${priorityTotalMatched} matched).`
);
console.log(
  `Skipped: ${skippedNonTargetStationLang} outside [${CHANNEL_LANGS.join(',')}], ${skippedNoAllowedEpgLang} without EPG in [${EPG_LANGS.join(',')}].`
);
console.log(
  'Station languages:',
  Object.fromEntries(
    [...stationLangStats.entries()].sort((a, b) => rankChannelLang(a[0]) - rankChannelLang(b[0]))
  )
);
console.log(
  'EPG text languages:',
  Object.fromEntries(
    [...epgLangStats.entries()].sort((a, b) => EPG_LANGS.indexOf(a[0]) - EPG_LANGS.indexOf(b[0]))
  )
);
console.log(
  'Sites selected:',
  Object.fromEntries([...siteStats.entries()].sort((a, b) => b[1] - a[1]))
);

if (selected.length === 0) {
  console.error('ERROR: Matched 0 channels. Check M3U_URLS, tvg-id format, or language filters.');
  process.exit(1);
}

const lines = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<channels>',
  ...selected.map(
    (c) =>
      `  <channel site="${escapeXml(c.site)}" lang="${escapeXml(c.epgLang)}" xmltv_id="${escapeXml(c.xmltv_id)}" site_id="${escapeXml(c.site_id)}">${escapeXml(c.name)}</channel>`
  ),
  '</channels>',
  '',
];

fs.writeFileSync(OUT_FILE, lines.join('\n'), 'utf8');
console.log(`Saved ${OUT_FILE}`);