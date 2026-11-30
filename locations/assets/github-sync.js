/**
 * Production-ready GitHub Contents API Client & GPX-to-GeoJSON Converter.
 * Handles UTF-8 Base64 encoding, RBAC verification, optimistic concurrency (SHA),
 * and client-side GPX 1.0/1.1 parsing with Ramer-Douglas-Peucker simplification.
 */
export class GitHubSyncError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'GitHubSyncError';
    this.status = status;
    this.code = code;
  }
}

export function encodeUtf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

export function decodeBase64ToUtf8(base64) {
  const cleanBase64 = base64.replace(/\s+/g, '');
  const binary = atob(cleanBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function validateGeoJson(data) {
  if (!data || typeof data !== 'object' || data.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
    throw new GitHubSyncError('Ungültiges GeoJSON-Format: FeatureCollection erwartet.', 422, 'INVALID_GEOJSON');
  }
  for (const [index, feature] of data.features.entries()) {
    if (!feature || feature.type !== 'Feature' || !feature.geometry || !feature.geometry.type) {
      throw new GitHubSyncError(`Feature an Index ${index} ist strukturell ungültig.`, 422, 'INVALID_FEATURE');
    }
    const allowedTypes = ['Point', 'LineString', 'MultiLineString', 'Polygon'];
    if (!allowedTypes.includes(feature.geometry.type)) {
      throw new GitHubSyncError(`Nicht unterstützter Geometrietyp: ${feature.geometry.type}`, 422, 'UNSUPPORTED_GEOMETRY');
    }
  }
  return true;
}

function perpendicularDistance(point, lineStart, lineEnd) {
  const [x, y] = point;
  const [x1, y1] = lineStart;
  const [x2, y2] = lineEnd;
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) {
    return Math.hypot(x - x1, y - y1);
  }
  const num = Math.abs(dy * x - dx * y + x2 * y1 - y2 * x1);
  const den = Math.hypot(dx, dy);
  return num / den;
}

/**
 * Ramer-Douglas-Peucker simplification for [lon, lat] coordinate arrays.
 * Default tolerance 0.00005 deg (~5.5m at equator) reduces 1Hz GPS tracks by ~85-95%.
 */
export function simplifyLineString(coords, tolerance = 0.00005) {
  if (!Array.isArray(coords) || coords.length <= 2) return coords;
  let maxDist = 0;
  let index = 0;
  const end = coords.length - 1;

  for (let i = 1; i < end; i++) {
    const dist = perpendicularDistance(coords[i], coords[0], coords[end]);
    if (dist > maxDist) {
      index = i;
      maxDist = dist;
    }
  }

  if (maxDist > tolerance) {
    const left = simplifyLineString(coords.slice(0, index + 1), tolerance);
    const right = simplifyLineString(coords.slice(index), tolerance);
    return left.slice(0, -1).concat(right);
  }
  return [coords[0], coords[end]];
}

function parseCoordinateNode(node) {
  const lat = Number.parseFloat(node.getAttribute('lat'));
  const lon = Number.parseFloat(node.getAttribute('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  // Round to 6 decimal places (~0.11m precision) to keep visited.geojson compact
  return [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6];
}

function extractIsoDate(parentNode, fallbackDate) {
  const timeEl = parentNode?.querySelector('time');
  if (timeEl && timeEl.textContent) {
    const match = timeEl.textContent.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];
  }
  return fallbackDate;
}

/**
 * Parses GPX 1.0/1.1 XML into RFC 7946 GeoJSON Features (Point & LineString).
 */
export function parseGpxToFeatures(gpxXmlText, { tolerance = 0.00005, fallbackName = 'GPX Import' } = {}) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(gpxXmlText, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new GitHubSyncError('Ungültige GPX-Datei: XML-Parsing fehlgeschlagen.', 422, 'INVALID_GPX_XML');
  }

  const today = new Date().toISOString().slice(0, 10);
  const metadataDate = extractIsoDate(doc.querySelector('metadata'), today);
  const features = [];

  // 1. Tracks (<trk> -> <trkseg> -> <trkpt>)
  doc.querySelectorAll('trk').forEach((trk, trkIdx) => {
    const trkName = trk.querySelector(':scope > name')?.textContent?.trim() || `${fallbackName} #${trkIdx + 1}`;
    const trkDesc = trk.querySelector(':scope > desc')?.textContent?.trim() || '';
    const segments = trk.querySelectorAll('trkseg');

    segments.forEach((seg, segIdx) => {
      const rawCoords = [];
      seg.querySelectorAll('trkpt').forEach((pt) => {
        const coord = parseCoordinateNode(pt);
        if (coord) rawCoords.push(coord);
      });

      const simplified = simplifyLineString(rawCoords, tolerance);
      if (simplified.length >= 2) {
        const firstTime = extractIsoDate(seg.querySelector('trkpt'), metadataDate);
        features.push({
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: simplified
          },
          properties: {
            id: `feat-${crypto.randomUUID()}`,
            name: segments.length > 1 ? `${trkName} (Teil ${segIdx + 1})` : trkName,
            category: 'street',
            visitedAt: firstTime,
            notes: trkDesc || `GPX-Track (${rawCoords.length} -> ${simplified.length} Punkte)`
          }
        });
      }
    });
  });

  // 2. Routes (<rte> -> <rtept>)
  doc.querySelectorAll('rte').forEach((rte, rteIdx) => {
    const rteName = rte.querySelector(':scope > name')?.textContent?.trim() || `${fallbackName} Route #${rteIdx + 1}`;
    const rteDesc = rte.querySelector(':scope > desc')?.textContent?.trim() || '';
    const rawCoords = [];
    rte.querySelectorAll('rtept').forEach((pt) => {
      const coord = parseCoordinateNode(pt);
      if (coord) rawCoords.push(coord);
    });

    const simplified = simplifyLineString(rawCoords, tolerance);
    if (simplified.length >= 2) {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: simplified
        },
        properties: {
          id: `feat-${crypto.randomUUID()}`,
          name: rteName,
          category: 'street',
          visitedAt: metadataDate,
          notes: rteDesc
        }
      });
    }
  });

  // 3. Waypoints (<wpt>)
  doc.querySelectorAll('wpt').forEach((wpt, wptIdx) => {
    const coord = parseCoordinateNode(wpt);
    if (!coord) return;
    const wptName = wpt.querySelector(':scope > name')?.textContent?.trim() || `Wegpunkt #${wptIdx + 1}`;
    const wptDesc = wpt.querySelector(':scope > desc')?.textContent?.trim() || '';
    const wptDate = extractIsoDate(wpt, metadataDate);

    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: coord
      },
      properties: {
        id: `feat-${crypto.randomUUID()}`,
        name: wptName,
        category: 'place',
        visitedAt: wptDate,
        notes: wptDesc
      }
    });
  });

  if (features.length === 0) {
    throw new GitHubSyncError('Keine gültigen Tracks, Routen oder Wegpunkte in der GPX-Datei gefunden.', 422, 'EMPTY_GPX');
  }

  return features;
}

