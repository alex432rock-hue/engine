'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '11470', 10);
const TORRSERVER_URL = (process.env.TORRSERVER_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
const TS_TARGET = new URL(TORRSERVER_URL);
const TS_CLIENT = TS_TARGET.protocol === 'https:' ? https : http;

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, Authorization, Accept');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
}

function sendJson(res, statusCode, payload) {
  setCorsHeaders(res);
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function torrServerPost(path, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = TS_CLIENT.request(
      {
        hostname: TS_TARGET.hostname,
        port: TS_TARGET.port || (TS_TARGET.protocol === 'https:' ? 443 : 80),
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: data ? JSON.parse(data) : null });
          } catch {
            resolve({ status: res.statusCode, data: null });
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('TorrServer API timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function resolveLargestFileIndex(infoHash) {
  const hash = infoHash.toLowerCase();
  const res = await torrServerPost('/torrents', {
    action: 'add',
    link: `magnet:?xt=urn:btih:${hash}`,
    save_to_db: false,
  }, 20000);

  const fileStats = res.data && res.data.file_stats;
  if (Array.isArray(fileStats) && fileStats.length > 0) {
    let best = fileStats[0];
    for (const f of fileStats) {
      if ((f.length || 0) > (best.length || 0)) best = f;
    }
    if (typeof best.id === 'number' && best.id > 0) {
      return best.id; // Already 1-based in TorrServer
    }
  }
  return 1;
}

async function proxyTorrentStream(req, res, infoHash, rawIdx) {
  const hash = infoHash.toLowerCase();
  let tsIndex = 1;

  if (rawIdx === '-1') {
    try {
      tsIndex = await resolveLargestFileIndex(hash);
    } catch (err) {
      console.error(`[adapter] Failed to resolve largest file for ${hash}: ${err.message}`);
      tsIndex = 1;
    }
  } else {
    const parsed = parseInt(rawIdx, 10);
    // Stremio uses 0-based fileIdx; TorrServer uses 1-based index
    tsIndex = Number.isFinite(parsed) && parsed >= 0 ? parsed + 1 : 1;
  }

  const streamPath = `/stream?link=${encodeURIComponent(hash)}&index=${tsIndex}&play`;
  const upstreamHeaders = {};
  if (req.headers.range) upstreamHeaders.Range = req.headers.range;
  if (req.headers['user-agent']) upstreamHeaders['User-Agent'] = req.headers['user-agent'];

  const proxyReq = TS_CLIENT.request(
    {
      hostname: TS_TARGET.hostname,
      port: TS_TARGET.port || (TS_TARGET.protocol === 'https:' ? 443 : 80),
      path: streamPath,
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: upstreamHeaders,
    },
    (proxyRes) => {
      setCorsHeaders(res);
      const outHeaders = { ...proxyRes.headers };
      if (!outHeaders['accept-ranges']) {
        outHeaders['accept-ranges'] = 'bytes';
      }
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      if (req.method === 'HEAD') {
        proxyRes.resume();
        res.end();
        return;
      }
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    console.error(`[adapter] TorrServer stream error (${hash}:${tsIndex}): ${err.message}`);
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'TorrServer upstream error', message: err.message });
    } else {
      res.destroy();
    }
  });

  // Immediately abort upstream read-ahead when the player disconnects or seeks
  res.on('close', () => {
    if (!res.writableEnded) {
      proxyReq.destroy();
    }
  });

  proxyReq.end();
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url || '/', `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  if (pathname === '/health') {
    sendJson(res, 200, { status: 'ok', mode: 'ram-only-proxy', torrserver: TORRSERVER_URL });
    return;
  }

  if (pathname === '/settings') {
    if (req.method === 'POST') {
      req.resume();
      sendJson(res, 200, { success: true });
      return;
    }
    sendJson(res, 200, {
      options: [],
      values: {
        serverVersion: '4.20.8',
        appPath: '/tmp/stream-proxy',
        cacheRoot: '/tmp',
        cacheSize: 0,
        btMaxConnections: 120,
        btHandshakeTimeout: 20000,
        btRequestTimeout: 4000,
        btDownloadSpeedSoftLimit: 0,
        btDownloadSpeedHardLimit: 0,
        btMinPeersForStable: 5,
        remoteHttps: '',
        localAddonEnabled: false,
        transcodeProfile: null,
        proxyStreamsEnabled: true,
      },
      baseUrl: `http://${req.headers.host || `127.0.0.1:${PORT}`}`,
    });
    return;
  }

  if (pathname === '/device-info') {
    sendJson(res, 200, { availableHardwareAccelerations: [] });
    return;
  }

  if (pathname === '/network-info') {
    sendJson(res, 200, { availableInterfaces: [] });
    return;
  }

  if (pathname === '/casting') {
    sendJson(res, 200, []);
    return;
  }

  if (pathname === '/stats.json') {
    try {
      const listRes = await torrServerPost('/torrents', { action: 'list' }, 5000);
      const stats = {};
      if (Array.isArray(listRes.data)) {
        for (const t of listRes.data) {
          if (t && t.hash) {
            stats[t.hash] = {
              infoHash: t.hash,
              name: t.title || t.name || t.hash,
              peers: t.active_peers || 0,
              unchoked: t.active_peers || 0,
              queued: t.pending_peers || 0,
              unique: t.total_peers || 0,
              downloadSpeed: t.download_speed || 0,
              uploadSpeed: t.upload_speed || 0,
              streamLen: t.torrent_size || 0,
              streamProgress: t.loaded_size && t.torrent_size ? t.loaded_size / t.torrent_size : 0,
              downloaded: t.loaded_size || 0,
              uploaded: 0,
            };
          }
        }
      }
      sendJson(res, 200, stats);
    } catch {
      sendJson(res, 200, {});
    }
    return;
  }

  // Match Stremio stream path: /:infoHash/:fileIdx or /:infoHash/:fileIdx/:filename
  const streamMatch = pathname.match(/^\/([a-fA-F0-9]{40})\/(-?\d+)(?:\/.*)?$/);
  if (streamMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    await proxyTorrentStream(req, res, streamMatch[1], streamMatch[2]);
    return;
  }

  // Match /:infoHash/stats.json
  const hashStatsMatch = pathname.match(/^\/([a-fA-F0-9]{40})\/stats\.json$/);
  if (hashStatsMatch) {
    sendJson(res, 200, {});
    return;
  }

  sendJson(res, 404, { error: 'Not found', path: pathname });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[engine-adapter] Stremio EngineFS -> TorrServer RAM proxy listening on 0.0.0.0:${PORT}`);
  console.log(`[engine-adapter] Upstream TorrServer: ${TORRSERVER_URL}`);
});
