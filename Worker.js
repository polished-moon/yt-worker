/**
 * ThinkStudy PRO — 3-Layer 403-Proof Unlimited YouTube Search & Playlist Worker
 * Deploy to Cloudflare Workers (e.g., odd-morning-0071.sahilkumarkarjadih.workers.dev)
 *
 * Layer 1: Direct YouTube HTML ytInitialData Parser (bypasses InnerTube HTTP 403)
 * Layer 2: Multi-Client InnerTube API (WEB + ANDROID fallback + continuation tokens)
 * Layer 3: Rotating Public Invidious & Piped API Backup
 * Bonus:   10-minute Cloudflare Edge Cache for instant ~15ms repeat responses
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
  "Content-Type": "application/json; charset=utf-8"
};

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const YT_COOKIE = "CONSENT=YES+cb.20210328-17-p0.en+FX+678; PREF=hl=en&gl=IN";

const INVIDIOUS_INSTANCES = [
  "https://inv.nadeko.net",
  "https://invidious.nerdvpn.de",
  "https://yewtu.be",
  "https://vid.puffyan.us"
];

const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.private.coffee"
];

function jsonResp(obj, status = 200, cacheSec = 0) {
  const headers = { ...CORS_HEADERS };
  if (cacheSec > 0 && status === 200) {
    headers["Cache-Control"] = `public, max-age=${cacheSec}`;
  } else {
    headers["Cache-Control"] = "no-store";
  }
  return new Response(JSON.stringify(obj), { status, headers });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    return res;
  } finally {
    clearTimeout(t);
  }
}

function getText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (node.simpleText) return String(node.simpleText);
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || "").join("");
  if (node.content) return String(node.content);
  return "";
}

function parseDurationLabelToSec(label) {
  if (!label) return 0;
  const clean = String(label).trim();
  if (!/^\d+(:\d{1,2}){1,2}$/.test(clean)) return 0;
  const parts = clean.split(":").map((n) => parseInt(n, 10) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function formatDurationSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (!s) return "Lesson";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function parseViewsCount(label) {
  if (!label) return 0;
  const str = String(label).replace(/,/g, "").toUpperCase();
  const m = str.match(/([\d.]+)\s*([KMB])?/);
  if (!m) return 0;
  const val = parseFloat(m[1]) || 0;
  const unit = m[2] || "";
  if (unit === "B") return Math.round(val * 1e9);
  if (unit === "M") return Math.round(val * 1e6);
  if (unit === "K") return Math.round(val * 1e3);
  return Math.round(val);
}

function formatViewsCount(num) {
  const n = Number(num) || 0;
  if (!n) return "";
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M views";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, "") + "K views";
  return n + " views";
}

function pickThumb(thumbsObj, vid) {
  const arr = Array.isArray(thumbsObj) ? thumbsObj : (thumbsObj && thumbsObj.thumbnails) || [];
  if (arr.length) {
    const best = arr[arr.length - 1];
    if (best && best.url) {
      return best.url.startsWith("//") ? "https:" + best.url : best.url;
    }
  }
  return vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : "";
}

/**
 * Balanced-brace JSON extractor for var ytInitialData = {...};
 */
function extractYtInitialData(html) {
  const markers = [
    "var ytInitialData = ",
    'window["ytInitialData"] = ',
    "ytInitialData = "
  ];
  let startIdx = -1;
  for (const m of markers) {
    const idx = html.indexOf(m);
    if (idx !== -1) {
      startIdx = idx + m.length;
      break;
    }
  }
  if (startIdx === -1) return null;
  while (startIdx < html.length && (html[startIdx] === " " || html[startIdx] === "\t" || html[startIdx] === "\n")) startIdx++;
  if (html[startIdx] === "'") {
    let j = startIdx + 1;
    let escM = false;
    for (; j < html.length; j++) {
      if (escM) { escM = false; continue; }
      if (html[j] === "\\") { escM = true; continue; }
      if (html[j] === "'") break;
    }
    if (j < html.length) {
      try {
        const raw = html.slice(startIdx + 1, j)
          .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
          .replace(/\\'/g, "'")
          .replace(/\\\\/g, "\\");
        return JSON.parse(raw);
      } catch (_) {}
    }
  }
  while (startIdx < html.length && html[startIdx] !== "{") startIdx++;
  if (startIdx >= html.length) return null;

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) { esc = false; }
      else if (ch === "\\") { esc = true; }
      else if (ch === '"') { inStr = false; }
    } else {
      if (ch === '"') { inStr = true; }
      else if (ch === "{") { depth++; }
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(startIdx, i + 1));
          } catch (_) {
            return null;
          }
        }
      }
    }
  }
  return null;
}

function normalizeVideoRenderer(vr) {
  if (!vr || !vr.videoId) return null;
  const id = String(vr.videoId);
  const title = getText(vr.title) || "Untitled Lesson";
  const channel = getText(vr.ownerText) || getText(vr.longBylineText) || getText(vr.shortBylineText) || "Educator";
  let channelId = "";
  try {
    const runs = (vr.ownerText && vr.ownerText.runs) || (vr.longBylineText && vr.longBylineText.runs) || [];
    channelId = (runs[0] && runs[0].navigationEndpoint && runs[0].navigationEndpoint.browseEndpoint && runs[0].navigationEndpoint.browseEndpoint.browseId) || "";
  } catch (_) {}

  const lengthLabel = getText(vr.lengthText);
  const durationSec = parseDurationLabelToSec(lengthLabel);
  const badges = Array.isArray(vr.badges) ? vr.badges : [];
  const isLive =
    badges.some((b) => /live/i.test(JSON.stringify(b))) ||
    (!lengthLabel && /watching/i.test(getText(vr.viewCountText)));
  const isUpcoming = Boolean(vr.upcomingEventData) || badges.some((b) => /upcoming/i.test(JSON.stringify(b)));

  const viewsLabel = getText(vr.shortViewCountText) || getText(vr.viewCountText) || "";
  const uploadAgo = getText(vr.publishedTimeText) || "";

  return {
    id,
    title,
    channel,
    channelId,
    categoryId: "27",
    categoryName: "Education",
    durationSec,
    durationLabel: isLive ? "LIVE" : (lengthLabel || formatDurationSec(durationSec)),
    viewsCount: parseViewsCount(viewsLabel),
    viewsLabel,
    publishedAt: "",
    uploadAgo,
    liveBroadcastContent: isLive ? "live" : (isUpcoming ? "upcoming" : "none"),
    thumbnail: pickThumb(vr.thumbnail, id),
    description: "",
    chapters: [],
    resources: []
  };
}

