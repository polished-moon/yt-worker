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
  "Access-Control-Allow-Methods": "GET, POST, HEAD, OPTIONS",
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
      // Newer 2025/2026 pageHeaderViewModel support (mobile & desktop playlists)
      const phvm = hdr.content && hdr.content.pageHeaderViewModel;
      if (phvm) {
        const phTitle = phvm.title && phvm.title.dynamicTextViewModel && phvm.title.dynamicTextViewModel.text && phvm.title.dynamicTextViewModel.text.content;
        if (phTitle && meta.title === "Study Playlist") meta.title = String(phTitle).trim();
        const rows = phvm.metadata && phvm.metadata.contentMetadataViewModel && phvm.metadata.contentMetadataViewModel.metadataRows;
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const parts = Array.isArray(row && row.metadataParts) ? row.metadataParts : [];
            for (const part of parts) {
              const txt = String((part && part.text && part.text.content) || getText(part && part.text) || "").trim();
              if (!txt) continue;
              const vm = txt.replace(/,/g, "").match(/^(\d+)\s+videos?$/i);
              if (vm && !meta.itemCount) {
                meta.itemCount = parseInt(vm[1], 10) || 0;
              } else if (meta.channel === "Educator" && !/^by\s+/i.test(txt) && !/\b(videos?|views?|updated|playlist|public|unlisted)\b/i.test(txt) && txt.length >= 2 && txt.length <= 80) {
                meta.channel = txt.replace(/^by\s+/i, "").trim();
              } else if (meta.channel === "Educator" && /^by\s+/i.test(txt)) {
                meta.channel = txt.replace(/^by\s+/i, "").trim();
              }
            }
          }
        }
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
        const ep = node.continuationItemRenderer.continuationEndpoint || {};
        let tok = ep.continuationCommand && ep.continuationCommand.token;
        if (!tok && ep.commandExecutorCommand && Array.isArray(ep.commandExecutorCommand.commands)) {
          for (const cmd of ep.commandExecutorCommand.commands) {
            if (cmd && cmd.continuationCommand && cmd.continuationCommand.token) {
              tok = cmd.continuationCommand.token;
              break;
            }
          }
        }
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
  const firstPlayable = videos.find((v) => !v.isUnavailable);
  if (firstPlayable) {
    if (!meta.thumbnail && firstPlayable.thumbnail) meta.thumbnail = firstPlayable.thumbnail;
    if (meta.channel === "Educator" && firstPlayable.channel && firstPlayable.channel !== "Educator") {
      meta.channel = firstPlayable.channel;
    }
    if (!meta.channelId && firstPlayable.channelId) meta.channelId = firstPlayable.channelId;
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
    `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en&gl=IN`,
    `https://m.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en&gl=IN`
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
  const settled = await Promise.allSettled(tasks);
  const okList = settled.filter((s) => s.status === "fulfilled" && s.value && s.value.videos.length).map((s) => s.value);
  if (!okList.length) {
    const errs = settled.filter((s) => s.status === "rejected").map((s) => (s.reason && s.reason.message) || String(s.reason));
    throw new Error(errs.join(", ") || "Playlist HTML failed");
  }
  // Pick the response with the MOST videos (Desktop returns up to 100/page vs Mobile 20/page)
  okList.sort((a, b) => b.videos.length - a.videos.length);
  const best = okList[0];
  if (okList.length > 1) {
    const other = okList[1];
    if (best.meta.channel === "Educator" && other.meta.channel && other.meta.channel !== "Educator") {
      best.meta.channel = other.meta.channel;
    }
    if (other.meta.itemCount > best.meta.itemCount) best.meta.itemCount = other.meta.itemCount;
  }
  return best;
}


// Layer 1B: 403-Proof Unlimited Playlist Pagination via YouTube Watch-Page HTML Sliding Window
// Fetching /watch?v=<lastVideoId>&list=<playlistId> embeds playlistPanelRenderer centered on <lastVideoId>,
// containing the next ~100 videos directly in pure HTML (bypasses InnerTube 403 & dead Invidious mirrors!)
function findPlaylistPanelNode(root) {
  if (!root || typeof root !== "object") return null;
  if (root.playlist && root.playlist.playlist) return root.playlist.playlist;
  if (root.playlistPanelRenderer) return root.playlistPanelRenderer;
  if (Array.isArray(root)) {
    for (const el of root) {
      const f = findPlaylistPanelNode(el);
      if (f) return f;
    }
    return null;
  }
  for (const k of Object.keys(root)) {
    if (k === "trackingParams" || k === "clickTrackingParams" || k === "secondaryResults") continue;
    const f = findPlaylistPanelNode(root[k]);
    if (f) return f;
  }
  return null;
}

