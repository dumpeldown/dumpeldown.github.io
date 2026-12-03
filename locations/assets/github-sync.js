/**
 * Production-ready GitHub Contents API Client, Media Repo Client,
 * Travel Blog h1 Resolver, and GPX-to-GeoJSON Converter.
 * Handles UTF-8 Base64 encoding, RBAC verification, optimistic concurrency (SHA),
 * and client-side GPX 1.0/1.1 parsing with Ramer-Douglas-Peucker simplification.
 */

export class GitHubSyncError extends Error {
  constructor(message, status = 0, code = 'GITHUB_SYNC_ERROR') {
    super(message);
    this.name = 'GitHubSyncError';
    this.status = status;
    this.code = code;
  }
}

export function encodeUtf8ToBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function decodeBase64ToUtf8(base64Str) {
  const clean = base64Str.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function perpendicularDistance(pt, lineStart, lineEnd) {
  const [x1, y1] = lineStart;
  const [x2, y2] = lineEnd;
  const [px, py] = pt;
  const dx = x2 - x1;
  const dy = y2 - y1;

  if (dx === 0 && dy === 0) {
    return Math.hypot(px - x1, py - y1);
  }

  const t = ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy);
  const clampedT = Math.max(0, Math.min(1, t));
  const projX = x1 + clampedT * dx;
  const projY = y1 + clampedT * dy;
  return Math.hypot(px - projX, py - projY);
}

export function simplifyCoordinates(coords, tolerance = 0.00005) {
  if (!Array.isArray(coords) || coords.length <= 2) {
    return coords || [];
  }

  let maxDist = 0;
  let maxIndex = 0;
  const endIndex = coords.length - 1;

  for (let i = 1; i < endIndex; i++) {
    const d = perpendicularDistance(coords[i], coords[0], coords[endIndex]);
    if (d > maxDist) {
      maxDist = d;
      maxIndex = i;
    }
  }

  if (maxDist > tolerance) {
    const left = simplifyCoordinates(coords.slice(0, maxIndex + 1), tolerance);
    const right = simplifyCoordinates(coords.slice(maxIndex), tolerance);
    return [...left.slice(0, -1), ...right];
  }

  return [coords[0], coords[endIndex]];
}

function parseCoordinateNode(node) {
  const lat = Number.parseFloat(node.getAttribute('lat'));
  const lon = Number.parseFloat(node.getAttribute('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6];
}

function extractIsoDate(parentEl) {
  if (!parentEl) return new Date().toISOString().slice(0, 10);
  const timeEl = parentEl.querySelector('time');
  const raw = timeEl?.textContent?.trim();
  if (!raw) return new Date().toISOString().slice(0, 10);
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return new Date().toISOString().slice(0, 10);
  return parsed.toISOString().slice(0, 10);
}

function getDirectChildText(parentEl, tagName) {
  if (!parentEl) return '';
  for (const child of parentEl.children) {
    if (child.tagName.toLowerCase() === tagName.toLowerCase()) {
      return (child.textContent || '').trim();
    }
  }
  return '';
}

export function parseGpxToFeatures(gpxXmlText, { tolerance = 0.00005, fallbackName = 'GPX-Track' } = {}) {
  if (typeof gpxXmlText !== 'string' || !gpxXmlText.trim()) {
    throw new GitHubSyncError('GPX-Datei ist leer.', 422, 'EMPTY_GPX');
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(gpxXmlText, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new GitHubSyncError('Ungültiges GPX/XML-Format.', 422, 'INVALID_GPX_XML');
  }

  const features = [];
  const metaTime = extractIsoDate(doc.querySelector('metadata'));

  // 1. Tracks (<trk> -> <trkseg> -> <trkpt>)
  const trkNodes = [...doc.querySelectorAll('trk')];
  trkNodes.forEach((trk, trkIdx) => {
    const trkName = getDirectChildText(trk, 'name') || `${fallbackName} ${trkIdx + 1}`;
    const trkDesc = getDirectChildText(trk, 'desc');
    const trkDate = extractIsoDate(trk) || metaTime;

    const segments = [...trk.querySelectorAll('trkseg')];
    segments.forEach((seg, segIdx) => {
      const pts = [...seg.querySelectorAll('trkpt')]
        .map(parseCoordinateNode)
        .filter(Boolean);

      if (pts.length >= 2) {
        const simplified = simplifyCoordinates(pts, tolerance);
        features.push({
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: simplified.length >= 2 ? simplified : pts
          },
          properties: {
            id: `feat-${crypto.randomUUID()}`,
            name: segments.length > 1 ? `${trkName} (Teil ${segIdx + 1})` : trkName,
            category: 'street',
            visitedAt: trkDate,
            notes: trkDesc
          }
        });
      } else if (pts.length === 1) {
        features.push({
          type: 'Feature',
          geometry: {
            type: 'Point',
            coordinates: pts[0]
          },
          properties: {
            id: `feat-${crypto.randomUUID()}`,
            name: trkName,
            category: 'place',
            visitedAt: trkDate,
            notes: trkDesc
          }
        });
      }
    });
  });

  // 2. Routes (<rte> -> <rtept>)
  const rteNodes = [...doc.querySelectorAll('rte')];
  rteNodes.forEach((rte, rteIdx) => {
    const rteName = getDirectChildText(rte, 'name') || `Route ${rteIdx + 1}`;
    const rteDesc = getDirectChildText(rte, 'desc');
    const rteDate = extractIsoDate(rte) || metaTime;
    const pts = [...rte.querySelectorAll('rtept')]
      .map(parseCoordinateNode)
      .filter(Boolean);

    if (pts.length >= 2) {
      const simplified = simplifyCoordinates(pts, tolerance);
      features.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: simplified.length >= 2 ? simplified : pts
        },
        properties: {
          id: `feat-${crypto.randomUUID()}`,
          name: rteName,
          category: 'street',
          visitedAt: rteDate,
          notes: rteDesc
        }
      });
    }
  });

  // 3. Waypoints (<wpt>)
  const wptNodes = [...doc.querySelectorAll('wpt')];
  wptNodes.forEach((wpt, wptIdx) => {
    const coord = parseCoordinateNode(wpt);
    if (!coord) return;
    const wptName = getDirectChildText(wpt, 'name') || `Wegpunkt ${wptIdx + 1}`;
    const wptDesc = getDirectChildText(wpt, 'desc');
    const wptDate = extractIsoDate(wpt) || metaTime;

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
    throw new GitHubSyncError('Keine gültigen Tracks, Routen oder Wegpunkte in der GPX-Datei gefunden.', 422, 'NO_GPX_FEATURES');
  }

  return features;
}