function normalizePlaylistRenderer(pr) {
  if (!pr || !pr.playlistId) return null;
  const id = String(pr.playlistId);
  const title = getText(pr.title) || "Study Playlist";
  const channel = getText(pr.shortBylineText) || getText(pr.longBylineText) || "Educator";
  let channelId = "";
  try {
    const runs = (pr.shortBylineText && pr.shortBylineText.runs) || (pr.longBylineText && pr.longBylineText.runs) || [];
    channelId = (runs[0] && runs[0].navigationEndpoint && runs[0].navigationEndpoint.browseEndpoint && runs[0].navigationEndpoint.browseEndpoint.browseId) || "";
  } catch (_) {}
  const itemCount = parseInt(String(pr.videoCount || "0").replace(/[^\d]/g, ""), 10) || 0;
  let thumb = "";
  if (Array.isArray(pr.thumbnails) && pr.thumbnails[0]) {
    thumb = pickThumb(pr.thumbnails[0], "");
  } else if (pr.thumbnail) {
    thumb = pickThumb(pr.thumbnail, "");
  }
  return { id, title, channel, channelId, itemCount, thumbnail: thumb };
}

function normalizeLockupPlaylist(lv) {
  if (!lv || lv.contentType !== "LOCKUP_CONTENT_TYPE_PLAYLIST" || !lv.contentId) return null;
  const id = String(lv.contentId);
  const meta = lv.metadata && lv.metadata.lockupMetadataViewModel;
  const title = (meta && getText(meta.title)) || "Study Playlist";
  let channel = "Educator";
  let itemCount = 0;
  try {
    const rows = (meta && meta.metadata && meta.metadata.contentMetadataViewModel && meta.metadata.contentMetadataViewModel.metadataRows) || [];
    if (rows[0] && rows[0].metadataParts && rows[0].metadataParts[0]) {
      channel = getText(rows[0].metadataParts[0].text) || channel;
    }
  } catch (_) {}
  try {
    const overlays = (lv.contentImage && lv.contentImage.collectionThumbnailViewModel && lv.contentImage.collectionThumbnailViewModel.primaryThumbnail && lv.contentImage.collectionThumbnailViewModel.primaryThumbnail.thumbnailViewModel && lv.contentImage.collectionThumbnailViewModel.primaryThumbnail.thumbnailViewModel.overlays) || [];
    const txt = JSON.stringify(overlays);
    const m = txt.match(/(\d+)\s*videos?/i);
    if (m) itemCount = parseInt(m[1], 10) || 0;
  } catch (_) {}
  let thumb = "";
  try {
    const imgs = lv.contentImage.collectionThumbnailViewModel.primaryThumbnail.thumbnailViewModel.image.sources;
    if (Array.isArray(imgs) && imgs.length) thumb = imgs[imgs.length - 1].url || "";
  } catch (_) {}
  return { id, title, channel, channelId: "", itemCount, thumbnail: thumb };
}

function collectSearchResults(root, type) {
  const items = [];
  let nextPageToken = "";
  const seen = new Set();

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const el of node) walk(el);
      return;
    }
    if (type === "video" && node.videoRenderer) {
      const v = normalizeVideoRenderer(node.videoRenderer);
      if (v && !seen.has(v.id)) { seen.add(v.id); items.push(v); }
      return;
    }
    if (type === "playlist" && node.playlistRenderer) {
      const p = normalizePlaylistRenderer(node.playlistRenderer);
      if (p && !seen.has(p.id)) { seen.add(p.id); items.push(p); }
      return;
    }
    if (type === "playlist" && node.lockupViewModel) {
      const p = normalizeLockupPlaylist(node.lockupViewModel);
      if (p && !seen.has(p.id)) { seen.add(p.id); items.push(p); }
      return;
    }
    if (node.continuationItemRenderer) {
      try {
        const tok = node.continuationItemRenderer.continuationEndpoint.continuationCommand.token;
        if (tok && !nextPageToken) nextPageToken = String(tok);
      } catch (_) {}
      return;
    }
    for (const k of Object.keys(node)) {
      if (k === "trackingParams" || k === "clickTrackingParams" || k === "loggingDirectives") continue;
      walk(node[k]);
    }
  }

  walk(root);
  return { items, nextPageToken };
}