async function playlistViaWatchWindow(playlistId, anchorVideoId) {
  if (!playlistId || !anchorVideoId || !/^[A-Za-z0-9_-]{11}$/.test(anchorVideoId)) {
    throw new Error("Missing anchor videoId for watch-window pagination");
  }
  const url = `https://www.youtube.com/watch?v=${encodeURIComponent(anchorVideoId)}&list=${encodeURIComponent(playlistId)}&hl=en&gl=IN`;
  const res = await fetchWithTimeout(url, {
    headers: {
      "User-Agent": BROWSER_UA,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Cookie": YT_COOKIE
    }
  }, 6500);
  if (!res.ok) throw new Error("WatchWindow HTML HTTP " + res.status);
  const htmlText = await res.text();
  const data = extractYtInitialData(htmlText);
  if (!data) throw new Error("WatchWindow ytInitialData missing");

  const panelNode = findPlaylistPanelNode(data);
  if (!panelNode) throw new Error("WatchWindow playlistPanelRenderer missing");

  const parsed = collectPlaylistData(panelNode, playlistId);
  const allVids = parsed.videos || [];
  if (!allVids.length) throw new Error("WatchWindow panel returned 0 videos");

  // Extract total videos count from panelNode if available
  const panelTotal = Number(panelNode.totalVideos || 0);
  if (panelTotal > 0) parsed.meta.itemCount = Math.max(parsed.meta.itemCount || 0, panelTotal);

  const anchorIdx = allVids.findIndex((v) => v && v.id === anchorVideoId);
  if (anchorIdx === -1) {
    // Anchor wasn't found in panel; return all videos so client deduplicates
    return {
      meta: parsed.meta,
      videos: allVids,
      nextPageToken: ""
    };
  }

  const afterVids = allVids.slice(anchorIdx + 1);
  if (!afterVids.length) {
    // Cleanly reached the very last video of the playlist!
    return {
      meta: parsed.meta,
      videos: [],
      nextPageToken: "",
      reachedEnd: true
    };
  }

  // Find last playable video ID in this new batch for the next sliding window page
  let nextAnchor = "";
  for (let i = afterVids.length - 1; i >= 0; i--) {
    if (afterVids[i] && !afterVids[i].isUnavailable && /^[A-Za-z0-9_-]{11}$/.test(afterVids[i].id || "")) {
      nextAnchor = afterVids[i].id;
      break;
    }
  }
  const hasMoreLikely = afterVids.length >= 25 || (panelTotal > 0 && panelNode.currentIndex !== undefined && (Number(panelNode.currentIndex) + afterVids.length + 1) < panelTotal);
  return {
    meta: parsed.meta,
    videos: afterVids,
    nextPageToken: (hasMoreLikely && nextAnchor) ? ("watchwin::" + nextAnchor) : ""
  };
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
  const settled = await Promise.allSettled(tasks);
  const okList = settled.filter((s) => s.status === "fulfilled" && s.value && s.value.videos.length).map((s) => s.value);
  if (!okList.length) {
    const errs = settled.filter((s) => s.status === "rejected").map((s) => (s.reason && s.reason.message) || String(s.reason));
    throw new Error(errs.join(", ") || "InnerTube playlist failed");
  }
  okList.sort((a, b) => b.videos.length - a.videos.length);
  return okList[0];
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

async function playlistViaPublicApis(playlistId, page = 1) {
  const pNum = Math.max(1, parseInt(page, 10) || 1);
  const invTasks = INVIDIOUS_INSTANCES.map(async (base) => {
    const u = `${base}/api/v1/playlists/${encodeURIComponent(playlistId)}?page=${pNum}`;
    const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 7500);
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
      nextPageToken: (videos.length >= 90 || (Number(d.videoCount) > pNum * 100)) ? ("invpage::" + (pNum + 1)) : "",
      source: "invidious"
    };
  });

  const pipedTasks = PIPED_INSTANCES.map(async (base) => {
    const u = `${base}/playlists/${encodeURIComponent(playlistId)}`;
    const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 7500);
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
      nextPageToken: d.nextpage ? ("piped::" + encodeURIComponent(base) + "::" + String(d.nextpage)) : "",
      source: "piped"
    };
  });

  return await Promise.any(pNum > 1 ? invTasks : [...invTasks, ...pipedTasks]);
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
    const res = await fetchWithTimeout(u, { headers: { "Accept": "application/json" } }, 7500);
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

// ============================================================
// 5. SINGLE VIDEO METADATA + RELATED VIDEOS (3-LAYER 0-QUOTA)
// ============================================================

function extractYtNamedJson(html, varName) {
  if (!html) return null;
  const markers = [
    `var ${varName} = `,
    `window["${varName}"] = `,
    `window['${varName}'] = `,
    `${varName} = `
  ];
  for (const marker of markers) {
    const idx = html.indexOf(marker);
    if (idx === -1) continue;
    let start = idx + marker.length;
    while (start < html.length && (html[start] === " " || html[start] === "\t" || html[start] === "\n")) start++;
    // Handle mobile single-quoted hex-escaped string ('\x7b\x22...')
    if (html[start] === "'" || html[start] === '"') {
      const q = html[start];
      let end = start + 1;
      let escaped = false;
      while (end < html.length) {
        const ch = html[end];
        if (escaped) { escaped = false; end++; continue; }
        if (ch === "\\") { escaped = true; end++; continue; }
        if (ch === q) break;
        end++;
      }
      if (end > start + 1) {
        try {
          const rawStr = html.slice(start + 1, end);
          const unescaped = rawStr.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
            .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
            .replace(/\\'/g, "'")
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, "\\");
          return JSON.parse(unescaped);
        } catch (_) {}
      }
      continue;
    }
    if (html[start] !== "{") continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < html.length; i++) {
      const c = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
      } else {
        if (c === '"') inStr = true;
        else if (c === "{") depth++;
        else if (c === "}") {
          depth--;
          if (depth === 0) {
            try { return JSON.parse(html.slice(start, i + 1)); } catch (_) { break; }
          }
        }
      }
    }
  }
  return null;
}

