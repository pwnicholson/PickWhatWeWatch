const db = require('./db');

const PLEX_PRODUCT = 'Pick What We Watch';

function plexUrl(path, base) {
  const url = new URL(path, base);
  return url;
}

function setting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value || '';
}

function headers(clientId, accept = 'application/json') {
  return {
    Accept: accept,
    'X-Plex-Product': PLEX_PRODUCT,
    'X-Plex-Client-Identifier': clientId
  };
}

async function plexCloudRequest(url, options, clientId) {
  const response = await fetch(url, { ...options, headers: { ...headers(clientId), ...options?.headers } });
  if (!response.ok) throw new Error(`Plex authentication request failed (${response.status}).`);
  return response.json();
}

async function createPin(clientId) {
  const url = new URL('https://plex.tv/api/v2/pins');
  url.searchParams.set('strong', 'true');
  return plexCloudRequest(url, { method: 'POST' }, clientId);
}

async function pollPin(pinId, clientId) {
  return plexCloudRequest(`https://plex.tv/api/v2/pins/${encodeURIComponent(pinId)}`, { method: 'GET' }, clientId);
}

async function plexServers(token, clientId) {
  if (!token) throw new Error('Connect to Plex or enter a manual token first.');
  const url = new URL('https://plex.tv/api/v2/resources');
  url.searchParams.set('includeHttps', '1');
  url.searchParams.set('X-Plex-Token', token);
  const resources = await plexCloudRequest(url, { method: 'GET' }, clientId);
  const entries = Array.isArray(resources) ? resources : resources?.MediaContainer?.Device || [];
  return entries
    .filter(resource => (resource.owned === true || resource.owned === 1 || resource.owned === '1') &&
      String(resource.provides || '').split(',').map(value => value.trim()).includes('server'))
    .map(resource => {
      const connections = (resource.connections || [])
        .filter(connection => {
          try { return ['http:', 'https:'].includes(new URL(connection.uri).protocol); }
          catch { return false; }
        })
        .sort((a, b) => Number(Boolean(b.local)) - Number(Boolean(a.local)));
      const connection = connections[0];
      return connection ? {
        name: resource.name || resource.product || 'Plex Server',
        url: connection.uri.replace(/\/+$/, ''),
        local: Boolean(connection.local),
        clientIdentifier: resource.clientIdentifier || ''
      } : null;
    })
    .filter(Boolean);
}