function collectPlaylistData(root, playlistId) {
  const videos = [];
  const seenVid = new Set();
  let nextPageToken = "";
  const meta = {
    id: playlistId || "",
    title: "Study Playlist",
    channel: "Educator",
    channelId: "",
    thumbnail: "",
    itemCount: 0
  };

  try {
    const hdr = root.header && (root.header.playlistHeaderRenderer || root.header.pageHeaderRenderer);
    if (hdr) {
      if (hdr.title) meta.title = getText(hdr.title) || meta.title;
      if (hdr.pageTitle) meta.title = getText(hdr.pageTitle) || meta.title;
      if (hdr.ownerText) meta.channel = getText(hdr.ownerText) || meta.channel;
      if (hdr.numVideosText) {
        const m = getText(hdr.numVideosText).replace(/,/g, "").match(/(\d+)/);
        if (m) meta.itemCount = parseInt(m[1], 10) || 0;
      }
      if (hdr.playlistHeaderBanner && hdr.playlistHeaderBanner.heroPlaylistThumbnailRenderer) {
        meta.thumbnail = pickThumb(hdr.playlistHeaderBanner.heroPlaylistThumbnailRenderer.thumbnail, "");
      }
    }
    const micro = root.microformat && root.microformat.microformatDataRenderer;
    if (micro) {
      if (micro.title && meta.title === "Study Playlist") meta.title = micro.title;
      if (micro.thumbnail && !meta.thumbnail) meta.thumbnail = pickThumb(micro.thumbnail, "");
    }
    const pm = root.metadata && root.metadata.playlistMetadataRenderer;
    if (pm && pm.title && meta.title === "Study Playlist") meta.title = pm.title;
  } catch (_) {}

  function pushVideoItem(vid, title, channel, channelId, durationSec, lengthLabel, thumbObj, isUnavail) {
    if (vid && seenVid.has(vid)) return;
    if (vid) seenVid.add(vid);
    videos.push({
      id: vid || `unavail_${videos.length}`,
      title: title || "Untitled Lesson",
      channel: isUnavail ? "Unavailable on YouTube" : (channel || meta.channel || "Educator"),
      channelId: channelId || meta.channelId || "",
      categoryId: "27",
      categoryName: isUnavail ? "Unavailable" : "Education",
      durationSec: isUnavail ? 0 : (durationSec || 0),
      durationLabel: isUnavail ? "Unavailable" : (lengthLabel || formatDurationSec(durationSec || 0)),
      viewsCount: 0,
      viewsLabel: "",
      publishedAt: "",
      uploadAgo: "",
      liveBroadcastContent: "none",
      thumbnail: isUnavail ? "" : (typeof thumbObj === "string" ? thumbObj : pickThumb(thumbObj, vid)),
      description: "",
      chapters: [],
      resources: [],
      isUnavailable: Boolean(isUnavail),
      unavailableReason: isUnavail ? (/deleted/i.test(title || "") ? "Deleted on YouTube" : "Private / Deleted on YouTube") : ""
    });
  }

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const el of node) walk(el);
      return;
    }

    // 1. Standard Desktop & Mobile playlistVideoRenderer / playlistPanelVideoRenderer
    const pvr = node.playlistVideoRenderer || node.playlistPanelVideoRenderer;
    if (pvr) {
      const vid = pvr.videoId || "";
      const title = getText(pvr.title) || "Untitled Lesson";
      const isUnavail = !vid || /^(private video|deleted video)$/i.test(title.trim()) || pvr.isPlayable === false;
      const channel = getText(pvr.shortBylineText) || getText(pvr.longBylineText) || meta.channel || "Educator";
      let chId = "";
      try {
        const runs = (pvr.shortBylineText && pvr.shortBylineText.runs) || [];
        if (runs[0] && runs[0].navigationEndpoint && runs[0].navigationEndpoint.browseEndpoint) {
          chId = runs[0].navigationEndpoint.browseEndpoint.browseId || "";
        }
      } catch (_) {}
      const lengthLabel = getText(pvr.lengthText);
      const durationSec = parseInt(pvr.lengthSeconds || "0", 10) || parseDurationLabelToSec(lengthLabel);
      pushVideoItem(vid, title, channel, chId, durationSec, lengthLabel, pvr.thumbnail, isUnavail);
      return;
    }

    // 2. YouTube 2025/2026 Unified lockupViewModel (Video inside Playlist)
    if (node.lockupViewModel && node.lockupViewModel.contentId && node.lockupViewModel.contentType !== "LOCKUP_CONTENT_TYPE_PLAYLIST") {
      const lv = node.lockupViewModel;
      const vid = String(lv.contentId || "");
      if (/^[A-Za-z0-9_-]{11}$/.test(vid)) {
        const lm = lv.metadata && lv.metadata.lockupMetadataViewModel;
        const title = (lm && getText(lm.title)) || "Untitled Lesson";
        let channel = meta.channel || "Educator";
        try {
          const rows = lm && lm.metadata && lm.metadata.contentMetadataViewModel && lm.metadata.contentMetadataViewModel.metadataRows;
          if (Array.isArray(rows) && rows[0] && Array.isArray(rows[0].metadataParts) && rows[0].metadataParts[0]) {
            channel = getText(rows[0].metadataParts[0].text) || channel;
          }
        } catch (_) {}
        let lengthLabel = "";
        try {
          const overlays = lv.contentImage && lv.contentImage.thumbnailViewModel && lv.contentImage.thumbnailViewModel.overlays;
          if (Array.isArray(overlays)) {
            for (const ov of overlays) {
              const badges = ov && ov.thumbnailBottomOverlayViewModel && ov.thumbnailBottomOverlayViewModel.badges;
              if (Array.isArray(badges) && badges[0] && badges[0].thumbnailBadgeViewModel && badges[0].thumbnailBadgeViewModel.text) {
                lengthLabel = String(badges[0].thumbnailBadgeViewModel.text);
              }
            }
          }
        } catch (_) {}
        const durationSec = parseDurationLabelToSec(lengthLabel);
        const isUnavail = /^(private video|deleted video)$/i.test(title.trim());
        pushVideoItem(vid, title, channel, "", durationSec, lengthLabel, `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`, isUnavail);
        return;
      }
    }

    // 3. Mobile / Compact / Grid video renderers (m.youtube.com & ANDROID client)
    const vr = node.videoWithContextRenderer || node.compactVideoRenderer || node.gridVideoRenderer || node.videoRenderer;
    if (vr && vr.videoId) {
      const vid = String(vr.videoId);
      const title = getText(vr.title || vr.headline) || "Untitled Lesson";
      const channel = getText(vr.shortBylineText || vr.ownerText || vr.longBylineText) || meta.channel || "Educator";
      const lengthLabel = getText(vr.lengthText);
      const durationSec = parseInt(vr.lengthSeconds || "0", 10) || parseDurationLabelToSec(lengthLabel);
      const isUnavail = /^(private video|deleted video)$/i.test(title.trim());
      pushVideoItem(vid, title, channel, "", durationSec, lengthLabel, vr.thumbnail, isUnavail);
      return;
    }

    if (node.continuationItemRenderer) {
      try {
        const tok = node.continuationItemRenderer.continuationEndpoint.continuationCommand.token;
        if (tok && !nextPageToken) nextPageToken = String(tok);
      } catch (_) {}
      return;
    }
    if (node.nextContinuationData && node.nextContinuationData.continuation && !nextPageToken) {
      nextPageToken = String(node.nextContinuationData.continuation);
    }

    for (const k of Object.keys(node)) {
      if (k === "trackingParams" || k === "clickTrackingParams" || k === "loggingDirectives") continue;
      walk(node[k]);
    }
  }

  walk(root);
  if (!meta.thumbnail) {
    const firstPlayable = videos.find((v) => !v.isUnavailable && v.thumbnail);
    if (firstPlayable) meta.thumbnail = firstPlayable.thumbnail;
  }
  if (!meta.itemCount && videos.length) meta.itemCount = videos.length;
  return { meta, videos, nextPageToken };
}