export class GitHubGeoJsonClient {
  constructor({ owner, repo, branch = 'master', path = 'locations/data/visited.geojson', token = '' }) {
    this.owner = owner.trim();
    this.repo = repo.trim();
    this.branch = branch.trim();
    this.path = path.replace(/^\/+/, '').trim();
    this.token = token.trim();
    this.baseUrl = 'https://api.github.com';
  }

  _headers(includeAuth = true) {
    const headers = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (includeAuth && this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    return headers;
  }

  _mapHttpError(status, fallbackMsg) {
    switch (status) {
      case 401:
        return new GitHubSyncError('Authentifizierung fehlgeschlagen (401): Token ungültig oder abgelaufen.', 401, 'UNAUTHORIZED');
      case 403:
        return new GitHubSyncError('Zugriff verweigert (403): Fine-Grained PAT benötigt "Contents: Read and write" oder Rate-Limit erreicht.', 403, 'FORBIDDEN');
      case 404:
        return new GitHubSyncError('Ressource nicht gefunden (404): Owner, Repo, Branch oder Dateipfad prüfen.', 404, 'NOT_FOUND');
      case 409:
        return new GitHubSyncError('Versionskonflikt (409): Die Datei wurde zwischenzeitlich im Repo geändert. Bitte neu laden.', 409, 'CONFLICT');
      case 422:
        return new GitHubSyncError('Validierungsfehler (422): Fehlender SHA oder ungültige Payload.', 422, 'UNPROCESSABLE');
      default:
        return new GitHubSyncError(`${fallbackMsg} (HTTP ${status})`, status, 'API_ERROR');
    }
  }

  async verifyWriteAccess() {
    if (!this.token) {
      throw new GitHubSyncError('Kein Personal Access Token angegeben.', 401, 'MISSING_TOKEN');
    }
    const url = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
    const response = await fetch(url, { headers: this._headers(true), cache: 'no-store' });
    if (!response.ok) {
      throw this._mapHttpError(response.status, 'Repository-Prüfung fehlgeschlagen');
    }
    const repoMeta = await response.json();
    if (!repoMeta.permissions || repoMeta.permissions.push !== true) {
      throw new GitHubSyncError('Token hat keine Schreibrechte (push) auf dieses Repository.', 403, 'INSUFFICIENT_PERMISSIONS');
    }
    return {
      fullName: repoMeta.full_name,
      defaultBranch: repoMeta.default_branch,
      private: repoMeta.private
    };
  }

  async fetchGeoJson() {
    const encodedPath = this.path.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(this.branch)}`;
    const response = await fetch(url, {
      headers: this._headers(Boolean(this.token)),
      cache: 'no-store'
    });

    if (response.status === 404) {
      return {
        sha: null,
        data: { type: 'FeatureCollection', features: [] },
        isNewFile: true
      };
    }

    if (!response.ok) {
      throw this._mapHttpError(response.status, 'GeoJSON konnte nicht geladen werden');
    }

    const payload = await response.json();
    const rawJson = decodeBase64ToUtf8(payload.content);
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new GitHubSyncError('Datei im Repository enthält kein valides JSON.', 422, 'CORRUPT_JSON');
    }

    validateGeoJson(parsed);
    return {
      sha: payload.sha,
      data: parsed,
      isNewFile: false
    };
  }

  async commitGeoJson(featureCollection, commitMessage, expectedSha = null) {
    validateGeoJson(featureCollection);

    const formattedJson = JSON.stringify(featureCollection, null, 2) + '\n';
    const contentBase64 = encodeUtf8ToBase64(formattedJson);
    const encodedPath = this.path.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodedPath}`;

    const body = {
      message: commitMessage.trim() || `chore(map): update ${this.path}`,
      content: contentBase64,
      branch: this.branch
    };

    if (expectedSha) {
      body.sha = expectedSha;
    }

    const response = await fetch(url, {
      method: 'PUT',
      headers: {
        ...this._headers(true),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      throw this._mapHttpError(response.status, 'Commit fehlgeschlagen');
    }

    const result = await response.json();
    return {
      newSha: result.content.sha,
      commitSha: result.commit.sha,
      commitUrl: result.commit.html_url
    };
  }
}
