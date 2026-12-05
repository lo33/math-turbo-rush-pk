/**
 * Math Turbo Rush — Time-Limited PK Track Backend (Cloudflare Workers + KV)
 *
 * API Routes:
 *   POST /api/create-track  -> Create a new time-limited PK track & seed creator as #1
 *   GET  /api/track?code=XX -> Fetch track metadata, live countdown & sorted leaderboard
 *   POST /api/submit-score  -> Submit challenger score (PB-only upsert, rejects if expired)
 *   *                       -> Serve static frontend from ./public via env.ASSETS
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ALLOWED_HOURS = new Set([24, 72, 168]);
const HALL_OF_FAME_RETENTION_SEC = 30 * 24 * 3600; // Keep expired Hall of Fame readable for 30 days
const MAX_LEADERBOARD_SIZE = 100;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function generateTrackCode(len = 6) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function sanitizeName(raw, fallback, maxLen = 16) {
  const cleaned = String(raw || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, maxLen);
  return cleaned || fallback;
}

function sortLeaderboard(list) {
  return (Array.isArray(list) ? list : [])
    .filter((r) => r && typeof r.name === 'string' && r.name.trim())
    .map((r) => ({
      name: String(r.name).trim().slice(0, 16),
      stage: Math.max(1, Math.min(10, Math.round(Number(r.stage) || 1))),
      time: Number(Math.max(0.1, Number(r.time) || 999.9).toFixed(1)),
      updatedAt: Number(r.updatedAt) || Date.now(),
      ...(r.clientId ? { clientId: String(r.clientId).slice(0, 48) } : {})
    }))
    .sort((a, b) => {
      if (b.stage !== a.stage) return b.stage - a.stage;
      if (a.time !== b.time) return a.time - b.time;
      return a.updatedAt - b.updatedAt;
    })
    .slice(0, MAX_LEADERBOARD_SIZE);
}

function computeKvTtlSec(expiresAt, now) {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return Math.max(3600, remainingSec + HALL_OF_FAME_RETENTION_SEC);
}

async function handleCreateTrack(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: '無效的 JSON 請求格式' }, 400);
  }

  const trackName = sanitizeName(body.trackName, '極速心算秋名山', 32);
  const creatorName = sanitizeName(body.creatorName, 'Racer #1', 16);
  const rawHours = Number(body.durationHours);
  const durationHours = ALLOWED_HOURS.has(rawHours) ? rawHours : 24;
  const stage = Math.max(1, Math.min(10, Math.round(Number(body.stage) || 1)));
  const time = Number(Math.max(0.1, Number(body.time) || 60.0).toFixed(1));

  // Generate unique 6-character code
  let code = '';
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = generateTrackCode(6);
    const exists = await env.TRACK_KV.get(`track:${candidate}`);
    if (!exists) {
      code = candidate;
      break;
    }
  }
  if (!code) {
    return jsonResponse({ ok: false, error: '賽道代碼產生忙碌中，請稍後再試' }, 503);
  }

  const now = Date.now();
  const expiresAt = now + durationHours * 3600 * 1000;
  const clientId = sanitizeName(body.clientId, '', 48);
  const track = {
    code,
    name: trackName,
    creatorName,
    durationHours,
    createdAt: now,
    expiresAt,
    leaderboard: [
      {
        name: creatorName,
        stage,
        time,
        updatedAt: now,
        ...(clientId ? { clientId } : {})
      }
    ]
  };

  await env.TRACK_KV.put(`track:${code}`, JSON.stringify(track), {
    expirationTtl: computeKvTtlSec(expiresAt, now)
  });

  return jsonResponse({
    ok: true,
    code,
    track,
    serverNow: now,
    expired: false
  });
}

async function handleGetTrack(url, env) {
  const code = String(url.searchParams.get('code') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code || code.length < 4 || code.length > 12) {
    return jsonResponse({ ok: false, error: '賽道代碼格式不正確' }, 400);
  }

  const track = await env.TRACK_KV.get(`track:${code}`, 'json');
  if (!track) {
    return jsonResponse({ ok: false, error: '找不到此 PK 賽道，可能代碼錯誤或已超過保留期限' }, 404);
  }

  track.leaderboard = sortLeaderboard(track.leaderboard);
  const now = Date.now();
  return jsonResponse({
    ok: true,
    track,
    serverNow: now,
    expired: now >= Number(track.expiresAt || 0)
  });
}

async function handleSubmitScore(request, env) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: '無效的 JSON 請求格式' }, 400);
  }

  const code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code) {
    return jsonResponse({ ok: false, error: '缺少賽道代碼' }, 400);
  }

  const track = await env.TRACK_KV.get(`track:${code}`, 'json');
  if (!track) {
    return jsonResponse({ ok: false, error: '找不到此 PK 賽道' }, 404);
  }

  const now = Date.now();
  if (now >= Number(track.expiresAt || 0)) {
    track.leaderboard = sortLeaderboard(track.leaderboard);
    return jsonResponse({
      ok: false,
      expired: true,
      error: '此 PK 賽道已封館結算，無法再提交成績！',
      track,
      serverNow: now
    }, 403);
  }

  const name = sanitizeName(body.name, 'Racer #1', 16);
  const clientId = sanitizeName(body.clientId, '', 48);
  const stage = Math.max(1, Math.min(10, Math.round(Number(body.stage) || 1)));
  const time = Number(Math.max(0.1, Number(body.time) || 999.9).toFixed(1));

  const board = sortLeaderboard(track.leaderboard);
  const idx = board.findIndex((r) => r.name.toLowerCase() === name.toLowerCase());
  let updated = false;

  if (idx >= 0) {
    const prev = board[idx];
    if (prev.clientId && clientId && prev.clientId !== clientId) {
      return jsonResponse({
        ok: false,
        duplicateName: true,
        error: `此賽道已經有「${prev.name}」這個名字了，請更換不重複的暱稱！`,
        track,
        serverNow: now
      }, 409);
    }
    const isBetter = stage > prev.stage || (stage === prev.stage && time < prev.time);
    if (isBetter) {
      board[idx] = {
        name: prev.name,
        stage,
        time,
        updatedAt: now,
        ...(clientId ? { clientId } : prev.clientId ? { clientId: prev.clientId } : {})
      };
      updated = true;
    }
  } else {
    board.push({ name, stage, time, updatedAt: now, ...(clientId ? { clientId } : {}) });
    updated = true;
  }

  track.leaderboard = sortLeaderboard(board);
  const rank = track.leaderboard.findIndex((r) => r.name.toLowerCase() === name.toLowerCase()) + 1;

  if (updated) {
    await env.TRACK_KV.put(`track:${code}`, JSON.stringify(track), {
      expirationTtl: computeKvTtlSec(track.expiresAt, now)
    });
  }

  return jsonResponse({
    ok: true,
    updated,
    rank: rank > 0 ? rank : track.leaderboard.length + 1,
    track,
    serverNow: now,
    expired: false
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Handle CORS preflight for API routes
    if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname.startsWith('/api/')) {
      if (!env.TRACK_KV) {
        return jsonResponse({
          ok: false,
          error: 'Cloudflare KV（TRACK_KV）尚未綁定，請在 wrangler.toml 或 Dashboard 綁定 TRACK_KV。'
        }, 500);
      }

      if (url.pathname === '/api/create-track' && request.method === 'POST') {
        return handleCreateTrack(request, env);
      }
      if (url.pathname === '/api/track' && request.method === 'GET') {
        return handleGetTrack(url, env);
      }
      if (url.pathname === '/api/submit-score' && request.method === 'POST') {
        return handleSubmitScore(request, env);
      }
      return jsonResponse({ ok: false, error: 'API 路徑不存在' }, 404);
    }

    // Serve static frontend files from ./public
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Math Turbo Rush Worker is running. Static assets binding (ASSETS) not configured.', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
};