/* ================= LAYER 1: DIRECT YOUTUBE HTML ytInitialData ================= */
async function searchViaHtml(query, type, liveOnly) {
  let sp = type === "playlist" ? "EgIQAw%3D%3D" : (liveOnly ? "EgJAAQ%3D%3D" : "EgIQAQ%3D%3D");
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=${sp}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      "User-Agent": BROWSER_UA,
      "Accept-Language": "en-US,en;q=0.9",
      "Cookie": YT_COOKIE
    }
  }, 4500);
  if (!res.ok) throw new Error(`HTML HTTP ${res.status}`);
  const html = await res.text();
  const data = extractYtInitialData(html);
  if (!data) throw new Error("ytInitialData not found");
  const parsed = collectSearchResults(data, type);
  if (!parsed.items.length) throw new Error("HTML returned 0 items");
  return parsed;
}

async function playlistViaHtml(playlistId) {
  const urls = [
    `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
    `https://m.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`
  ];
  const tasks = urls.map(async (url, idx) => {
    const ua = idx === 1
      ? "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
      : BROWSER_UA;
    const res = await fetchWithTimeout(url, {
      headers: { "User-Agent": ua, "Accept-Language": "en-US,en;q=0.9", "Cookie": YT_COOKIE }
    }, 5500);
    if (!res.ok) throw new Error(`Playlist HTML HTTP ${res.status}`);
    const htmlText = await res.text();
    const data = extractYtInitialData(htmlText);
    if (!data) throw new Error("Playlist ytInitialData not found");
    const parsed = collectPlaylistData(data, playlistId);
    if (!parsed.videos.length) throw new Error("Playlist HTML returned 0 videos");
    return parsed;
  });
  return await Promise.any(tasks);
}

/* ================= LAYER 2: MULTI-CLIENT INNERTUBE ================= */
async function innerTubePost(endpoint, bodyObj, clientType = "WEB") {
  const clients = {
    WEB: {
      clientName: "WEB",
      clientVersion: "2.20250115.01.00",
      hl: "en",
      gl: "IN",
      hdrName: "1"
    },
    MWEB: {
      clientName: "MWEB",
      clientVersion: "2.20250115.01.00",
      hl: "en",
      gl: "IN",
      hdrName: "2"
    },
    ANDROID: {
      clientName: "ANDROID",
      clientVersion: "19.44.38",
      androidSdkVersion: 34,
      hl: "en",
      gl: "IN",
      hdrName: "3"
    }
  };
  const c = clients[clientType] || clients.WEB;
  const payload = {
    context: {
      client: {
        clientName: c.clientName,
        clientVersion: c.clientVersion,
        hl: c.hl,
        gl: c.gl,
        ...(c.androidSdkVersion ? { androidSdkVersion: c.androidSdkVersion } : {})
      }
    },
    ...bodyObj
  };
  const reqUa = clientType === "ANDROID"
    ? "com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip"
    : BROWSER_UA;
  const res = await fetchWithTimeout(`https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": reqUa,
      "Origin": "https://www.youtube.com",
      "Referer": "https://www.youtube.com/",
      "X-YouTube-Client-Name": c.hdrName,
      "X-YouTube-Client-Version": c.clientVersion,
      "Cookie": YT_COOKIE
    },
    body: JSON.stringify(payload)
  }, 4000);
  if (!res.ok) throw new Error(`InnerTube ${clientType} HTTP ${res.status}`);
  return res.json();
}

async function searchViaInnerTube(query, type, liveOnly, token) {
  const body = token
    ? { continuation: token }
    : {
        query,
        params: type === "playlist" ? "EgIQAw==" : (liveOnly ? "EgJAAQ==" : "EgIQAQ==")
      };
  let lastErr = null;
  for (const client of ["WEB", "MWEB"]) {
    try {
      const data = await innerTubePost("search", body, client);
      const parsed = collectSearchResults(data, type);
      if (parsed.items.length) return parsed;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("InnerTube search empty");
}

async function playlistViaInnerTube(playlistId, token) {
  const body = token
    ? { continuation: token }
    : { browseId: playlistId.startsWith("VL") ? playlistId : ("VL" + playlistId) };
  const tasks = ["WEB", "MWEB", "ANDROID"].map(async (client) => {
    const data = await innerTubePost("browse", body, client);
    const parsed = collectPlaylistData(data, playlistId);
    if (!parsed.videos.length) throw new Error(`InnerTube ${client} playlist empty`);
    return parsed;
  });
  return await Promise.any(tasks);
}

/* ================= LAYER 3: PUBLIC INVIDIOUS + PIPED FALLBACK ================= */
async function searchViaPublicApis(query, type) {
  // 3A: Invidious
  for (const base of INVIDIOUS_INSTANCES) {
    try {
      const u = `${base}/api/v1/search?q=${encodeURIComponent(query)}&type=${type === "playlist" ? "playlist" : "video"}&region=IN`;
      const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 2800);
      if (!res.ok) continue;
      const arr = await res.json();
      if (!Array.isArray(arr) || !arr.length) continue;
      if (type === "playlist") {
        const items = arr.filter((x) => x && x.playlistId).map((x) => ({
          id: x.playlistId,
          title: x.title || "Study Playlist",
          channel: x.author || "Educator",
          channelId: x.authorId || "",
          itemCount: Number(x.videoCount) || 0,
          thumbnail: x.playlistThumbnail || (x.videos && x.videos[0] && `https://i.ytimg.com/vi/${x.videos[0].videoId}/hqdefault.jpg`) || ""
        }));
        if (items.length) return { items, nextPageToken: "", source: "invidious" };
      } else {
        const items = arr.filter((x) => x && x.videoId).map((x) => ({
          id: x.videoId,
          title: x.title || "Untitled Lesson",
          channel: x.author || "Educator",
          channelId: x.authorId || "",
          categoryId: "27",
          categoryName: "Education",
          durationSec: Number(x.lengthSeconds) || 0,
          durationLabel: x.liveNow ? "LIVE" : formatDurationSec(x.lengthSeconds),
          viewsCount: Number(x.viewCount) || 0,
          viewsLabel: formatViewsCount(x.viewCount),
          publishedAt: "",
          uploadAgo: x.publishedText || "",
          liveBroadcastContent: x.liveNow ? "live" : "none",
          thumbnail: `https://i.ytimg.com/vi/${x.videoId}/hqdefault.jpg`,
          description: "",
          chapters: [],
          resources: []
        }));
        if (items.length) return { items, nextPageToken: "", source: "invidious" };
      }
    } catch (_) {}
  }

  // 3B: Piped
  for (const base of PIPED_INSTANCES) {
    try {
      const filter = type === "playlist" ? "playlists" : "videos";
      const u = `${base}/search?q=${encodeURIComponent(query)}&filter=${filter}`;
      const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 2800);
      if (!res.ok) continue;
      const data = await res.json();
      const arr = Array.isArray(data && data.items) ? data.items : [];
      if (!arr.length) continue;
      if (type === "playlist") {
        const items = arr.map((x) => {
          const m = String(x.url || "").match(/list=([^&]+)/);
          const id = m ? m[1] : "";
          return id ? {
            id,
            title: x.name || "Study Playlist",
            channel: x.uploaderName || "Educator",
            channelId: "",
            itemCount: Number(x.videos) || 0,
            thumbnail: x.thumbnail || ""
          } : null;
        }).filter(Boolean);
        if (items.length) return { items, nextPageToken: "", source: "piped" };
      } else {
        const items = arr.map((x) => {
          const m = String(x.url || "").match(/v=([^&]+)/);
          const id = m ? m[1] : "";
          return id ? {
            id,
            title: x.title || "Untitled Lesson",
            channel: x.uploaderName || "Educator",
            channelId: "",
            categoryId: "27",
            categoryName: "Education",
            durationSec: Math.max(0, Number(x.duration) || 0),
            durationLabel: x.duration < 0 ? "LIVE" : formatDurationSec(x.duration),
            viewsCount: Number(x.views) || 0,
            viewsLabel: formatViewsCount(x.views),
            publishedAt: "",
            uploadAgo: x.uploadedDate || "",
            liveBroadcastContent: x.duration < 0 ? "live" : "none",
            thumbnail: x.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
            description: "",
            chapters: [],
            resources: []
          } : null;
        }).filter(Boolean);
        if (items.length) return { items, nextPageToken: "", source: "piped" };
      }
    } catch (_) {}
  }

  throw new Error("All 3 search layers exhausted");
}