function collectVideoAndRelatedData(playerRoot, dataRoot, videoId, includeRelated = true) {
  const video = {
    id: videoId,
    title: "",
    channel: "",
    channelId: "",
    durationSec: 0,
    durationText: "",
    views: 0,
    viewsText: "",
    publishedText: "",
    description: "",
    thumb: pickThumb(null, videoId)
  };

  // 1) Extract primary metadata from ytInitialPlayerResponse (if available)
  const vd = playerRoot && playerRoot.videoDetails;
  if (vd && typeof vd === "object") {
    if (vd.title) video.title = String(vd.title);
    if (vd.author) video.channel = String(vd.author);
    if (vd.channelId) video.channelId = String(vd.channelId);
    if (vd.lengthSeconds) {
      video.durationSec = parseInt(vd.lengthSeconds, 10) || 0;
      if (video.durationSec > 0) video.durationText = formatDurationSec(video.durationSec);
    }
    if (vd.viewCount) {
      video.views = parseInt(vd.viewCount, 10) || 0;
      if (video.views > 0) video.viewsText = formatViewsCompact(video.views) + " views";
    }
    if (vd.shortDescription) video.description = String(vd.shortDescription).slice(0, 1200);
    if (vd.thumbnail) video.thumb = pickThumb(vd.thumbnail, videoId);
  }
  const mf = playerRoot && playerRoot.microformat && playerRoot.microformat.playerMicroformatRenderer;
  if (mf && typeof mf === "object") {
    if (!video.channelId && mf.externalChannelId) video.channelId = String(mf.externalChannelId);
    if (!video.channel && mf.ownerChannelName) video.channel = String(mf.ownerChannelName);
    if (!video.publishedText && (mf.publishDate || mf.uploadDate)) {
      video.publishedText = String(mf.publishDate || mf.uploadDate);
    }
  }

  // 2) Walk ytInitialData / InnerTube next response for owner, date, views & related videos
  const related = [];
  const seen = new Set([videoId]);

  function pushRelated(vid, title, channel, channelId, durSec, durLabel, viewsText, pubText, thumbObj) {
    if (!vid || typeof vid !== "string" || vid.length !== 11 || seen.has(vid)) return;
    if (!title) return;
    seen.add(vid);
    const sec = durSec > 0 ? durSec : parseDurationLabelToSec(durLabel || "");
    const vNum = parseViewsCount(viewsText || "");
    const thumbUrl = pickThumb(thumbObj, vid);
    const durLbl = durLabel || (sec > 0 ? formatDurationSec(sec) : "");
    const vLbl = viewsText || (vNum > 0 ? formatViewsCount(vNum) : "");
    const pubLbl = String(pubText || "").trim();
    related.push({
      id: vid,
      title: String(title).trim(),
      channel: String(channel || "Educator").trim(),
      channelId: String(channelId || "").trim(),
      categoryId: "27",
      categoryName: "Education",
      durationSec: sec,
      durationLabel: durLbl,
      durationText: durLbl,
      viewsCount: vNum,
      views: vNum,
      viewsLabel: vLbl,
      viewsText: vLbl,
      publishedAt: "",
      uploadAgo: pubLbl,
      publishedText: pubLbl,
      liveBroadcastContent: "none",
      thumbnail: thumbUrl,
      thumb: thumbUrl,
      description: "",
      chapters: [],
      resources: [],
      isLive: false
    });
  }

  function walkWatch(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walkWatch(item);
      return;
    }

    // Primary video info (title, views, date)
    if (node.videoPrimaryInfoRenderer) {
      const pri = node.videoPrimaryInfoRenderer;
      if (!video.title) video.title = getText(pri.title);
      if (!video.publishedText) video.publishedText = getText(pri.relativeDateText) || getText(pri.dateText);
      if (!video.viewsText) {
        const vt = getText(pri.viewCount && pri.viewCount.videoViewCountRenderer && pri.viewCount.videoViewCountRenderer.viewCount) || getText(pri.viewCount);
        if (vt) {
          video.viewsText = vt;
          if (!video.views) video.views = parseViewsCount(vt);
        }
      }
    }

    // Secondary video info (channel owner + channelId)
    if (node.videoSecondaryInfoRenderer) {
      const sec = node.videoSecondaryInfoRenderer;
      const own = sec.owner && sec.owner.videoOwnerRenderer;
      if (own) {
        if (!video.channel) video.channel = getText(own.title);
        const cid = own.navigationEndpoint && own.navigationEndpoint.browseEndpoint && own.navigationEndpoint.browseEndpoint.browseId;
        if (!video.channelId && cid && String(cid).startsWith("UC")) video.channelId = String(cid);
      }
      if (!video.description) {
        const d = getText(sec.attributedDescription) || getText(sec.description);
        if (d) video.description = d.slice(0, 1200);
      }
    }

    // Mobile slim video metadata
    if (node.slimVideoOwnerRenderer) {
      const own = node.slimVideoOwnerRenderer;
      if (!video.channel) video.channel = getText(own.title);
      const cid = own.navigationEndpoint && own.navigationEndpoint.browseEndpoint && own.navigationEndpoint.browseEndpoint.browseId;
      if (!video.channelId && cid && String(cid).startsWith("UC")) video.channelId = String(cid);
    }
    if (node.slimVideoInformationRenderer) {
      const info = node.slimVideoInformationRenderer;
      if (!video.title) video.title = getText(info.title);
    }

    // Related videos (only collect if requested)
    if (includeRelated && related.length < 30) {
      if (node.compactVideoRenderer) {
        const c = node.compactVideoRenderer;
        const ch = getText(c.longBylineText) || getText(c.shortBylineText);
        const cid =
          (c.longBylineText && c.longBylineText.runs && c.longBylineText.runs[0] && c.longBylineText.runs[0].navigationEndpoint && c.longBylineText.runs[0].navigationEndpoint.browseEndpoint && c.longBylineText.runs[0].navigationEndpoint.browseEndpoint.browseId) ||
          (c.shortBylineText && c.shortBylineText.runs && c.shortBylineText.runs[0] && c.shortBylineText.runs[0].navigationEndpoint && c.shortBylineText.runs[0].navigationEndpoint.browseEndpoint && c.shortBylineText.runs[0].navigationEndpoint.browseEndpoint.browseId) ||
          "";
        pushRelated(
          c.videoId,
          getText(c.title),
          ch,
          cid,
          0,
          getText(c.lengthText),
          getText(c.shortViewCountText) || getText(c.viewCountText),
          getText(c.publishedTimeText),
          c.thumbnail
        );
        return;
      }

      if (node.videoWithContextRenderer) {
        const vwc = node.videoWithContextRenderer;
        const ch = getText(vwc.shortBylineText) || getText(vwc.longBylineText);
        const cid =
          (vwc.shortBylineText && vwc.shortBylineText.runs && vwc.shortBylineText.runs[0] && vwc.shortBylineText.runs[0].navigationEndpoint && vwc.shortBylineText.runs[0].navigationEndpoint.browseEndpoint && vwc.shortBylineText.runs[0].navigationEndpoint.browseEndpoint.browseId) || "";
        pushRelated(
          vwc.videoId,
          getText(vwc.headline) || getText(vwc.title),
          ch,
          cid,
          0,
          getText(vwc.lengthText),
          getText(vwc.shortViewCountText),
          getText(vwc.publishedTimeText),
          vwc.thumbnail
        );
        return;
      }

      if (node.lockupViewModel) {
        const lv = node.lockupViewModel;
        const vid = lv.contentId || "";
        if (vid && vid.length === 11 && lv.contentType !== "LOCKUP_CONTENT_TYPE_PLAYLIST") {
          const meta = lv.metadata && lv.metadata.lockupMetadataViewModel;
          const title = (meta && meta.title && meta.title.content) || "";
          let ch = "";
          let viewsText = "";
          let pubText = "";
          const rows = meta && meta.metadata && meta.metadata.contentMetadataViewModel && meta.metadata.contentMetadataViewModel.metadataRows;
          if (Array.isArray(rows)) {
            if (rows[0] && Array.isArray(rows[0].metadataParts) && rows[0].metadataParts[0]) {
              ch = (rows[0].metadataParts[0].text && rows[0].metadataParts[0].text.content) || "";
            }
            if (rows[1] && Array.isArray(rows[1].metadataParts)) {
              const p0 = rows[1].metadataParts[0] && rows[1].metadataParts[0].text && rows[1].metadataParts[0].text.content;
              const p1 = rows[1].metadataParts[1] && rows[1].metadataParts[1].text && rows[1].metadataParts[1].text.content;
              if (p0) viewsText = p0;
              if (p1) pubText = p1;
            }
          }
          let durLabel = "";
          try {
            const ovs = lv.contentImage && lv.contentImage.thumbnailViewModel && lv.contentImage.thumbnailViewModel.overlays;
            if (Array.isArray(ovs)) {
              for (const ov of ovs) {
                const badges = ov.thumbnailOverlayBadgeViewModel && ov.thumbnailOverlayBadgeViewModel.thumbnailBadges;
                if (Array.isArray(badges)) {
                  for (const b of badges) {
                    const txt = b.thumbnailBadgeViewModel && b.thumbnailBadgeViewModel.text;
                    if (txt && /^\d+:\d+/.test(String(txt).trim())) durLabel = String(txt).trim();
                  }
                }
              }
            }
          } catch (_) {}
          pushRelated(vid, title, ch, "", 0, durLabel, viewsText, pubText, null);
          return;
        }
      }
    }

    for (const k of Object.keys(node)) {
      walkWatch(node[k]);
    }
  }

  if (dataRoot) walkWatch(dataRoot);

  return { video, related };
}