export function slugifyHeading(text = '') {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function escapeRegExp(str = '') {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractFrontmatterTitle(markdown = '') {
  const fmMatch = markdown.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!fmMatch) return '';
  const titleMatch = fmMatch[1].match(/^title:\s*["']?(.+?)["']?\s*$/m);
  return titleMatch ? titleMatch[1].trim() : '';
}

function stripFrontmatter(markdown = '') {
  return markdown.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '');
}

export class GitHubGeoJsonClient {
  constructor({ owner, repo, branch = 'master', path = 'locations/data/visited.geojson', token = '' }) {
    this.owner = owner.trim();
    this.repo = repo.trim();
    this.branch = branch.trim() || 'master';
    this.path = path.replace(/^\/+/, '').trim();
    this.token = token.trim();
    this.baseUrl = 'https://api.github.com';
  }

  _headers() {
    if (!this.token) {
      throw new GitHubSyncError('Kein GitHub Personal Access Token angegeben.', 401, 'MISSING_TOKEN');
    }
    return {
      'Accept': 'application/vnd.github+json',
      'Authorization': `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28'
    };
  }

  async verifyWriteAccess() {
    const repoUrl = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
    const res = await fetch(repoUrl, { headers: this._headers(), cache: 'no-store' });

    if (res.status === 401) {
      throw new GitHubSyncError('GitHub-Token ungültig oder abgelaufen (401).', 401, 'AUTH_INVALID');
    }
    if (res.status === 403) {
      throw new GitHubSyncError('Zugriff verweigert (403). Prüfe Token-Scopes/Repository-Rechte.', 403, 'AUTH_FORBIDDEN');
    }
    if (res.status === 404) {
      throw new GitHubSyncError('Repository nicht gefunden oder Token hat keinen Zugriff darauf (404).', 404, 'REPO_NOT_FOUND');
    }
    if (!res.ok) {
      throw new GitHubSyncError(`Repository-Prüfung fehlgeschlagen (HTTP ${res.status}).`, res.status, 'REPO_CHECK_FAILED');
    }

    const repoData = await res.json();
    const canPush = Boolean(repoData?.permissions?.push || repoData?.permissions?.admin);
    if (!canPush) {
      throw new GitHubSyncError(
        'Token besitzt keinen Schreibzugriff (Contents: Read & Write) auf dieses Repository.',
        403,
        'INSUFFICIENT_WRITE_PERMISSION'
      );
    }

    return {
      defaultBranch: repoData.default_branch || this.branch,
      permissions: repoData.permissions
    };
  }

  async fetchGeoJsonFile() {
    const encodedPath = this.path.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(this.branch)}`;

    const res = await fetch(url, { headers: this._headers(), cache: 'no-store' });

    if (res.status === 404) {
      return {
        sha: null,
        data: { type: 'FeatureCollection', features: [] },
        isNewFile: true
      };
    }

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new GitHubSyncError(
        errBody.message || `Fehler beim Laden der GeoJSON-Datei (HTTP ${res.status}).`,
        res.status,
        'FETCH_FAILED'
      );
    }

    const fileJson = await res.json();
    const decoded = decodeBase64ToUtf8(fileJson.content || '');
    let parsed;
    try {
      parsed = JSON.parse(decoded);
    } catch {
      throw new GitHubSyncError('Vorhandene GeoJSON-Datei enthält invalides JSON.', 422, 'INVALID_JSON');
    }

    if (!parsed || parsed.type !== 'FeatureCollection' || !Array.isArray(parsed.features)) {
      throw new GitHubSyncError('Datei ist keine gültige GeoJSON FeatureCollection.', 422, 'INVALID_GEOJSON');
    }

    return {
      sha: fileJson.sha,
      data: parsed,
      isNewFile: false
    };
  }

  async saveGeoJsonFile(featureCollection, expectedSha = null, commitMessage = '') {
    if (!featureCollection || featureCollection.type !== 'FeatureCollection' || !Array.isArray(featureCollection.features)) {
      throw new GitHubSyncError('Ungültige FeatureCollection zum Speichern.', 422, 'INVALID_PAYLOAD');
    }

    const encodedPath = this.path.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodedPath}`;
    const formattedJson = `${JSON.stringify(featureCollection, null, 2)}\n`;
    const contentBase64 = encodeUtf8ToBase64(formattedJson);

    const payload = {
      message: commitMessage || `feat(map): update visited places (${featureCollection.features.length} features)`,
      content: contentBase64,
      branch: this.branch
    };

    if (expectedSha) {
      payload.sha = expectedSha;
    }

    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        ...this._headers(),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });

    if (res.status === 409) {
      throw new GitHubSyncError(
        'Versionskonflikt (409): Die Datei im Repository wurde zwischenzeitlich geändert. Bitte zuerst neu laden.',
        409,
        'SHA_CONFLICT'
      );
    }

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new GitHubSyncError(
        errBody.message || `Speichern auf GitHub fehlgeschlagen (HTTP ${res.status}).`,
        res.status,
        'SAVE_FAILED'
      );
    }

    const result = await res.json();
    return {
      sha: result?.content?.sha || null,
      commitSha: result?.commit?.sha || null,
      commitUrl: result?.commit?.html_url || null
    };
  }
}

export class GitHubMediaClient {
  constructor({
    owner = 'dumpeldown',
    repo = 'jessemail',
    branch = 'main',
    folderPath = 'src/assets/img/uploads',
    publicBaseUrl = 'https://jessemail.de/assets/img/uploads',
    travelFolder = 'src/travel',
    blogBaseUrl = 'https://jessemail.de/travel',
    token = ''
  }) {
    this.owner = owner.trim();
    this.repo = repo.trim();
    this.branch = branch.trim();
    this.folderPath = folderPath.replace(/^\/+|\/+$/g, '').trim();
    this.publicBaseUrl = publicBaseUrl.replace(/\/+$/g, '').trim();
    this.travelFolder = travelFolder.replace(/^\/+|\/+$/g, '').trim();
    this.blogBaseUrl = blogBaseUrl.replace(/\/+$/g, '').trim();
    this.token = token.trim();
    this.baseUrl = 'https://api.github.com';
    this._travelPostsCache = null;
  }

  _headers() {
    const headers = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    return headers;
  }

  buildPublicUrl(fileName, downloadUrl = '') {
    if (this.publicBaseUrl) {
      return `${this.publicBaseUrl}/${fileName.split('/').map(encodeURIComponent).join('/')}`;
    }
    return downloadUrl || `https://raw.githubusercontent.com/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/${encodeURIComponent(this.branch)}/${this.folderPath}/${encodeURIComponent(fileName)}`;
  }

  async listImages() {
    if (!this.owner || !this.repo || !this.folderPath) {
      throw new GitHubSyncError('Owner, Repository oder Ordnerpfad für Medien fehlt.', 422, 'INVALID_MEDIA_CONFIG');
    }

    const encodedPath = this.folderPath.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodedPath}?ref=${encodeURIComponent(this.branch)}`;
    const response = await fetch(url, { headers: this._headers(), cache: 'no-store' });

    if (!response.ok) {
      throw new GitHubSyncError(`Foto-Verzeichnis konnte nicht geladen werden (HTTP ${response.status}).`, response.status, 'MEDIA_FETCH_ERROR');
    }

    const items = await response.json();
    if (!Array.isArray(items)) {
      throw new GitHubSyncError('Angegebener Medienpfad ist kein Verzeichnis.', 422, 'NOT_A_DIRECTORY');
    }

    const imageExt = /\.(jpe?g|png|webp|gif|avif)$/i;
    return items
      .filter((item) => item.type === 'file' && imageExt.test(item.name))
      .map((item) => {
        const parsed = item.name.match(/^(.*?)(\.[^.]+)$/);
        const baseId = parsed ? parsed[1] : item.name;
        return {
          name: item.name,
          baseId,
          path: item.path,
          sha: item.sha,
          size: item.size,
          publicUrl: this.buildPublicUrl(item.name, item.download_url),
          rawUrl: item.download_url
        };
      })
      .sort((a, b) => b.name.localeCompare(a.name));
  }

  async getTravelPosts(forceRefresh = false) {
    if (this._travelPostsCache && !forceRefresh) {
      return this._travelPostsCache;
    }

    const encodedFolder = this.travelFolder.split('/').map(encodeURIComponent).join('/');
    const listUrl = `${this.baseUrl}/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents/${encodedFolder}?ref=${encodeURIComponent(this.branch)}`;
    const res = await fetch(listUrl, { headers: this._headers(), cache: 'no-store' });
    if (!res.ok) {
      throw new GitHubSyncError(`Travel-Beiträge konnten nicht geladen werden (HTTP ${res.status}).`, res.status, 'TRAVEL_FETCH_ERROR');
    }

    const entries = await res.json();
    if (!Array.isArray(entries)) {
      this._travelPostsCache = [];
      return [];
    }

    const mdFiles = entries.filter((item) => item.type === 'file' && /\.md$/i.test(item.name) && item.name.toLowerCase() !== 'index.md');
    const posts = [];

    for (const file of mdFiles) {
      try {
        const fileRes = await fetch(file.url, { headers: this._headers(), cache: 'no-store' });
        if (!fileRes.ok) continue;
        const fileData = await fileRes.json();
        if (!fileData.content) continue;
        const rawMarkdown = decodeBase64ToUtf8(fileData.content);
        const slug = file.name.replace(/\.md$/i, '');
        const postTitle = extractFrontmatterTitle(rawMarkdown) || slug;
        const postUrl = `${this.blogBaseUrl}/${encodeURIComponent(slug)}/`;
        posts.push({
          fileName: file.name,
          slug,
          postTitle,
          postUrl,
          body: stripFrontmatter(rawMarkdown)
        });
      } catch {
        // Einzelne unlesbare Datei überspringen
      }
    }

    this._travelPostsCache = posts;
    return posts;
  }

  /**
   * Finds the enclosing h1 (# ...) above a referenced image in src/travel/*.md
   * and returns matching Travel-Blog links once when adding/selecting the photo.
   */
  async findTravelBlogLinksForImage(imageFileName, { forceRefresh = false } = {}) {
    const posts = await this.getTravelPosts(forceRefresh);
    const parsed = imageFileName.match(/^(.*?)(\.[^.]+)$/);
    const baseId = parsed ? parsed[1] : imageFileName;

    // Match full filename (e.g. 78529.jpg) or optimized/base identifier (e.g. 78529-1200w.jpeg or 78529)
    const tokenPattern = baseId && baseId.length >= 3
      ? new RegExp(`(?:${escapeRegExp(imageFileName)}|${escapeRegExp(baseId)}(?:-\\d+w)?\\.(?:jpe?g|png|webp|gif|avif)|\\b${escapeRegExp(baseId)}\\b)`, 'i')
      : new RegExp(escapeRegExp(imageFileName), 'i');

    const matches = [];

    for (const post of posts) {
      const lines = post.body.split(/\r?\n/);
      let currentH1Text = '';
      let currentH1Anchor = '';

      for (const line of lines) {
        const h1Match = line.match(/^#\s+(.+)$/);
        if (h1Match) {
          currentH1Text = h1Match[1].trim();
          currentH1Anchor = slugifyHeading(currentH1Text);
          continue;
        }

        if (tokenPattern.test(line)) {
          const url = currentH1Anchor ? `${post.postUrl}#${currentH1Anchor}` : post.postUrl;
          const label = currentH1Text ? `${post.postTitle} — ${currentH1Text}` : post.postTitle;
          if (!matches.some((m) => m.url === url)) {
            matches.push({
              url,
              postUrl: post.postUrl,
              h1Text: currentH1Text,
              h1Anchor: currentH1Anchor,
              postTitle: post.postTitle,
              label
            });
          }
        }
      }
    }

    return matches;
  }
}