async function playlistViaPublicApis(playlistId) {
  const invTasks = INVIDIOUS_INSTANCES.map(async (base) => {
    const u = `${base}/api/v1/playlists/${encodeURIComponent(playlistId)}`;
    const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 4500);
    if (!res.ok) throw new Error("Inv HTTP " + res.status);
    const d = await res.json();
    const arr = Array.isArray(d && d.videos) ? d.videos : [];
    if (!arr.length) throw new Error("Inv empty");
    const videos = arr.filter((v) => v && v.videoId).map((v) => ({
      id: v.videoId,
      title: v.title || "Untitled Lesson",
      channel: v.author || d.author || "Educator",
      channelId: v.authorId || "",
      categoryId: "27",
      categoryName: "Education",
      durationSec: Number(v.lengthSeconds) || 0,
      durationLabel: formatDurationSec(v.lengthSeconds),
      viewsCount: 0,
      viewsLabel: "",
      publishedAt: "",
      uploadAgo: "",
      liveBroadcastContent: "none",
      thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      description: "",
      chapters: [],
      resources: [],
      isUnavailable: false
    }));
    if (!videos.length) throw new Error("Inv 0 videos");
    return {
      meta: {
        id: playlistId,
        title: d.title || "Study Playlist",
        channel: d.author || "Educator",
        channelId: d.authorId || "",
        thumbnail: d.playlistThumbnail || (videos[0] && videos[0].thumbnail) || "",
        itemCount: Number(d.videoCount) || videos.length
      },
      videos,
      nextPageToken: "",
      source: "invidious"
    };
  });

  const pipedTasks = PIPED_INSTANCES.map(async (base) => {
    const u = `${base}/playlists/${encodeURIComponent(playlistId)}`;
    const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 4500);
    if (!res.ok) throw new Error("Piped HTTP " + res.status);
    const d = await res.json();
    const arr = Array.isArray(d && d.relatedStreams) ? d.relatedStreams : [];
    if (!arr.length) throw new Error("Piped empty");
    const videos = arr.map((v) => {
      const m = String(v && v.url || "").match(/[?&]v=([A-Za-z0-9_-]{11})/);
      const vid = m ? m[1] : "";
      if (!vid) return null;
      return {
        id: vid,
        title: v.title || "Untitled Lesson",
        channel: v.uploaderName || d.uploader || "Educator",
        channelId: String(v.uploaderUrl || "").replace(/^\/channel\//, ""),
        categoryId: "27",
        categoryName: "Education",
        durationSec: Number(v.duration) || 0,
        durationLabel: formatDurationSec(v.duration),
        viewsCount: 0,
        viewsLabel: "",
        publishedAt: "",
        uploadAgo: "",
        liveBroadcastContent: "none",
        thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        description: "",
        chapters: [],
        resources: [],
        isUnavailable: false
      };
    }).filter(Boolean);
    if (!videos.length) throw new Error("Piped 0 videos");
    return {
      meta: {
        id: playlistId,
        title: d.name || "Study Playlist",
        channel: d.uploader || "Educator",
        channelId: String(d.uploaderUrl || "").replace(/^\/channel\//, ""),
        thumbnail: d.thumbnailUrl || (videos[0] && videos[0].thumbnail) || "",
        itemCount: Number(d.videos) || videos.length
      },
      videos,
      nextPageToken: "",
      source: "piped"
    };
  });

  return await Promise.any([...invTasks, ...pipedTasks]);
}