async function videoViaHtml(videoId, includeRelated = true) {
  const desktopUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en&gl=IN`;
  const mobileUrl = `https://m.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=en&gl=IN`;

  const tryOne = async (targetUrl, ua) => {
    const res = await fetchWithTimeout(targetUrl, {
      method: "GET",
      headers: {
        "User-Agent": ua,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-IN,en;q=0.9",
        "Cookie": YT_COOKIE
      }
    }, 5500);
    if (!res.ok) throw new Error("Video HTML HTTP " + res.status);
    const html = await res.text();
    const playerRoot = extractYtNamedJson(html, "ytInitialPlayerResponse");
    const dataRoot = extractYtInitialData(html) || extractYtNamedJson(html, "ytInitialData");
    if (!playerRoot && !dataRoot) throw new Error("Video HTML missing JSON data");
    const parsed = collectVideoAndRelatedData(playerRoot, dataRoot, videoId, includeRelated);
    if (!parsed.video.title && !parsed.video.channelId && !parsed.related.length) {
      throw new Error("Video HTML parsed empty");
    }
    return parsed;
  };

  const mobileUa = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
  return await Promise.any([
    tryOne(desktopUrl, BROWSER_UA),
    tryOne(mobileUrl, mobileUa)
  ]);
}

async function videoViaInnerTube(videoId, includeRelated = true) {
  const tryClient = async (clientType) => {
    const data = await innerTubePost("next", { videoId }, clientType);
    const parsed = collectVideoAndRelatedData(null, data, videoId, includeRelated);
    if (!parsed.video.title && !parsed.video.channelId && !parsed.related.length) {
      throw new Error(`InnerTube ${clientType} video empty`);
    }
    return parsed;
  };
  return await Promise.any([
    tryClient("WEB"),
    tryClient("MWEB"),
    tryClient("ANDROID")
  ]);
}

