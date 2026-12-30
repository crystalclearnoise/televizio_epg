import fs from 'node:fs';
import path from 'node:path';

const M3U_URLS = (process.env.M3U_URLS || '')
  .split(/[\r\n,]+/)
  .map((s) => s.trim())
  .filter((s) => s.startsWith('http://') || s.startsWith('https://'));

const SITES_DIR = process.argv[2] || './epg/sites';
const OUT_FILE = process.argv[3] || './custom.channels.xml';
const PREFERRED_LANGS = (process.env.PREFERRED_LANGS || 'cs,sk,en')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

if (M3U_URLS.length === 0) {
  console.error('ERROR: M3U_URLS env variable is empty.');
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

const normalizeName = (name = '') =>
  name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\b(fhd|uhd|4k|hd|sd|hevc|h265|cz|sk|tv)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '')
    .trim();

// 1. Parse active M3U playlists
const m3uChannels = [];
const seenKeys = new Set();

for (const url of M3U_URLS) {
  console.log(`Fetching M3U: ${new URL(url).host}...`);
  const res = await fetch(url);
  if (!res.ok) {
    console.warn(`Warning: failed to fetch M3U (${res.status}), skipping.`);
    continue;
  }
  const text = await res.text();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('#EXTINF')) continue;
    const tvgIdMatch = line.match(/tvg-id="([^"]*)"/i);
    const tvgNameMatch = line.match(/tvg-name="([^"]*)"/i);
    const commaIdx = line.lastIndexOf(',');
    const displayName = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
    const resolvedName = (displayName || tvgNameMatch?.[1] || '').trim();
    const rawTvgId = (tvgIdMatch?.[1] || '').trim();
    // Matches Televizio M3uParser fallback style when tvg-id is missing
    const effectiveTvgId =
      rawTvgId || resolvedName.toLowerCase().replace(/[^a-z0-9]+/g, '_');

    if (!effectiveTvgId && !resolvedName) continue;
    const dedup = `${effectiveTvgId.toLowerCase()}|${normalizeName(resolvedName)}`;
    if (seenKeys.has(dedup)) continue;
    seenKeys.add(dedup);

    m3uChannels.push({
      tvgId: effectiveTvgId,
      rawTvgId,
      name: resolvedName,
      normName: normalizeName(resolvedName),
    });
  }
}

console.log(`Loaded ${m3uChannels.length} unique channels from M3U playlists.`);

// 2. Scan all sites/*/*.channels.xml inside iptv-org/epg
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

const byXmltvId = new Map();
const byNormName = new Map();
const channelRegex = /<channel\s+([^>]+)>([\s\S]*?)<\/channel>/gi;
const attrRegex = /(\w+)="([^"]*)"/g;

for (const file of xmlFiles) {
  const content = fs.readFileSync(file, 'utf8');
  let m;
  while ((m = channelRegex.exec(content)) !== null) {
    const attrs = {};
    let am;
    while ((am = attrRegex.exec(m[1])) !== null) {
      attrs[am[1]] = decodeXml(am[2]);
    }
    if (!attrs.site || !attrs.site_id) continue;
    const entry = {
      site: attrs.site,
      lang: (attrs.lang || '').toLowerCase(),
      xmltv_id: attrs.xmltv_id || '',
      site_id: attrs.site_id,
      name: decodeXml(m[2].trim()),
    };

    if (entry.xmltv_id) {
      const k = entry.xmltv_id.toLowerCase();
      if (!byXmltvId.has(k)) byXmltvId.set(k, []);
      byXmltvId.get(k).push(entry);
    }
    const nk = normalizeName(entry.name);
    if (nk) {
      if (!byNormName.has(nk)) byNormName.set(nk, []);
      byNormName.get(nk).push(entry);
    }
  }
}

const rankEntry = (e) => {
  const idx = PREFERRED_LANGS.indexOf(e.lang);
  return idx >= 0 ? idx : 99;
};

// 3. Match M3U channels -> pick best site entry and map xmltv_id back to M3U tvgId
const selected = [];
const usedSiteKeys = new Set();

for (const ch of m3uChannels) {
  let candidates = [];
  if (ch.rawTvgId && byXmltvId.has(ch.rawTvgId.toLowerCase())) {
    candidates = byXmltvId.get(ch.rawTvgId.toLowerCase());
  } else if (ch.normName && byNormName.has(ch.normName)) {
    candidates = byNormName.get(ch.normName);
  }
  if (candidates.length === 0) continue;

  const sorted = [...candidates].sort((a, b) => rankEntry(a) - rankEntry(b));
  const best = sorted[0];
  const uniqueKey = `${best.site}|${best.site_id}|${ch.tvgId}`;
  if (usedSiteKeys.has(uniqueKey)) continue;
  usedSiteKeys.add(uniqueKey);

  selected.push({
    site: best.site,
    lang: best.lang || 'en',
    // Output exact M3U tvgId so Televizio matches programs 1:1
    xmltv_id: ch.tvgId,
    site_id: best.site_id,
    name: ch.name || best.name,
  });
}

console.log(`Matched ${selected.length} channels to iptv-org/epg site configs.`);

const lines = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<channels>',
  ...selected.map(
    (c) =>
      `  <channel site="${escapeXml(c.site)}" lang="${escapeXml(c.lang)}" xmltv_id="${escapeXml(c.xmltv_id)}" site_id="${escapeXml(c.site_id)}">${escapeXml(c.name)}</channel>`
  ),
  '</channels>',
  '',
];

fs.writeFileSync(OUT_FILE, lines.join('\n'), 'utf8');
console.log(`Saved ${OUT_FILE}`);