/* ================= 0-QUOTA CHANNEL ENGINE (L1 HTML + L2 INNERTUBE + L3 PUBLIC) ================= */
function collectChannelData(root, channelId, tab) {
  const videos = [];
  const playlists = [];
  const seenV = new Set();
  const seenP = new Set();
  let nextPageToken = "";
  const cid = String(channelId || "");
  const meta = {
    id: cid,
    title: "Study Channel",
    handle: "",
    description: "",
    publishedAt: "",
    country: "",
    avatar: "",
    banner: "",
    subscribers: "",
    videoCount: "",
    viewCount: "",
    uploadsPlaylistId: cid.startsWith("UC") ? ("UU" + cid.slice(2)) : "",
    topicCategories: []
  };

  try {
    const cm = root.metadata && root.metadata.channelMetadataRenderer;
    if (cm) {
      if (cm.title) meta.title = cm.title;
      if (cm.description) meta.description = cm.description;
      if (cm.externalId && !meta.id) {
        meta.id = cm.externalId;
        if (meta.id.startsWith("UC")) meta.uploadsPlaylistId = "UU" + meta.id.slice(2);
      }
      if (cm.avatar && cm.avatar.thumbnails && cm.avatar.thumbnails.length) {
        meta.avatar = cm.avatar.thumbnails[cm.avatar.thumbnails.length - 1].url || "";
      }
      if (cm.vanityChannelUrl) {
        const hm = String(cm.vanityChannelUrl).match(/(@[^/?#]+)/);
        if (hm) meta.handle = hm[1];
      }
    }
    const hdr = root.header && (root.header.c4TabbedHeaderRenderer || root.header.pageHeaderRenderer);
    if (hdr) {
      if (hdr.title && meta.title === "Study Channel") meta.title = getText(hdr.title) || meta.title;
      if (hdr.pageTitle && meta.title === "Study Channel") meta.title = getText(hdr.pageTitle) || meta.title;
      if (hdr.subscriberCountText) meta.subscribers = getText(hdr.subscriberCountText) || meta.subscribers;
      if (hdr.videosCountText) meta.videoCount = getText(hdr.videosCountText) || meta.videoCount;
      if (hdr.avatar && !meta.avatar) meta.avatar = pickThumb(hdr.avatar, "");
      if (hdr.banner) meta.banner = pickThumb(hdr.banner, "");
      // pageHeaderViewModel (new 2025/2026 YouTube channel header)
      const phvm = hdr.content && hdr.content.pageHeaderViewModel;
      if (phvm) {
        if (phvm.title && phvm.title.dynamicTextViewModel && phvm.title.dynamicTextViewModel.text) {
          meta.title = getText(phvm.title.dynamicTextViewModel.text) || meta.title;
        }
        try {
          const bSources = phvm.banner && phvm.banner.imageBannerViewModel && phvm.banner.imageBannerViewModel.image && phvm.banner.imageBannerViewModel.image.sources;
          if (Array.isArray(bSources) && bSources.length) meta.banner = bSources[bSources.length - 1].url || meta.banner;
        } catch (_) {}
        try {
          const aSources = phvm.image && phvm.image.decoratedAvatarViewModel && phvm.image.decoratedAvatarViewModel.avatar && phvm.image.decoratedAvatarViewModel.avatar.avatarViewModel && phvm.image.decoratedAvatarViewModel.avatar.avatarViewModel.image && phvm.image.decoratedAvatarViewModel.avatar.avatarViewModel.image.sources;
          if (Array.isArray(aSources) && aSources.length) meta.avatar = aSources[aSources.length - 1].url || meta.avatar;
        } catch (_) {}
        try {
          const rows = phvm.metadata && phvm.metadata.contentMetadataViewModel && phvm.metadata.contentMetadataViewModel.metadataRows;
          if (Array.isArray(rows)) {
            for (const row of rows) {
              for (const part of (row.metadataParts || [])) {
                const t = getText(part && part.text);
                if (!t) continue;
                if (t.startsWith("@") && !meta.handle) meta.handle = t;
                else if (/subscriber/i.test(t) && !meta.subscribers) meta.subscribers = t;
                else if (/video/i.test(t) && !meta.videoCount) meta.videoCount = t;
              }
            }
          }
        } catch (_) {}
      }
    }
  } catch (_) {}

  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const el of node) walk(el);
      return;
    }
    if (node.videoRenderer || node.gridVideoRenderer || node.compactVideoRenderer || node.videoWithContextRenderer) {
      const vr = node.videoRenderer || node.gridVideoRenderer || node.compactVideoRenderer || node.videoWithContextRenderer;
      const v = normalizeVideoRenderer(vr);
      if (v && v.id && !seenV.has(v.id)) {
        seenV.add(v.id);
        if (!v.channel || v.channel === "Educator") v.channel = meta.title;
        if (!v.channelId) v.channelId = meta.id;
        videos.push(v);
      }
      return;
    }
    if (node.playlistRenderer || node.gridPlaylistRenderer) {
      const pr = node.playlistRenderer || node.gridPlaylistRenderer;
      const p = normalizePlaylistRenderer(pr);
      if (p && p.id && !seenP.has(p.id)) {
        seenP.add(p.id);
        if (!p.channel || p.channel === "Educator") p.channel = meta.title;
        if (!p.channelId) p.channelId = meta.id;
        playlists.push(p);
      }
      return;
    }
    if (node.lockupViewModel) {
      const lv = node.lockupViewModel;
      if (lv.contentType === "LOCKUP_CONTENT_TYPE_PLAYLIST") {
        const p = normalizeLockupPlaylist(lv);
        if (p && p.id && !seenP.has(p.id)) {
          seenP.add(p.id);
          if (!p.channel || p.channel === "Educator") p.channel = meta.title;
          if (!p.channelId) p.channelId = meta.id;
          playlists.push(p);
        }
        return;
      } else if (lv.contentId && /^[A-Za-z0-9_-]{11}$/.test(String(lv.contentId))) {
        const vid = String(lv.contentId);
        if (!seenV.has(vid)) {
          seenV.add(vid);
          const lm = lv.metadata && lv.metadata.lockupMetadataViewModel;
          const title = (lm && getText(lm.title)) || "Study Lesson";
          videos.push({
            id: vid,
            title,
            channel: meta.title,
            channelId: meta.id,
            categoryId: "27",
            categoryName: "Education",
            durationSec: 0,
            durationLabel: "Lesson",
            viewsCount: 0,
            viewsLabel: "",
            publishedAt: "",
            uploadAgo: "",
            liveBroadcastContent: "none",
            thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
            description: "",
            chapters: [],
            resources: []
          });
        }
        return;
      }
    }
    if (node.continuationItemRenderer) {
      try {
        const tok = node.continuationItemRenderer.continuationEndpoint.continuationCommand.token;
        if (tok && !nextPageToken) nextPageToken = String(tok);
      } catch (_) {}
      return;
    }
    for (const k of Object.keys(node)) {
      if (k === "trackingParams" || k === "clickTrackingParams" || k === "loggingDirectives") continue;
      walk(node[k]);
    }
  }

  walk(root);
  return { meta, videos, playlists, nextPageToken };
}