async function plexJsonRequest(path, config) {
  const url = plexUrl(path, config.serverUrl);
  url.searchParams.set('X-Plex-Token', config.plexToken);
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Plex returned ${response.status} for ${path}`);
  return response.json();
}

function array(value) {
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

async function getLibraries(config = {}) {
  const serverUrl = config.serverUrl || setting('plex_url');
  const plexToken = config.plexToken || setting('plex_token');
  if (!serverUrl || !plexToken) throw new Error('Connect to Plex or enter a server URL and token first.');
  const data = await plexJsonRequest('/library/sections', { serverUrl, plexToken });
  return array(data?.MediaContainer?.Directory)
    .filter(library => library.type === 'movie' || library.type === 'show')
    .map(library => ({
      id: String(library.key || library.id),
      title: library.title || 'Untitled library',
      type: library.type
    }))
    .filter(library => library.id !== 'undefined');
}

async function getLabels(sectionIds, config = {}) {
  const serverUrl = config.serverUrl || setting('plex_url');
  const plexToken = config.plexToken || setting('plex_token');
  if (!serverUrl || !plexToken) throw new Error('Connect to Plex or enter a server URL and token first.');
  const distinct = new Map();
  for (const sectionId of sectionIds) {
    if (!/^\d+$/.test(sectionId)) throw new Error('Invalid Plex library section ID.');
    const data = await plexJsonRequest(`/library/sections/${sectionId}/label`, { serverUrl, plexToken });
    for (const label of array(data?.MediaContainer?.Directory ?? data?.MediaContainer?.Tag ?? data?.MediaContainer?.Metadata)) {
      const name = String(label.tag || label.title || label.name || '').trim();
      const key = [label.key, label.id].map(value => String(value ?? ''))
        .map(value => value.match(/^\d+$/)?.[0] || value.match(/\/(\d+)\/?$/)?.[1])
        .find(Boolean);
      if (name && key && !distinct.has(key)) distinct.set(key, { key, title: name });
    }
  }
  return [...distinct.values()].sort((a, b) => a.title.localeCompare(b.title));
}

async function syncLibraries(config) {
  if (!config.serverUrl || !config.plexToken) throw new Error('Configure the Plex URL and token first.');
  const ids = String(config.sectionIds || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!ids.length) throw new Error('Enter at least one Plex library section ID.');
  if (ids.some(id => !/^\d+$/.test(id))) throw new Error('Invalid Plex library section ID.');

  const selectedLabels = [...new Set((config.labels || []).map(label => String(label).trim()).filter(Boolean))];
  const selectedLabelIds = selectedLabels.filter(label => /^\d+$/.test(label));
  const legacyLabelNames = selectedLabels.filter(label => !/^\d+$/.test(label));
  const resolvedLabelIds = new Set(selectedLabelIds);
  const itemsById = new Map();
  for (const sectionId of ids) {
    let labelIds = [...selectedLabelIds];
    if (legacyLabelNames.length) {
      const availableLabels = await getLabels([sectionId], config);
      const requestedNames = new Set(legacyLabelNames.map(name => name.toLocaleLowerCase()));
      const resolvedForSection = availableLabels
        .filter(label => requestedNames.has(label.title.toLocaleLowerCase()))
        .map(label => label.key);
      labelIds = [...new Set([...labelIds, ...resolvedForSection])];
      resolvedForSection.forEach(labelId => resolvedLabelIds.add(labelId));
    }
    labelIds.forEach(labelId => resolvedLabelIds.add(labelId));
    if (selectedLabels.length && !labelIds.length) continue;
    const queries = labelIds.length ? labelIds.map(labelId => [labelId, `?label=${encodeURIComponent(labelId)}`]) : [['', '']];
    const entriesById = new Map();
    for (const [labelId, query] of queries) {
      let data;
      try {
        data = await plexJsonRequest(`/library/sections/${sectionId}/all${query}`, config);
      } catch (error) {
        throw new Error(`Could not fetch Plex library ${sectionId}: ${error.message}`, { cause: error });
      }
      for (const item of array(data?.MediaContainer?.Metadata)) {
        const id = String(item.ratingKey ?? item.key ?? '');
        if (!id || (item.type !== 'movie' && item.type !== 'show')) continue;
        const cached = entriesById.get(id);
        if (cached) {
          if (labelId) cached.labels.add(labelId);
          continue;
        }
        const genres = array(item.Genre).map(genre => genre.tag).filter(Boolean);
        const castTop2 = array(item.Role).map(role => role.tag).filter(Boolean).slice(0, 2);
        const director = array(item.Director).map(person => person.tag).find(Boolean) || '';
        const rawAudienceRating = item.audienceRating ?? item.rating;
        const audienceRating = rawAudienceRating == null || rawAudienceRating === '' ? null : Number(rawAudienceRating);
        const duration = item.duration == null || item.duration === '' ? null : Number(item.duration);
        const durationMins = Number.isFinite(duration) && duration > 0 ? Math.round(duration / 60000) : null;
        entriesById.set(id, {
          item, labels: new Set(labelId ? [labelId] : []), sectionId, genres, castTop2, director,
          audienceRating: Number.isFinite(audienceRating) ? audienceRating : null, durationMins
        });
      }
    }
    for (const [id, entry] of entriesById) {
      const { item } = entry;
      itemsById.set(id, {
        id, title: item.title || 'Untitled', type: item.type === 'show' ? 'tv' : 'movie',
        year: Number(item.year) || null, summary: item.summary || '',
        poster: item.thumb ? `/api/plex-image?path=${encodeURIComponent(item.thumb)}` : '',
        rating: item.contentRating || '', audience_rating: entry.audienceRating,
        duration_mins: entry.durationMins,
        genres: JSON.stringify(entry.genres),
        cast_top2: JSON.stringify(entry.castTop2), director: entry.director,
        labels: JSON.stringify([...entry.labels]), section_id: entry.sectionId
      });
    }
  }
  if (selectedLabels.some(label => !/^\d+$/.test(label))) {
    db.prepare("INSERT INTO settings (key,value) VALUES ('plex_labels',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run([...resolvedLabelIds].join(','));
    config.labels = [...resolvedLabelIds];
  }

  const items = [...itemsById.values()];
  const replace = db.transaction(items => {
    db.prepare('DELETE FROM plex_titles').run();
    const insert = db.prepare(`INSERT OR REPLACE INTO plex_titles
      (id,title,type,year,summary,poster,rating,audience_rating,duration_mins,genres,section_id,labels,cast_top2,director)
      VALUES (@id,@title,@type,@year,@summary,@poster,@rating,@audience_rating,@duration_mins,@genres,@section_id,@labels,@cast_top2,@director)`);
    for (const item of items) insert.run(item);
  });
  try {
    replace(items);
  } catch (error) {
    throw new Error(`Could not write Plex library cache: ${error.message}`, { cause: error });
  }
  return getSyncStats(config);
}

function getSyncStats(config) {
  const sectionIds = String(config.sectionIds || '').split(',').map(value => value.trim()).filter(id => /^\d+$/.test(id));
  if (!sectionIds.length) return { moviesCount: 0, showsCount: 0, totalCount: 0 };
  const filters = new Set((config.labels || []).map(label => String(label).trim()).filter(Boolean));
  const placeholders = sectionIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT type, labels FROM plex_titles WHERE section_id IN (${placeholders})`).all(...sectionIds);
  const matching = rows.filter(row => {
    if (!filters.size) return true;
    return array(JSON.parse(row.labels || '[]')).some(label => filters.has(String(label)));
  });
  const moviesCount = matching.filter(row => row.type === 'movie').length;
  const showsCount = matching.filter(row => row.type === 'tv').length;
  return { moviesCount, showsCount, totalCount: moviesCount + showsCount };
}

module.exports = { createPin, getLabels, getLibraries, getSyncStats, plexServers, pollPin, syncLibraries };