async function videoViaPublicApis(videoId, includeRelated = true) {
  const tasks = [];

  for (const base of INVIDIOUS_INSTANCES) {
    tasks.push((async () => {
      const apiUrl = `${base}/api/v1/videos/${encodeURIComponent(videoId)}`;
      const res = await fetchWithTimeout(apiUrl, { headers: { "Accept": "application/json", "User-Agent": BROWSER_UA } }, 4500);
      if (!res.ok) throw new Error("Invidious video HTTP " + res.status);
      const data = await res.json();
      if (!data || (!data.title && !data.authorId)) throw new Error("Invidious video empty");
      const durSec = Number(data.lengthSeconds) || 0;
      const views = Number(data.viewCount) || 0;
      const video = {
        id: videoId,
        title: String(data.title || ""),
        channel: String(data.author || ""),
        channelId: String(data.authorId || ""),
        durationSec: durSec,
        durationText: durSec > 0 ? formatDurationSec(durSec) : "",
        views,
        viewsText: views > 0 ? formatViewsCompact(views) + " views" : "",
        publishedText: String(data.publishedText || ""),
        description: String(data.description || "").slice(0, 1200),
        thumb: pickThumb(null, videoId)
      };
      const related = [];
      if (includeRelated && Array.isArray(data.recommendedVideos)) {
        for (const r of data.recommendedVideos) {
          if (!r || !r.videoId || r.videoId === videoId) continue;
          const rDur = Number(r.lengthSeconds) || 0;
          const rViews = Number(r.viewCount) || 0;
          const rThumb = pickThumb(null, r.videoId);
          const rDurLbl = rDur > 0 ? formatDurationSec(rDur) : "";
          const rVLbl = r.viewCountText || (rViews > 0 ? formatViewsCount(rViews) : "");
          related.push({
            id: r.videoId,
            title: String(r.title || "Untitled Lesson"),
            channel: String(r.author || "Educator"),
            channelId: String(r.authorId || ""),
            categoryId: "27",
            categoryName: "Education",
            durationSec: rDur,
            durationLabel: rDurLbl,
            durationText: rDurLbl,
            viewsCount: rViews,
            views: rViews,
            viewsLabel: rVLbl,
            viewsText: rVLbl,
            publishedAt: "",
            uploadAgo: "",
            publishedText: "",
            liveBroadcastContent: "none",
            thumbnail: rThumb,
            thumb: rThumb,
            description: "",
            chapters: [],
            resources: [],
            isLive: false
          });
          if (related.length >= 25) break;
        }
      }
      return { source: "invidious", video, related };
    })());
  }

  for (const base of PIPED_INSTANCES) {
    tasks.push((async () => {
      const apiUrl = `${base}/streams/${encodeURIComponent(videoId)}`;
      const res = await fetchWithTimeout(apiUrl, { headers: { "Accept": "application/json", "User-Agent": BROWSER_UA } }, 4500);
      if (!res.ok) throw new Error("Piped video HTTP " + res.status);
      const data = await res.json();
      if (!data || (!data.title && !data.uploaderUrl)) throw new Error("Piped video empty");
      const cidMatch = String(data.uploaderUrl || "").match(/UC[a-zA-Z0-9_-]{22}/);
      const durSec = Number(data.duration) || 0;
      const views = Number(data.views) || 0;
      const video = {
        id: videoId,
        title: String(data.title || ""),
        channel: String(data.uploader || ""),
        channelId: cidMatch ? cidMatch[0] : "",
        durationSec: durSec,
        durationText: durSec > 0 ? formatDurationSec(durSec) : "",
        views,
        viewsText: views > 0 ? formatViewsCompact(views) + " views" : "",
        publishedText: String(data.uploadDate || ""),
        description: String(data.description || "").slice(0, 1200),
        thumb: pickThumb(null, videoId)
      };
      const related = [];
      if (includeRelated && Array.isArray(data.relatedStreams)) {
        for (const r of data.relatedStreams) {
          if (!r || r.type !== "stream" || !r.url) continue;
          const m = String(r.url).match(/[?&]v=([a-zA-Z0-9_-]{11})/);
          const rid = m ? m[1] : "";
          if (!rid || rid === videoId) continue;
          const rDur = Number(r.duration) || 0;
          const rViews = Number(r.views) || 0;
          const rCidMatch = String(r.uploaderUrl || "").match(/UC[a-zA-Z0-9_-]{22}/);
          const rThumb = pickThumb(null, rid);
          const rDurLbl = rDur > 0 ? formatDurationSec(rDur) : "";
          const rVLbl = rViews > 0 ? formatViewsCount(rViews) : "";
          const rPub = String(r.uploadedDate || "");
          related.push({
            id: rid,
            title: String(r.title || "Untitled Lesson"),
            channel: String(r.uploaderName || "Educator"),
            channelId: rCidMatch ? rCidMatch[0] : "",
            categoryId: "27",
            categoryName: "Education",
            durationSec: rDur,
            durationLabel: rDurLbl,
            durationText: rDurLbl,
            viewsCount: rViews,
            views: rViews,
            viewsLabel: rVLbl,
            viewsText: rVLbl,
            publishedAt: "",
            uploadAgo: rPub,
            publishedText: rPub,
            liveBroadcastContent: "none",
            thumbnail: rThumb,
            thumb: rThumb,
            description: "",
            chapters: [],
            resources: [],
            isLive: false
          });
          if (related.length >= 25) break;
        }
      }
      return { source: "piped", video, related };
    })());
  }

  return await Promise.any(tasks);
}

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
          endpoints: ["/api/yt/ping", "/api/yt/search", "/api/yt/playlist", "/api/yt/channel", "/api/yt/video", "/api/ai/verify"],
        ts: Date.now()
      });
    }

    // Check Cloudflare Edge Cache (10-min cache = ~15ms responses; GET-only, never cache /api/ai/verify)
    const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
    const isCacheableGet = request.method === "GET" && path !== "/api/ai/verify";
    const cacheKey = isCacheableGet ? new Request(url.toString(), { method: "GET" }) : null;
    if (cache && cacheKey) {
      try {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      } catch (_) {}
    }
    const safeCachePut = (respObj) => {
      if (cache && cacheKey && respObj && ctx && typeof ctx.waitUntil === "function") {
        try { ctx.waitUntil(cache.put(cacheKey, respObj.clone()).catch(() => {})); } catch (_) {}
      }
    };
    const fmtWorkerErr = (e) => {
      if (e && Array.isArray(e.errors) && e.errors.length) {
        return e.errors.map((x) => (x && x.message) || String(x)).filter(Boolean).slice(0, 2).join(", ");
      }
      return (e && e.message) ? String(e.message) : String(e || "Failed");
    };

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
            errors.push("L2:" + fmtWorkerErr(e));
          }
        } else {
          // Layer 1: Direct YouTube HTML ytInitialData (403-proof)
          try {
            result = await searchViaHtml(q, type, liveOnly);
            source = "html";
          } catch (e1) {
            errors.push("L1:" + fmtWorkerErr(e1));
            // Layer 2: Updated Multi-Client InnerTube
            try {
              result = await searchViaInnerTube(q, type, liveOnly, "");
              source = "innertube";
            } catch (e2) {
              errors.push("L2:" + fmtWorkerErr(e2));
              // Layer 3: Public Invidious + Piped APIs
              try {
                const pub = await searchViaPublicApis(q, type);
                result = { items: pub.items, nextPageToken: pub.nextPageToken };
                source = pub.source;
              } catch (e3) {
                errors.push("L3:" + fmtWorkerErr(e3));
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
        safeCachePut(resp);
        return resp;
      }

      // 3. Playlist endpoint (/api/yt/playlist?id=...&token=...)
      if (path === "/api/yt/playlist") {
        const id = (url.searchParams.get("id") || url.searchParams.get("list") || "").trim();
        const token = (url.searchParams.get("token") || "").trim();
        const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
        const lastVid = (url.searchParams.get("lastVid") || "").trim();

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
        if (token || page > 1 || lastVid) {
          // Layer 1B FIRST: 403-Proof HTML Watch-Window Pagination (uses last playable video ID -> next ~100 videos from pure YouTube HTML!)
          const anchorVid = token.startsWith("watchwin::") ? token.slice(10) : lastVid;
          if (anchorVid && id && /^[A-Za-z0-9_-]{11}$/.test(anchorVid)) {
            try {
              const ww = await playlistViaWatchWindow(id, anchorVid);
              if (ww && (ww.reachedEnd || (Array.isArray(ww.videos) && ww.videos.length > 0))) {
                result = ww;
                source = "html-window";
              }
            } catch (eWw) {
              errors.push("L1B:" + fmtErr(eWw));
            }
          }

          if (result) {
            // Already succeeded via Layer 1B HTML Sliding Window!
          } else if (token.startsWith("invpage::") && id) {
            const invP = Math.max(2, parseInt(token.slice(9), 10) || page || 2);
            try {
              const pub = await playlistViaPublicApis(id, invP);
              result = pub;
              source = pub.source || "invidious";
            } catch (e) {
              errors.push("L3:" + fmtErr(e));
            }
          } else if (token.startsWith("piped::") && id) {
            try {
              const parts = token.split("::");
              const pipedBase = decodeURIComponent(parts[1] || "");
              if (!PIPED_INSTANCES.includes(pipedBase)) throw new Error("Untrusted Piped host");
              const np = parts.slice(2).join("::");
              const npUrl = `${pipedBase}/nextpage/playlists/${encodeURIComponent(id)}?nextpage=${encodeURIComponent(np)}`;
              const res = await fetchWithTimeout(npUrl, { headers: { "Accept": "application/json" } }, 5000);
              if (!res.ok) throw new Error("Piped nextpage HTTP " + res.status);
              const d = await res.json();
              const arr = Array.isArray(d && d.relatedStreams) ? d.relatedStreams : [];
              const videos = arr.map((v) => {
                const m = String(v && v.url || "").match(/[?&]v=([A-Za-z0-9_-]{11})/);
                const vid = m ? m[1] : "";
                if (!vid) return null;
                return {
                  id: vid,
                  title: v.title || "Untitled Lesson",
                  channel: v.uploaderName || "Educator",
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
              if (!videos.length) throw new Error("Piped nextpage empty");
              result = {
                meta: { id },
                videos,
                nextPageToken: d.nextpage ? ("piped::" + encodeURIComponent(pipedBase) + "::" + String(d.nextpage)) : ""
              };
              source = "piped";
            } catch (e) {
              errors.push("L3-Piped:" + fmtErr(e));
              try {
                const pubInv = await playlistViaPublicApis(id, Math.max(2, page));
                result = pubInv;
                source = pubInv.source || "invidious";
              } catch (eInv) {
                errors.push("L3-Inv:" + fmtErr(eInv));
              }
            }
          } else {
            if (token) {
              try {
                result = await playlistViaInnerTube(id, token);
                source = "innertube";
              } catch (e) {
                errors.push("L2:" + fmtErr(e));
              }
            }
            // 403-Proof Fallback for Page 2+ (101-200, 201-300, ... unlimited): if InnerTube fails/403s, fall back to Invidious ?page=N
            if ((!result || !result.videos || !result.videos.length) && id) {
              const fallbackPage = Math.max(2, page);
              try {
                const pub = await playlistViaPublicApis(id, fallbackPage);
                result = pub;
                source = pub.source || "invidious";
              } catch (e3) {
                errors.push("L3:" + fmtErr(e3));
              }
            }
          }
        } else {
          // Layer 1: Direct YouTube HTML ytInitialData (Desktop 100/page preferred over Mobile 20/page)
          try {
            result = await playlistViaHtml(id);
            source = "html";
            // Safety net: if L1 only got a 20-video mobile slice without nextPageToken, try L2 WEB for full 100/page
            if (result && result.videos && result.videos.length <= 25 && !result.nextPageToken) {
              try {
                const l2Better = await playlistViaInnerTube(id, "");
                if (l2Better && l2Better.videos && l2Better.videos.length > result.videos.length) {
                  result = l2Better;
                  source = "innertube";
                }
              } catch (_) {}
            }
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

        if (!result || (!result.reachedEnd && (!result.videos || !result.videos.length))) {
          return jsonResp({ ok: false, error: errors.join(" | ") || "Playlist unavailable" }, 502);
        }

        let outNextTok = result.nextPageToken || "";
        const totalExpected = Number((result.meta && result.meta.itemCount) || 0);
        if (!result.reachedEnd && !outNextTok && id && (result.videos.length >= 85 || (page === 1 && totalExpected > result.videos.length))) {
          let lastPlayable = "";
          for (let li = result.videos.length - 1; li >= 0; li--) {
            const rv = result.videos[li];
            if (rv && !rv.isUnavailable && /^[A-Za-z0-9_-]{11}$/.test(rv.id || "")) {
              lastPlayable = rv.id;
              break;
            }
          }
          outNextTok = lastPlayable ? ("watchwin::" + lastPlayable) : ("invpage::" + (page + 1));
        }
        const resp = jsonResp({
          ok: true,
          source,
          page,
          meta: result.meta || { id },
          videos: result.videos,
          nextPageToken: outNextTok
        }, 200, 600);
        safeCachePut(resp);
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
        safeCachePut(resp);
        return resp;
      }

      // 5. Video metadata & Related Videos endpoint (/api/yt/video?id=VIDEO_ID&related=1|0)
      if (path === "/api/yt/video") {
        const id = (url.searchParams.get("id") || "").trim();
        const includeRelated = (url.searchParams.get("related") || "1").trim() !== "0";
        if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
          return jsonResp({ ok: false, error: "Invalid or missing 11-character video id" }, 400);
        }

        const fmtErr = (e) => {
          if (e && Array.isArray(e.errors) && e.errors.length) {
            return e.errors.map((x) => (x && x.message) || String(x)).filter(Boolean).slice(0, 2).join(", ");
          }
          return (e && e.message) ? String(e.message) : String(e || "Failed");
        };

        let result = null;
        let source = "";
        const errors = [];

        try {
          result = await videoViaHtml(id, includeRelated);
          source = "html";
        } catch (e1) {
          errors.push("L1:" + fmtErr(e1));
          try {
            result = await videoViaInnerTube(id, includeRelated);
            source = "innertube";
          } catch (e2) {
            errors.push("L2:" + fmtErr(e2));
            try {
              const pub = await videoViaPublicApis(id, includeRelated);
              result = pub;
              source = pub.source || "invidious";
            } catch (e3) {
              errors.push("L3:" + fmtErr(e3));
            }
          }
        }

        if (!result || !result.video) {
          return jsonResp({ ok: false, error: errors.join(" | ") || "Video metadata unavailable" }, 502);
        }

        const vObj = Object.assign({}, result.video);
        if (!vObj.thumbnail && vObj.thumb) vObj.thumbnail = vObj.thumb;
        if (!vObj.durationLabel && vObj.durationText) vObj.durationLabel = vObj.durationText;
        if (typeof vObj.viewsCount !== "number" && typeof vObj.views === "number") vObj.viewsCount = vObj.views;
        if (!vObj.viewsLabel && vObj.viewsText) vObj.viewsLabel = vObj.viewsText;
        if (!vObj.uploadAgo && vObj.publishedText) vObj.uploadAgo = vObj.publishedText;
        const resp = jsonResp({
          ok: true,
          source,
          video: vObj,
          related: includeRelated ? (result.related || []) : []
        }, 200, 600);
        safeCachePut(resp);
        return resp;
      }

      if (path === "/api/ai/verify") {
      const apiKey = (env && typeof env.GEMINI_API_KEY === "string" && env.GEMINI_API_KEY.trim()) ? env.GEMINI_API_KEY.trim() : "";
      if (!apiKey) {
        return jsonResp({ ok: false, unconfigured: true, error: "GEMINI_API_KEY secret not configured on Worker" }, 200);
      }
      let title = (url.searchParams.get("title") || "").trim();
      let channel = (url.searchParams.get("channel") || "").trim();
      let kind = (url.searchParams.get("kind") || "video").trim();
      if (request.method === "POST") {
        try {
          const body = await request.json();
          if (body && typeof body === "object") {
            if (body.title) title = String(body.title).trim();
            if (body.channel) channel = String(body.channel).trim();
            if (body.kind) kind = String(body.kind).trim();
          }
        } catch (_) {}
      }
      if (!title && !channel) return jsonResp({ ok: false, error: "Missing title or channel" }, 400);
      const promptText =
        'You are a strict study-content verifier for an Indian distraction-free study app (UPSC, BPSC, SSC, JEE, NEET, school, college, coding, skills, GK, current affairs). ' +
        'Decide if this pasted YouTube ' + kind + ' is genuine educational/study/academic/exam-prep/tutorial content. ' +
        'Title: "' + title.slice(0, 260) + '" | Channel: "' + channel.slice(0, 120) + '". ' +
        'Reject songs, movies, trailers, comedy, standup, vlogs, pranks, gaming, entertainment gossip, sports highlights, or non-study content. ' +
        'Reply ONLY valid JSON: {"allow":true,"reason":"short reason"} or {"allow":false,"reason":"short reason"}.';
      const payload = {
        contents: [{ role: "user", parts: [{ text: promptText }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 120 }
      };
      const endpoints = apiKey.startsWith("AQ.")
        ? [
            "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash-lite:generateContent?key=" + encodeURIComponent(apiKey),
            "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.0-flash-lite:generateContent?key=" + encodeURIComponent(apiKey)
          ]
        : [
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-lite:generateContent?key=" + encodeURIComponent(apiKey),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=" + encodeURIComponent(apiKey)
          ];
      for (const ep of endpoints) {
        const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : null;
        try {
          const r = await fetch(ep, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: ctrl ? ctrl.signal : undefined
          });
          if (timer) clearTimeout(timer);
          if (!r.ok) continue;
          const d = await r.json();
          const txt = d?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join(" ").trim() || "";
          const m = txt.match(/\{[\s\S]*\}/);
          if (m) {
            const parsed = JSON.parse(m[0]);
            if (typeof parsed.allow === "boolean") {
              return jsonResp({ ok: true, allow: parsed.allow, reason: String(parsed.reason || "") }, 200);
            }
          }
        } catch (_) { if (timer) clearTimeout(timer); }
      }
      return jsonResp({ ok: false, error: "AI verification temporarily unavailable" }, 502);
    }

    return jsonResp({ ok: false, error: "Not found. Use /api/yt/ping, /api/yt/search, /api/yt/playlist, /api/yt/channel, /api/yt/video, or /api/ai/verify" }, 404);
    } catch (fatal) {
      return jsonResp({ ok: false, error: String((fatal && fatal.message) || "Worker error") }, 500);
    }
  }
};