async function resolveChannelIdByName(name) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(name)}&sp=EgIQAg%3D%3D`;
  const res = await fetchWithTimeout(url, {
    headers: { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9", "Cookie": YT_COOKIE }
  }, 5000);
  if (!res.ok) throw new Error("Channel resolve HTTP " + res.status);
  const html = await res.text();
  const data = extractYtInitialData(html);
  if (!data) throw new Error("Channel resolve ytInitialData missing");
  let foundId = "";
  function findCh(node) {
    if (foundId || !node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const x of node) findCh(x); return; }
    if (node.channelRenderer && node.channelRenderer.channelId) {
      foundId = String(node.channelRenderer.channelId);
      return;
    }
    for (const k of Object.keys(node)) findCh(node[k]);
  }
  findCh(data);
  if (!foundId) throw new Error("Channel not found by name");
  return foundId;
}

async function channelViaHtml(channelId, tab, query) {
  const slug = tab === "playlists" ? "playlists" : (tab === "about" ? "about" : (tab === "search" ? ("search?query=" + encodeURIComponent(query || "")) : "videos"));
  const url = `https://www.youtube.com/channel/${encodeURIComponent(channelId)}/${slug}`;
  const res = await fetchWithTimeout(url, {
    headers: { "User-Agent": BROWSER_UA, "Accept-Language": "en-US,en;q=0.9", "Cookie": YT_COOKIE }
  }, 5500);
  if (!res.ok) throw new Error("Channel HTML HTTP " + res.status);
  const html = await res.text();
  const data = extractYtInitialData(html);
  if (!data) throw new Error("Channel ytInitialData not found");
  return collectChannelData(data, channelId, tab);
}

async function channelViaInnerTube(channelId, tab, token) {
  const tabParams = tab === "playlists" ? "EglwbGF5bGlzdHPyBgQKAkIA" : (tab === "about" ? "EgVhYm91dPIGBAoCEgA%3D" : "EgZ2aWRlb3PyBgQKAjoA");
  const body = token ? { continuation: token } : { browseId: channelId, params: decodeURIComponent(tabParams) };
  const tasks = ["WEB", "MWEB"].map(async (client) => {
    const data = await innerTubePost("browse", body, client);
    return collectChannelData(data, channelId, tab);
  });
  return await Promise.any(tasks);
}

function formatViewsCompact(n) {
  const v = Number(n) || 0;
  if (!v) return "";
  if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(v);
}

async function channelViaPublicApis(channelId, tab) {
  const invTasks = INVIDIOUS_INSTANCES.map(async (base) => {
    const u = tab === "playlists"
      ? `${base}/api/v1/channels/${encodeURIComponent(channelId)}/playlists`
      : `${base}/api/v1/channels/${encodeURIComponent(channelId)}`;
    const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 4500);
    if (!res.ok) throw new Error("Inv CH HTTP " + res.status);
    const d = await res.json();
    const meta = {
      id: channelId,
      title: d.author || "Study Channel",
      handle: "",
      description: d.description || "",
      publishedAt: "",
      country: "",
      avatar: (Array.isArray(d.authorThumbnails) && d.authorThumbnails.length) ? d.authorThumbnails[d.authorThumbnails.length - 1].url : "",
      banner: (Array.isArray(d.authorBanners) && d.authorBanners.length) ? d.authorBanners[d.authorBanners.length - 1].url : "",
      subscribers: d.subCount ? (d.subCount + " subscribers") : "",
      videoCount: "",
      viewCount: "",
      uploadsPlaylistId: channelId.startsWith("UC") ? ("UU" + channelId.slice(2)) : "",
      topicCategories: []
    };
    const videos = Array.isArray(d.latestVideos) ? d.latestVideos.filter((v) => v && v.videoId).map((v) => ({
      id: v.videoId,
      title: v.title || "Study Lesson",
      channel: v.author || meta.title,
      channelId,
      categoryId: "27",
      categoryName: "Education",
      durationSec: Number(v.lengthSeconds) || 0,
      durationLabel: formatDurationSec(v.lengthSeconds),
      viewsCount: Number(v.viewCount) || 0,
      viewsLabel: formatViewsCompact(v.viewCount),
      publishedAt: "",
      uploadAgo: v.publishedText || "",
      liveBroadcastContent: "none",
      thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
      description: "",
      chapters: [],
      resources: []
    })) : [];
    const playlists = Array.isArray(d.playlists) ? d.playlists.filter((p) => p && p.playlistId).map((p) => ({
      id: p.playlistId,
      title: p.title || "Study Playlist",
      channel: p.author || meta.title,
      channelId,
      itemCount: Number(p.videoCount) || 0,
      thumbnail: p.playlistThumbnail || ""
    })) : [];
    return { meta, videos, playlists, nextPageToken: "", source: "invidious" };
  });
  return await Promise.any(invTasks);
}

/* ================= MAIN CLOUDFLARE WORKER ENTRYPOINT ================= */
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    // 1. Health / Ping endpoint
    if (path === "/api/yt/ping" || path === "" || path === "/") {
      return jsonResp({
        ok: true,
        status: "connected",
        engine: "ThinkStudy 3-Layer 403-Proof Worker",
        ts: Date.now()
      });
    }

    // Check Cloudflare Edge Cache (10-min cache = ~15ms responses)
    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: "GET" });
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    try {
      // 2. Search endpoint (/api/yt/search?type=video|playlist&q=...&live=0|1&token=...)
      if (path === "/api/yt/search") {
        const type = url.searchParams.get("type") === "playlist" ? "playlist" : "video";
        const q = (url.searchParams.get("q") || "").trim();
        const liveOnly = url.searchParams.get("live") === "1";
        const token = (url.searchParams.get("token") || "").trim();

        if (!q && !token) {
          return jsonResp({ ok: false, error: "Missing q or token" }, 400);
        }

        let result = null;
        let source = "";
        const errors = [];

        if (token) {
          try {
            result = await searchViaInnerTube(q, type, liveOnly, token);
            source = "innertube";
          } catch (e) {
            errors.push("L2:" + e.message);
          }
        } else {
          // Layer 1: Direct YouTube HTML ytInitialData (403-proof)
          try {
            result = await searchViaHtml(q, type, liveOnly);
            source = "html";
          } catch (e1) {
            errors.push("L1:" + e1.message);
            // Layer 2: Updated Multi-Client InnerTube
            try {
              result = await searchViaInnerTube(q, type, liveOnly, "");
              source = "innertube";
            } catch (e2) {
              errors.push("L2:" + e2.message);
              // Layer 3: Public Invidious + Piped APIs
              try {
                const pub = await searchViaPublicApis(q, type);
                result = { items: pub.items, nextPageToken: pub.nextPageToken };
                source = pub.source;
              } catch (e3) {
                errors.push("L3:" + e3.message);
              }
            }
          }
        }

        if (!result || !result.items || !result.items.length) {
          return jsonResp({ ok: false, error: errors.join(" | ") || "No results" }, 502);
        }

        const resp = jsonResp({
          ok: true,
          source,
          items: result.items,
          nextPageToken: result.nextPageToken || ""
        }, 200, 600);
        ctx.waitUntil(cache.put(cacheKey, resp.clone()));
        return resp;
      }

      // 3. Playlist endpoint (/api/yt/playlist?id=...&token=...)
      if (path === "/api/yt/playlist") {
        const id = (url.searchParams.get("id") || "").trim();
        const token = (url.searchParams.get("token") || "").trim();

        if (!id && !token) {
          return jsonResp({ ok: false, error: "Missing playlist id or token" }, 400);
        }

        let result = null;
        let source = "";
        const errors = [];

        const fmtErr = (e) => {
          if (e && Array.isArray(e.errors) && e.errors.length) {
            return e.errors.map((x) => (x && x.message) || String(x)).filter(Boolean).slice(0, 2).join(", ");
          }
          return (e && e.message) ? String(e.message) : String(e || "Failed");
        };
        if (token) {
          try {
            result = await playlistViaInnerTube(id, token);
            source = "innertube";
          } catch (e) {
            errors.push("L2:" + fmtErr(e));
          }
        } else {
          // Layer 1: Direct YouTube HTML ytInitialData (Desktop + Mobile parallel race)
          try {
            result = await playlistViaHtml(id);
            source = "html";
          } catch (e1) {
            errors.push("L1:" + fmtErr(e1));
            // Layer 2: Multi-Client InnerTube (WEB + MWEB parallel race)
            try {
              result = await playlistViaInnerTube(id, "");
              source = "innertube";
            } catch (e2) {
              errors.push("L2:" + fmtErr(e2));
              // Layer 3: Public Invidious + Piped 7-mirror parallel race
              try {
                const pub = await playlistViaPublicApis(id);
                result = pub;
                source = pub.source;
              } catch (e3) {
                errors.push("L3:" + fmtErr(e3));
              }
            }
          }
        }

        if (!result || !result.videos || !result.videos.length) {
          return jsonResp({ ok: false, error: errors.join(" | ") || "Playlist unavailable" }, 502);
        }

        const resp = jsonResp({
          ok: true,
          source,
          meta: result.meta || { id },
          videos: result.videos,
          nextPageToken: result.nextPageToken || ""
        }, 200, 600);
        ctx.waitUntil(cache.put(cacheKey, resp.clone()));
        return resp;
      }

      // 4. Channel endpoint (/api/yt/channel?id=UC...&tab=videos|playlists|about|search&q=...&token=... OR ?name=...)
      if (path === "/api/yt/channel") {
        let id = (url.searchParams.get("id") || "").trim();
        const name = (url.searchParams.get("name") || "").trim();
        const tab = (url.searchParams.get("tab") || "videos").trim().toLowerCase();
        const q = (url.searchParams.get("q") || "").trim();
        const token = (url.searchParams.get("token") || "").trim();

        const fmtErr = (e) => {
          if (e && Array.isArray(e.errors) && e.errors.length) {
            return e.errors.map((x) => (x && x.message) || String(x)).filter(Boolean).slice(0, 2).join(", ");
          }
          return (e && e.message) ? String(e.message) : String(e || "Failed");
        };

        if (!id && name) {
          try {
            id = await resolveChannelIdByName(name);
          } catch (eName) {
            return jsonResp({ ok: false, error: "Channel name lookup failed: " + fmtErr(eName) }, 502);
          }
        }
        if (!id && !token) {
          return jsonResp({ ok: false, error: "Missing channel id or name" }, 400);
        }

        let result = null;
        let source = "";
        const errors = [];

        if (token) {
          try {
            result = await channelViaInnerTube(id, tab, token);
            source = "innertube";
          } catch (e) {
            errors.push("L2:" + fmtErr(e));
          }
        } else {
          try {
            result = await channelViaHtml(id, tab, q);
            source = "html";
          } catch (e1) {
            errors.push("L1:" + fmtErr(e1));
            try {
              result = await channelViaInnerTube(id, tab, "");
              source = "innertube";
            } catch (e2) {
              errors.push("L2:" + fmtErr(e2));
              try {
                const pub = await channelViaPublicApis(id, tab);
                result = pub;
                source = pub.source || "invidious";
              } catch (e3) {
                errors.push("L3:" + fmtErr(e3));
              }
            }
          }
        }

        if (!result || !result.meta) {
          return jsonResp({ ok: false, error: errors.join(" | ") || "Channel unavailable" }, 502);
        }

        const resp = jsonResp({
          ok: true,
          source,
          channelId: result.meta.id || id,
          meta: result.meta,
          videos: result.videos || [],
          playlists: result.playlists || [],
          nextPageToken: result.nextPageToken || ""
        }, 200, 600);
        ctx.waitUntil(cache.put(cacheKey, resp.clone()));
        return resp;
      }

      return jsonResp({ ok: false, error: "Not found. Use /api/yt/ping, /api/yt/search, /api/yt/playlist, or /api/yt/channel" }, 404);
    } catch (fatal) {
      return jsonResp({ ok: false, error: String((fatal && fatal.message) || "Worker error") }, 500);
    }
  }
};