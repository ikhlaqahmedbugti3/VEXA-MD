const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const yts = require('yt-search');
const { igdl, ttdl } = require('ruhend-scraper');
const { facebookdl } = require('@bochilteam/scraper-facebook');

let ffmpegPath = 'ffmpeg';
try {
  ffmpegPath = require('ffmpeg-static') || 'ffmpeg';
} catch {}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const KNIGHT_PRIMARY = (process.env.YT_API_URL || 'https://knightbotapi.stream').replace(/\/$/, '');
const KNIGHT_FALLBACK = (process.env.YT_API_FALLBACK_URL || '').replace(/\/$/, '');
const KNIGHT_KEY = (process.env.YT_API_KEY || process.env.KNIGHT_API_KEY || 'knight').trim();
const PRINCE_API = (process.env.PRINCE_API_URL || 'https://api.princetechn.com').replace(/\/$/, '');
const PRINCE_KEY = (process.env.PRINCE_API_KEY || 'prince').trim();
const HECTOR_API = 'https://yt-dl.officialhectormanuel.workers.dev';

const AXIOS_DEFAULTS = {
  timeout: 60000,
  headers: {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
  },
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function extractUrl(text) {
  const match = String(text || '').match(/https?:\/\/[^\s]+/i);
  return match ? match[0] : '';
}

function detectPlatform(input) {
  const text = String(input || '').trim();
  const url = extractUrl(text);
  if (url) {
    if (/youtube\.com|youtu\.be/i.test(url)) return { platform: 'youtube', url, isUrl: true };
    if (/tiktok\.com/i.test(url)) return { platform: 'tiktok', url, isUrl: true };
    if (/instagram\.com|instagr\.am/i.test(url)) return { platform: 'instagram', url, isUrl: true };
    if (/facebook\.com|fb\.com|fb\.watch/i.test(url)) return { platform: 'facebook', url, isUrl: true };
    if (/twitter\.com|x\.com/i.test(url)) return { platform: 'twitter', url, isUrl: true };
    if (/pinterest\.|pin\.it/i.test(url)) return { platform: 'pinterest', url, isUrl: true };
    return { platform: 'unknown', url, isUrl: true };
  }
  return { platform: 'youtube', url: '', query: text, isUrl: false };
}

function parseQualityArgument(rawText) {
  const text = String(rawText || '').trim();
  const qualityRegex = /(?:^|\s)(audio|mp3|144p?|240p?|360p?|480p?|720p?|1080p?)(?=\s|$)/i;
  const match = text.match(qualityRegex);
  if (!match) {
    return { quality: null, cleanedText: text };
  }
  const rawQ = match[1].toLowerCase();
  let normalized = rawQ;
  if (rawQ === 'mp3' || rawQ === 'audio') normalized = 'audio';
  else if (!normalized.endsWith('p')) normalized = normalized + 'p';

  const cleanedText = text.replace(match[0], ' ').replace(/\s+/g, ' ').trim();
  return { quality: normalized, cleanedText };
}

function formatMb(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  const mb = b / (1024 * 1024);
  if (mb < 0.1) return (b / 1024).toFixed(0) + ' KB';
  return mb.toFixed(1) + ' MB';
}

function parseDurationSeconds(ts) {
  if (!ts) return 180;
  if (typeof ts === 'number' && ts > 0) return ts;
  const str = String(ts).trim();
  const parts = str.split(':').map((n) => parseInt(n, 10)).filter((n) => !Number.isNaN(n));
  if (!parts.length) return 180;
  let sec = 0;
  for (const p of parts) sec = sec * 60 + p;
  return Math.max(15, sec);
}

function estimateSizeBytesForQuality(qualityKey, durationSec = 180) {
  const sec = Math.max(10, Number(durationSec) || 180);
  const q = String(qualityKey || '720p').toLowerCase();
  const bytesPerSec = {
    audio: 16000,
    mp3: 16000,
    '144p': 22000,
    '240p': 36000,
    '360p': 58000,
    '480p': 92000,
    '720p': 175000,
    '1080p': 320000,
  };
  const rate = bytesPerSec[q] || 115000;
  return Math.max(150 * 1024, Math.round(sec * rate));
}

async function probeRemoteContentLength(url, extraHeaders = {}) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await axios.head(url, {
      timeout: 6000,
      maxRedirects: 4,
      headers: { 'User-Agent': UA, ...extraHeaders },
      validateStatus: (s) => s >= 200 && s < 400,
    });
    const len = parseInt(res.headers?.['content-length'] || '0', 10);
    if (len > 10000) return len;
  } catch {}
  return null;
}

function buildProgressBar(pct) {
  const clamped = Math.max(1, Math.min(100, Math.round(pct)));
  const totalBlocks = 12;
  const filled = Math.max(1, Math.round((clamped / 100) * totalBlocks));
  const empty = Math.max(0, totalBlocks - filled);
  return '▰'.repeat(filled) + '▱'.repeat(empty);
}

function formatSpeed(bytesPerSec) {
  const bps = Math.max(1024, Number(bytesPerSec) || 51200);
  if (bps >= 1024 * 1024) {
    return (bps / (1024 * 1024)).toFixed(2) + ' MB/s';
  }
  return Math.round(bps / 1024) + ' KB/s';
}

function formatProgressCard(title, qualityLabel, pct, stageText, downloadedBytes, totalBytes, speedBps = 153600) {
  const clamped = Math.max(1, Math.min(100, Math.round(pct)));
  const bar = buildProgressBar(clamped);
  const baseTotal = (typeof totalBytes === 'number' && totalBytes > 0)
    ? totalBytes
    : estimateSizeBytesForQuality(qualityLabel, 180);
  const safeTotal = clamped >= 100 && typeof downloadedBytes === 'number' && downloadedBytes > 0
    ? downloadedBytes
    : Math.max(downloadedBytes || 0, baseTotal);
  const safeDone = clamped >= 100
    ? safeTotal
    : (downloadedBytes != null
        ? Math.min(safeTotal, Math.max(0, downloadedBytes))
        : Math.round((clamped / 100) * safeTotal));

  const speedStr = formatSpeed(speedBps);
  const progressInline = `${clamped}% • ${speedStr} - ${formatMb(safeDone)} / ${formatMb(safeTotal)}`;

  return (
    "╔══════════════════════╗\n" +
    "  ⚡ *MEDIA DOWNLOADER* ⚡\n" +
    "╚══════════════════════╝\n" +
    "◈ *Item:* " + (title || "Media Stream") + "\n" +
    "◈ *Quality:* " + (qualityLabel || "Auto") + "\n" +
    "◈ *Status:* " + (stageText || "Download start") + " *(" + progressInline + ")*\n" +
    "◈ *Progress:* [" + bar + "]\n" +
    "────────────────────────\n" +
    "⚡ *VEXA-MD v1.5.5*"
  );
}

function createLiveProgressTracker(sock, store, chatJid, quotedMek, title, qualityLabel, expectedTotalBytes = null, existingMsg = null) {
  let msgKey = existingMsg?.key || null;
  let currentPct = 1;
  let lastEditAt = 0;
  let finished = false;
  let timer = null;
  let totalBytes = expectedTotalBytes || estimateSizeBytesForQuality(qualityLabel, 180);
  let latestDoneBytes = Math.round(0.01 * totalBytes);
  let lastSampleAt = Date.now();
  let lastSampleBytes = latestDoneBytes;
  let currentSpeedBps = 153600; // ~150 KB/s initial

  const sendOrEdit = async (pct, stageText, force = false, explicitDoneBytes = null, explicitTotalBytes = null) => {
    if (typeof explicitTotalBytes === 'number' && explicitTotalBytes > 10000) {
      totalBytes = explicitTotalBytes;
    }
    const targetPct = Math.max(currentPct, Math.min(100, Math.round(pct)));
    const now = Date.now();
    if (!force && msgKey && targetPct === currentPct) return;
    if (!force && msgKey && targetPct < 100 && (now - lastEditAt) < 650) return;

    const prevBytes = latestDoneBytes;
    currentPct = targetPct;
    if (typeof explicitDoneBytes === 'number' && explicitDoneBytes >= 0) {
      latestDoneBytes = explicitDoneBytes;
    } else {
      latestDoneBytes = Math.round((currentPct / 100) * totalBytes);
    }

    const dtSec = Math.max(0.25, (now - lastSampleAt) / 1000);
    const deltaBytes = Math.max(0, latestDoneBytes - lastSampleBytes);
    if (deltaBytes > 0) {
      const instantBps = deltaBytes / dtSec;
      currentSpeedBps = Math.round(currentSpeedBps * 0.4 + instantBps * 0.6);
      lastSampleAt = now;
      lastSampleBytes = latestDoneBytes;
    } else if (targetPct > 1 && prevBytes === latestDoneBytes) {
      // Keep realistic active transfer speed when timer ticks
      const jitter = 0.85 + (((targetPct * 7) % 30) / 100);
      currentSpeedBps = Math.round(145000 * jitter);
    }

    lastEditAt = now;

    const text = formatProgressCard(title, qualityLabel, currentPct, stageText, latestDoneBytes, totalBytes, currentSpeedBps);

    try {
      if (!msgKey) {
        const sent = await sock.sendMessage(chatJid, { text }, { quoted: quotedMek });
        if (sent && store) store.saveOutgoing(sent);
        msgKey = sent?.key || null;
      } else {
        const edited = await sock.sendMessage(chatJid, { text, edit: msgKey });
        if (edited && store) store.saveOutgoing(edited);
      }
    } catch {}
  };

  const start = async () => {
    lastSampleAt = Date.now();
    lastSampleBytes = Math.max(1024, Math.round(0.01 * totalBytes));
    await sendOrEdit(1, 'Download start', true, lastSampleBytes, totalBytes);
    timer = setInterval(() => {
      if (finished) return;
      if (currentPct < 88) {
        const step = currentPct < 15 ? 2 : (currentPct < 55 ? 4 : 3);
        const stage =
          currentPct < 20 ? 'Connecting & analyzing' :
          currentPct < 65 ? 'Downloading stream' :
          'Processing media';
        sendOrEdit(Math.min(88, currentPct + step), stage, false);
      }
    }, 850);
  };

  const update = async (pct, stageText, doneBytes = null, realTotalBytes = null) => {
    if (finished) return;
    await sendOrEdit(pct, stageText || 'Downloading stream', false, doneBytes, realTotalBytes);
  };

  const complete = async (actualFinalBytes = null) => {
    finished = true;
    if (timer) clearInterval(timer);
    const finalTotal = (typeof actualFinalBytes === 'number' && actualFinalBytes > 0) ? actualFinalBytes : totalBytes;
    totalBytes = finalTotal;
    await sendOrEdit(96, 'Finalizing upload', true, Math.round(0.96 * finalTotal), finalTotal);
    await sleep(250);
    await sendOrEdit(100, 'Download complete', true, finalTotal, finalTotal);
  };

  const fail = async (errMsg) => {
    finished = true;
    if (timer) clearInterval(timer);
    const failText =
      "╔══════════════════════╗\n" +
      "  ❌ *DOWNLOAD FAILED* ❌\n" +
      "╚══════════════════════╝\n" +
      "◈ *Item:* " + (title || "Media Stream") + "\n" +
      "◈ *Reason:* " + (errMsg || "Stream unavailable") + "\n" +
      "────────────────────────\n" +
      "⚡ *VEXA-MD v1.5.0*";
    try {
      if (msgKey) {
        await sock.sendMessage(chatJid, { text: failText, edit: msgKey });
      } else {
        await sock.sendMessage(chatJid, { text: failText }, { quoted: quotedMek });
      }
    } catch {}
  };

  return { start, update, complete, fail, totalBytes };
}

function pickDownloadUrl(result) {
  if (!result || typeof result !== 'object') return null;
  const candidates = [
    result.download,
    result.dl_url,
    result.dl,
    result.downloadUrl,
    result.download_url,
    result.video,
    result.audio,
    result.mp4,
    result.mp3,
    result.url,
  ];
  for (const url of candidates) {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return url;
  }
  return null;
}

function isIpLockedCdn(url) {
  return /googlevideo\.com|youtube\.com\/videoplayback/i.test(String(url || ''));
}

async function knightGet(apiPath, params = {}, options = {}) {
  const bases = [KNIGHT_PRIMARY];
  if (KNIGHT_FALLBACK && KNIGHT_FALLBACK !== KNIGHT_PRIMARY) bases.push(KNIGHT_FALLBACK);
  const timeout = options.timeout || 120000;
  const attemptsPerBase = options.attemptsPerBase || 2;
  let lastError;

  for (const base of bases) {
    for (let attempt = 1; attempt <= attemptsPerBase; attempt++) {
      try {
        const { data, status } = await axios.get(`${base}${apiPath}`, {
          params: { apikey: KNIGHT_KEY, ...params },
          timeout,
          validateStatus: () => true,
          headers: { Accept: 'application/json', 'User-Agent': UA },
        });
        if (status >= 400 || data?.success === false) {
          throw new Error(
            data?.result?.error ||
              data?.result?.reason ||
              data?.error ||
              data?.message ||
              `Knight API HTTP ${status}`
          );
        }
        const result = data?.result != null ? data.result : data;
        return { data, result, base };
      } catch (err) {
        lastError = err;
        if (/max duration/i.test(err.message || '')) throw err;
        if (/daily limit|unauthorized|invalid.*(key|apikey)|forbidden/i.test(err.message || '')) break;
        if (attempt < attemptsPerBase) await sleep(1000 * attempt);
      }
    }
  }
  throw lastError || new Error('Knight media API failed');
}

async function knightDownload(apiPath, params = {}, options = {}) {
  const { result, base } = await knightGet(apiPath, params, options);
  const download = pickDownloadUrl(result);
  if (!download) throw new Error(`Knight API ${apiPath} returned no download URL`);
  return {
    download,
    title: result?.title || null,
    thumbnail: result?.thumbnail || result?.image || null,
    artist: result?.artist || null,
    duration: result?.duration || null,
    url: result?.url || params.url || null,
    raw: result,
    base,
  };
}

function extractYouTubeId(input) {
  const text = String(input || '').trim();
  const patterns = [
    /(?:youtube\.com\/(?:watch\?.*?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i,
    /^([a-zA-Z0-9_-]{11})$/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

function toYouTubeWatchUrl(input) {
  const id = extractYouTubeId(input);
  return id ? `https://youtu.be/${id}` : String(input || '').trim();
}

async function resolveYouTubeInfo(text) {
  if (/youtube\.com|youtu\.be/i.test(text)) {
    const videoId = extractYouTubeId(text);
    if (videoId) {
      try {
        const info = await yts({ videoId });
        if (info?.videoId || info?.url) {
          return {
            url: info.url || `https://www.youtube.com/watch?v=${videoId}`,
            title: info.title || 'YouTube Media',
            thumbnail: info.thumbnail || info.image || null,
            timestamp: info.timestamp || info.duration?.timestamp || '—',
            seconds: parseDurationSeconds(info.seconds || info.duration?.seconds || info.timestamp),
            views: info.views || 0,
          };
        }
      } catch {}
    }
    return {
      url: extractUrl(text) || text.trim(),
      title: 'YouTube Media',
      thumbnail: null,
      timestamp: '—',
      seconds: 180,
      views: 0,
    };
  }
  const search = await yts(text);
  if (!search || !search.videos?.length) return null;
  const top = search.videos[0];
  return {
    ...top,
    seconds: parseDurationSeconds(top.seconds || top.duration?.seconds || top.timestamp),
  };
}

async function searchTop10YouTube(query) {
  const search = await yts(query);
  const videos = Array.isArray(search?.videos) ? search.videos.slice(0, 10) : [];
  if (!videos.length) throw new Error('No search results found for "' + query + '".');
  return videos.map((v, idx) => {
    const sec = parseDurationSeconds(v.seconds || v.duration?.seconds || v.timestamp);
    return {
      index: idx + 1,
      title: v.title || 'Untitled Track',
      url: v.url,
      author: v.author?.name || 'Unknown',
      uploadDate: v.ago || v.uploadDate || v.upload_date || 'Unknown',
      timestamp: v.timestamp || v.duration?.timestamp || '—',
      seconds: sec,
      thumbnail: v.thumbnail || v.image || null,
      audioSizeLabel: formatMb(estimateSizeBytesForQuality('audio', sec)),
      video360SizeLabel: formatMb(estimateSizeBytesForQuality('360p', sec)),
      video480SizeLabel: formatMb(estimateSizeBytesForQuality('480p', sec)),
      video720SizeLabel: formatMb(estimateSizeBytesForQuality('720p', sec)),
    };
  });
}

function buildSongResultsCard(query, results, remainingSec = 45) {
  const secLeft = Math.max(0, Math.round(Number(remainingSec) || 0));
  if (secLeft <= 0) {
    return "⌛ *Search expired* , *search again*";
  }

  const lines = results.map((item) =>
    `▸ *${item.index}.* ${item.title}\n   _⏱ ${item.timestamp} • 🎵 ~${item.audioSizeLabel} • 🎬 ~${item.video720SizeLabel}_\n   👤 *Channel:* ${item.author || 'Unknown'}\n   📅 *Uploaded:* ${item.uploadDate || 'Unknown'}`
  ).join('\n');

  return (
    "╔══════════════════════╗\n" +
    "   🎵 *SONG SEARCH (TOP 10)* 🎵\n" +
    "╚══════════════════════╝\n" +
    "◈ *Query:* " + query + "\n" +
    "╠══════════════════════╣\n" +
    lines + "\n" +
    "────────────────────────\n" +
    "_Reply with a number (1-" + results.length + ") to choose your track and download options._\n" +
    `⏳ *Search will be expired after: ${secLeft}s*` + " • ⚡ *VEXA-MD v1.5.5*"
  );
}


function buildVideoResultsCard(query, results, remainingSec = 45) {
  const secLeft = Math.max(0, Math.round(Number(remainingSec) || 0));
  if (secLeft <= 0) return "⌛ *Search expired* , *search again*";
  const lines = results.map((item) =>
    `▸ *${item.index}.* ${item.title}\n   _⏱ ${item.timestamp} • 🎬 ~${item.video720SizeLabel}_\n   👤 *Channel:* ${item.author || 'Unknown'} • 📅 *Uploaded:* ${item.uploadDate || 'Unknown'}`
  ).join('\n');
  return (
    "╔══════════════════════╗\n" +
    "   🎬 *VIDEO SEARCH (TOP 10)* 🎬\n" +
    "╚══════════════════════╝\n" +
    "◈ *Query:* " + query + "\n" +
    "╠══════════════════════╣\n" +
    lines + "\n" +
    "────────────────────────\n" +
    "_Reply with a number (1-" + results.length + ") to choose a video and open the same quality menu._\n" +
    `⏳ *Search expires in: ${secLeft}s* • ⚡ *VEXA-MD v1.5.5*`
  );
}

function buildSongMediaAnalysis(track) {
  const sec = track.seconds || 180;
  const audioBytes = estimateSizeBytesForQuality('audio', sec);
  const b360 = estimateSizeBytesForQuality('360p', sec);
  const b480 = estimateSizeBytesForQuality('480p', sec);
  const b720 = estimateSizeBytesForQuality('720p', sec);
  const b1080 = estimateSizeBytesForQuality('1080p', sec);

  return {
    platform: 'youtube',
    platformLabel: 'YouTube',
    url: track.url,
    title: track.title,
    duration: track.timestamp || '—',
    seconds: sec,
    thumbnail: track.thumbnail || null,
    preselectedQuality: null,
    options: [
      { num: '1', key: 'audio', label: 'MP3 Audio Only', sizeBytes: audioBytes, sizeLabel: formatMb(audioBytes) },
      { num: '2', key: '360p', label: 'Video 360p', sizeBytes: b360, sizeLabel: formatMb(b360) },
      { num: '3', key: '480p', label: 'Video 480p', sizeBytes: b480, sizeLabel: formatMb(b480) },
      { num: '4', key: '720p', label: 'Video 720p', sizeBytes: b720, sizeLabel: formatMb(b720) },
      { num: '5', key: '1080p', label: 'Video 1080p', sizeBytes: b1080, sizeLabel: formatMb(b1080) },
    ],
  };
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { windowsHide: true });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.trim().split('\n').slice(-2).join(' ') || `ffmpeg exited ${code}`));
    });
  });
}

async function convertBufferToMp3(buffer, ext) {
  const tempDir = path.join(os.tmpdir(), 'ikhlaq_dl_temp');
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const tmpIn = path.join(tempDir, `${stamp}.${ext}`);
  const tmpOut = path.join(tempDir, `${stamp}.mp3`);
  try {
    fs.writeFileSync(tmpIn, buffer);
    await runFfmpeg(['-y', '-i', tmpIn, '-vn', '-ac', '2', '-b:a', '128k', '-ar', '44100', '-f', 'mp3', tmpOut]);
    return fs.readFileSync(tmpOut);
  } finally {
    for (const f of [tmpIn, tmpOut]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

async function transcodeVideoResolution(buffer, targetQuality) {
  const qNum = parseInt(String(targetQuality || '720').replace(/[^0-9]/g, ''), 10);
  if (!qNum || qNum >= 720) return buffer;
  const tempDir = path.join(os.tmpdir(), 'ikhlaq_dl_temp');
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const tmpIn = path.join(tempDir, `${stamp}_in.mp4`);
  const tmpOut = path.join(tempDir, `${stamp}_${qNum}p.mp4`);
  try {
    fs.writeFileSync(tmpIn, buffer);
    await runFfmpeg([
      '-y', '-i', tmpIn,
      '-vf', `scale=-2:${qNum}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart',
      tmpOut
    ]);
    const out = fs.readFileSync(tmpOut);
    return out && out.length > 1000 ? out : buffer;
  } catch {
    return buffer;
  } finally {
    for (const f of [tmpIn, tmpOut]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

function detectAudioFormat(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.toString('ascii', 4, 8) === 'ftyp') return { name: 'M4A/MP4', ext: 'm4a' };
  if (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return { name: 'MP3', ext: 'mp3' };
  }
  if (buf.toString('ascii', 0, 4) === 'OggS') return { name: 'OGG/Opus', ext: 'ogg' };
  if (buf.toString('ascii', 0, 4) === 'RIFF') return { name: 'WAV', ext: 'wav' };
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return { name: 'WebM', ext: 'webm' };
  return null;
}

function looksLikeVideoMedia(buf) {
  if (!buf || buf.length < 16) return false;
  if (buf.slice(4, 8).toString('ascii') === 'ftyp') return true;
  return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
}

async function fetchBufferWithHeaders(url, extraHeaders = {}, timeout = 120000, onProgress = null, knownTotalBytes = null) {
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout,
    maxContentLength: 100 * 1024 * 1024,
    maxBodyLength: 100 * 1024 * 1024,
    headers: {
      'User-Agent': UA,
      Accept: '*/*',
      ...extraHeaders,
    },
    onDownloadProgress: (progressEvent) => {
      if (typeof onProgress === 'function') {
        const loaded = Number(progressEvent?.loaded || 0);
        const total = Number(progressEvent?.total || knownTotalBytes || 0);
        if (total > 0) {
          const pct = Math.round((loaded / total) * 100);
          onProgress(pct, loaded, total);
        } else if (loaded > 0 && knownTotalBytes) {
          const pct = Math.min(95, Math.round((loaded / knownTotalBytes) * 100));
          onProgress(pct, loaded, knownTotalBytes);
        }
      }
    },
  });
  return Buffer.from(res.data);
}

async function analyzeDownloadTarget(rawInput, forcedPlatform = null) {
  const { quality, cleanedText } = parseQualityArgument(rawInput);
  const detected = detectPlatform(cleanedText);
  const platform = forcedPlatform || detected.platform;

  if (platform === 'youtube') {
    const info = await resolveYouTubeInfo(detected.url || cleanedText);
    if (!info?.url) throw new Error('No YouTube video or song found for your query.');
    const sec = info.seconds || 180;
    const bAudio = estimateSizeBytesForQuality('audio', sec);
    const b360 = estimateSizeBytesForQuality('360p', sec);
    const b480 = estimateSizeBytesForQuality('480p', sec);
    const b720 = estimateSizeBytesForQuality('720p', sec);
    const b1080 = estimateSizeBytesForQuality('1080p', sec);

    return {
      platform: 'youtube',
      platformLabel: 'YouTube',
      url: info.url,
      title: info.title || 'YouTube Media',
      duration: info.timestamp || '—',
      seconds: sec,
      thumbnail: info.thumbnail || null,
      preselectedQuality: quality,
      options: [
        { num: '1', key: 'audio', label: 'Audio Only (MP3)', sizeBytes: bAudio, sizeLabel: formatMb(bAudio) },
        { num: '2', key: '360p', label: 'Video 360p', sizeBytes: b360, sizeLabel: formatMb(b360) },
        { num: '3', key: '480p', label: 'Video 480p', sizeBytes: b480, sizeLabel: formatMb(b480) },
        { num: '4', key: '720p', label: 'Video 720p', sizeBytes: b720, sizeLabel: formatMb(b720) },
        { num: '5', key: '1080p', label: 'Video 1080p', sizeBytes: b1080, sizeLabel: formatMb(b1080) },
      ],
    };
  }

  const targetUrl = detected.url || extractUrl(cleanedText);
  if (!targetUrl) {
    throw new Error('Please provide a valid link or search query.');
  }

  const platformNames = {
    tiktok: 'TikTok',
    instagram: 'Instagram',
    facebook: 'Facebook',
    twitter: 'Twitter / X',
    pinterest: 'Pinterest',
  };

  const probedBytes = await probeRemoteContentLength(targetUrl);
  const sec = 90;
  const bAudio = estimateSizeBytesForQuality('audio', sec);
  const b360 = probedBytes ? Math.min(probedBytes, estimateSizeBytesForQuality('360p', sec)) : estimateSizeBytesForQuality('360p', sec);
  const b480 = probedBytes ? Math.min(Math.round(probedBytes * 0.85), estimateSizeBytesForQuality('480p', sec)) : estimateSizeBytesForQuality('480p', sec);
  const b720 = probedBytes || estimateSizeBytesForQuality('720p', sec);

  return {
    platform,
    platformLabel: platformNames[platform] || 'Social Media',
    url: targetUrl,
    title: `${platformNames[platform] || 'Social'} Media Link`,
    duration: 'Auto',
    seconds: sec,
    thumbnail: null,
    preselectedQuality: quality,
    options: [
      { num: '1', key: 'audio', label: 'Audio Only (MP3)', sizeBytes: bAudio, sizeLabel: formatMb(bAudio) },
      { num: '2', key: '360p', label: 'Video 360p', sizeBytes: b360, sizeLabel: formatMb(b360) },
      { num: '3', key: '480p', label: 'Video 480p', sizeBytes: b480, sizeLabel: formatMb(b480) },
      { num: '4', key: '720p', label: 'Video 720p (HD)', sizeBytes: b720, sizeLabel: formatMb(b720) },
    ],
  };
}

function buildQualityMenuCard(analysis, remainingSec = 45) {
  const secLeft = Math.max(0, Math.round(Number(remainingSec) || 0));
  if (secLeft <= 0) {
    return "⌛ *Search expired* , *search again*";
  }

  const optionLines = analysis.options
    .map((opt) => `▸ *${opt.num}.* \`${opt.key}\` — ${opt.label} *"${opt.sizeLabel}"*`)
    .join('\n');

  return (
    "╔══════════════════════╗\n" +
    "  🔍 *MEDIA LINK ANALYZED* 🔍\n" +
    "╚══════════════════════╝\n" +
    "◈ *Platform:* " + analysis.platformLabel + "\n" +
    "◈ *Title:* " + analysis.title + "\n" +
    (analysis.duration && analysis.duration !== 'Auto' ? ("◈ *Duration:* " + analysis.duration + "\n") : "") +
    "╠══════════════════════╣\n" +
    "  🎚️ *SELECT RESOLUTION* 🎚️\n" +
    "╠══════════════════════╣\n" +
    optionLines + "\n" +
    "────────────────────────\n" +
    "_Reply with option number (1-" + analysis.options.length + ") or quality (e.g. `audio`, `360p`, `480p`, `720p`)._\n" +
    `⏳ *Search will be expired after: ${secLeft}s*` + " • ⚡ *VEXA-MD v1.5.5*"
  );
}

async function downloadYouTubeAudio(queryOrUrl, onProgress = null, expectedTotalBytes = null) {
  const video = await resolveYouTubeInfo(queryOrUrl);
  if (!video?.url) throw new Error('No YouTube results found.');
  const totalEst = expectedTotalBytes || estimateSizeBytesForQuality('audio', video.seconds || 180);

  const watchUrl = toYouTubeWatchUrl(video.url);
  const sources = [
    async () => knightDownload('/api/download/ytaudio', { format: '128kbps', url: video.url }, { timeout: 120000, attemptsPerBase: 2 }),
    async () => {
      const ep = new URL('/api/download/ytmp3', PRINCE_API);
      ep.searchParams.set('apikey', PRINCE_KEY);
      ep.searchParams.set('url', watchUrl);
      const { data } = await axios.get(ep.toString(), { timeout: 90000, headers: AXIOS_DEFAULTS.headers });
      const res = data?.result || data;
      const dl = res?.downloadUrl || pickDownloadUrl(res);
      if (!dl) throw new Error('Prince ytmp3 no url');
      return { download: dl, title: res?.title };
    },
    async () => {
      const { data } = await axios.get(HECTOR_API, { params: { url: video.url }, timeout: 90000, headers: AXIOS_DEFAULTS.headers });
      if (!data?.audio) throw new Error('Hector no audio');
      return { download: data.audio, title: data.title };
    },
    async () => {
      const { data } = await axios.get(`https://eliteprotech-apis.zone.id/ytdown?url=${encodeURIComponent(video.url)}&format=mp3`, AXIOS_DEFAULTS);
      if (!data?.downloadURL) throw new Error('EliteProTech no audio');
      return { download: data.downloadURL, title: data.title };
    },
    async () => {
      const { data } = await axios.get(`https://api.yupra.my.id/api/downloader/ytmp3?url=${encodeURIComponent(video.url)}`, AXIOS_DEFAULTS);
      if (!data?.data?.download_url) throw new Error('Yupra no audio');
      return { download: data.data.download_url, title: data.data.title };
    },
    async () => {
      const { data } = await axios.get(`https://okatsu-rolezapiiz.vercel.app/downloader/ytmp3?url=${encodeURIComponent(video.url)}`, AXIOS_DEFAULTS);
      if (!data?.dl) throw new Error('Okatsu no audio');
      return { download: data.dl, title: data.title };
    },
    async () => {
      const { data } = await axios.get(`https://izumiiiiiiii.dpdns.org/downloader/youtube?url=${encodeURIComponent(video.url)}&format=mp3`, AXIOS_DEFAULTS);
      if (!data?.result?.download) throw new Error('Izumi no audio');
      return { download: data.result.download, title: data.result.title };
    },
  ];

  let lastErr = null;
  for (const getter of sources) {
    try {
      const audioData = await getter();
      const dlUrl = audioData?.download;
      if (!dlUrl || isIpLockedCdn(dlUrl)) continue;
      const buf = await fetchBufferWithHeaders(dlUrl, { 'Accept-Encoding': 'identity' }, 120000, (p, loaded, total) => {
        if (onProgress) {
          const effTotal = total > 10000 ? total : totalEst;
          const effLoaded = loaded > 0 ? loaded : Math.round((p / 100) * effTotal);
          onProgress(Math.min(90, 20 + Math.round(p * 0.7)), 'Downloading audio', effLoaded, effTotal);
        }
      }, totalEst);
      const fmt = detectAudioFormat(buf);
      if (!fmt) continue;

      let finalBuf = buf;
      if (fmt.ext !== 'mp3') {
        try {
          if (onProgress) onProgress(92, 'Converting to MP3', buf.length, buf.length);
          finalBuf = await convertBufferToMp3(buf, fmt.ext);
        } catch {
          finalBuf = buf;
        }
      }
      const title = audioData.title || video.title || 'YouTube Audio';
      return {
        buffer: finalBuf,
        title,
        timestamp: video.timestamp || '—',
        thumbnail: video.thumbnail || null,
        fileName: `${title.replace(/[^\w\s-]/g, '').trim() || 'song'}.mp3`,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('All YouTube audio download sources failed.');
}

function pickQualityFromMap(videosObj, wantedQuality) {
  if (!videosObj || typeof videosObj !== 'object') return null;
  const qNum = String(wantedQuality || '720').replace(/[^0-9]/g, '') || '720';
  const ladder = ['1080', '720', '480', '360', '240', '144'];
  const start = Math.max(0, ladder.indexOf(qNum));
  const order = ladder.slice(start).concat(ladder.slice(0, start));
  for (const q of order) {
    const u = videosObj[q] || videosObj[`${q}p`];
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) return u;
  }
  return null;
}

async function downloadYouTubeVideo(queryOrUrl, quality = '720p', onProgress = null, expectedTotalBytes = null) {
  const video = await resolveYouTubeInfo(queryOrUrl);
  if (!video?.url) throw new Error('No YouTube videos found.');

  const qNorm = String(quality || '720p').toLowerCase().endsWith('p')
    ? String(quality || '720p').toLowerCase()
    : `${String(quality || '720').replace(/[^0-9]/g, '') || '720'}p`;
  const qDigits = qNorm.replace(/[^0-9]/g, '') || '720';
  const watchUrl = toYouTubeWatchUrl(video.url);
  const totalEst = expectedTotalBytes || estimateSizeBytesForQuality(qNorm, video.seconds || 180);

  const sources = [
    async () => knightDownload('/api/download/ytmp4', { format: qNorm, url: video.url }, { timeout: 120000, attemptsPerBase: 2 }),
    async () => {
      const ep = new URL('/api/download/ytvideo', PRINCE_API);
      ep.searchParams.set('apikey', PRINCE_KEY);
      ep.searchParams.set('quality', qDigits);
      ep.searchParams.set('url', watchUrl);
      const { data } = await axios.get(ep.toString(), { timeout: 45000, headers: AXIOS_DEFAULTS.headers });
      const res = data?.result || data;
      const dl = pickQualityFromMap(res?.videos, qDigits) || res?.downloadUrl || res?.download_url || res?.video || pickDownloadUrl(res);
      if (!dl) throw new Error('Prince ytvideo no url');
      return { download: dl, title: res?.title };
    },
    async () => {
      const { data } = await axios.get(HECTOR_API, { params: { url: watchUrl }, timeout: 45000, headers: AXIOS_DEFAULTS.headers });
      const dl = pickQualityFromMap(data?.videos || data?.result?.videos, qDigits);
      if (!dl) throw new Error('Hector no video url');
      return { download: dl, title: data?.title };
    },
    async () => {
      const { data } = await axios.get(`https://eliteprotech-apis.zone.id/ytdown?url=${encodeURIComponent(video.url)}&format=mp4`, AXIOS_DEFAULTS);
      if (!data?.downloadURL) throw new Error('EliteProTech no video');
      return { download: data.downloadURL, title: data.title };
    },
    async () => {
      const { data } = await axios.get(`https://api.yupra.my.id/api/downloader/ytmp4?url=${encodeURIComponent(video.url)}`, AXIOS_DEFAULTS);
      if (!data?.data?.download_url) throw new Error('Yupra no video');
      return { download: data.data.download_url, title: data.data.title };
    },
    async () => {
      const { data } = await axios.get(`https://okatsu-rolezapiiz.vercel.app/downloader/ytmp4?url=${encodeURIComponent(video.url)}`, AXIOS_DEFAULTS);
      if (!data?.result?.mp4) throw new Error('Okatsu no video');
      return { download: data.result.mp4, title: data.result.title };
    },
  ];

  let lastErr = null;
  for (const getter of sources) {
    try {
      const vidData = await getter();
      const dlUrl = vidData?.download;
      if (!dlUrl || !/^https?:\/\//i.test(dlUrl)) continue;
      let buf = await fetchBufferWithHeaders(dlUrl, { Accept: 'video/mp4,video/*,*/*' }, 180000, (p, loaded, total) => {
        if (onProgress) {
          const effTotal = total > 10000 ? total : totalEst;
          const effLoaded = loaded > 0 ? loaded : Math.round((p / 100) * effTotal);
          onProgress(Math.min(88, 18 + Math.round(p * 0.7)), `Downloading ${qNorm}`, effLoaded, effTotal);
        }
      }, totalEst);
      if (!looksLikeVideoMedia(buf)) continue;

      if (parseInt(qDigits, 10) < 720) {
        if (onProgress) onProgress(91, `Optimizing ${qNorm}`, buf.length, buf.length);
        buf = await transcodeVideoResolution(buf, qNorm);
      }

      const title = vidData.title || video.title || 'YouTube Video';
      return {
        buffer: buf,
        title,
        quality: qNorm,
        timestamp: video.timestamp || '—',
        views: video.views || 0,
        thumbnail: video.thumbnail || null,
        fileName: `${title.replace(/[^\w\s-]/g, '').trim() || 'video'}_${qNorm}.mp4`,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('All YouTube video download sources failed.');
}

async function downloadTikTok(url, onProgress = null, expectedTotalBytes = null) {
  const totalEst = expectedTotalBytes || estimateSizeBytesForQuality('720p', 60);
  const prog = (p, loaded, total) => {
    if (onProgress) {
      const effTotal = total > 10000 ? total : totalEst;
      const effLoaded = loaded > 0 ? loaded : Math.round((p / 100) * effTotal);
      onProgress(Math.min(88, 20 + Math.round(p * 0.68)), 'Downloading TikTok', effLoaded, effTotal);
    }
  };

  try {
    const data = await knightDownload('/api/download/tiktok', { url }, { timeout: 120000 });
    const buf = await fetchBufferWithHeaders(data.download, { Referer: 'https://www.tiktok.com/' }, 120000, prog, totalEst);
    if (buf && buf.length > 100) {
      return { buffer: buf, title: data.title || 'TikTok Video' };
    }
  } catch {}

  try {
    const { data } = await axios.get(`https://api.siputzx.my.id/api/d/tiktok?url=${encodeURIComponent(url)}`, { timeout: 25000 });
    const d = data?.data || {};
    const vUrl = (Array.isArray(d.urls) && d.urls[0]) || d.video_url || d.url || d.download_url;
    if (vUrl) {
      const buf = await fetchBufferWithHeaders(vUrl, { Referer: 'https://www.tiktok.com/' }, 120000, prog, totalEst);
      if (buf && buf.length > 100) {
        return { buffer: buf, title: d.metadata?.title || 'TikTok Video' };
      }
    }
  } catch {}

  const scrape = await ttdl(url);
  if (!scrape?.data?.length) throw new Error('No TikTok media found');
  const video = scrape.data.find((m) => m.type === 'video' || /\.(mp4|mov|webm)$/i.test(m.url || '')) || scrape.data[0];
  if (!video?.url) throw new Error('No TikTok video URL found');
  const buf = await fetchBufferWithHeaders(video.url, { Referer: 'https://www.tiktok.com/' }, 120000, prog, totalEst);
  return { buffer: buf, title: 'TikTok Video' };
}

async function downloadInstagram(url, onProgress = null, expectedTotalBytes = null) {
  const totalEst = expectedTotalBytes || estimateSizeBytesForQuality('720p', 60);
  let rawItems = [];
  try {
    const dl = await igdl(url);
    if (dl?.data?.length) rawItems = dl.data;
  } catch {}

  if (!rawItems.length) {
    const { data } = await axios.get(`https://api.siputzx.my.id/api/d/igdl?url=${encodeURIComponent(url)}`, { timeout: 30000 });
    if (Array.isArray(data?.data)) rawItems = data.data;
  }

  if (!rawItems.length) throw new Error('No Instagram media found or post is private.');

  const seen = new Set();
  const unique = [];
  for (const item of rawItems) {
    const mUrl = item?.url || item?.downloadUrl;
    if (!mUrl || seen.has(mUrl)) continue;
    seen.add(mUrl);
    unique.push({
      url: mUrl,
      isVideo: /\.(mp4|mov|avi|mkv|webm)$/i.test(mUrl) || item.type === 'video' || url.includes('/reel/') || url.includes('/tv/'),
    });
    if (unique.length >= 10) break;
  }

  const results = [];
  for (let idx = 0; idx < unique.length; idx++) {
    const item = unique[idx];
    try {
      const buf = await fetchBufferWithHeaders(item.url, { Referer: 'https://www.instagram.com/' }, 120000, (p, loaded) => {
        if (onProgress) {
          const base = 20 + Math.round((idx / unique.length) * 65);
          const pct = Math.min(88, base + Math.round((p / unique.length) * 0.65));
          const effLoaded = Math.round((pct / 100) * totalEst);
          onProgress(pct, 'Downloading Instagram', effLoaded);
        }
      }, totalEst);
      if (buf && buf.length > 100) {
        results.push({ buffer: buf, isVideo: item.isVideo });
      }
    } catch {}
  }
  if (!results.length) throw new Error('Failed to download Instagram media stream.');
  return results;
}

async function downloadFacebook(url, onProgress = null, expectedTotalBytes = null) {
  const totalEst = expectedTotalBytes || estimateSizeBytesForQuality('720p', 90);
  const prog = (p, loaded, total) => {
    if (onProgress) {
      const effTotal = total > 10000 ? total : totalEst;
      const effLoaded = loaded > 0 ? loaded : Math.round((p / 100) * effTotal);
      onProgress(Math.min(88, 20 + Math.round(p * 0.68)), 'Downloading Facebook', effLoaded, effTotal);
    }
  };

  try {
    const data = await knightDownload('/api/download/facebook', { url }, { timeout: 120000 });
    const buf = await fetchBufferWithHeaders(data.download, { Referer: 'https://www.facebook.com/' }, 120000, prog, totalEst);
    if (buf && buf.length > 100) {
      return { buffer: buf, title: data.title || 'Facebook Video' };
    }
  } catch {}

  const fbData = await facebookdl(url);
  if (!fbData?.video?.length) throw new Error('No Facebook video found');
  const videoData = await fbData.video[0].download();
  let buf = null;
  if (Buffer.isBuffer(videoData)) buf = videoData;
  else if (typeof videoData === 'string') buf = await fetchBufferWithHeaders(videoData, { Referer: 'https://www.facebook.com/' }, 120000, prog, totalEst);
  else if (videoData?.url) buf = await fetchBufferWithHeaders(videoData.url, { Referer: 'https://www.facebook.com/' }, 120000, prog, totalEst);
  else if (videoData?.data) buf = Buffer.from(videoData.data);

  if (!buf || buf.length < 100) throw new Error('Invalid Facebook video buffer');
  return { buffer: buf, title: 'Facebook Video' };
}

async function downloadTwitter(url, onProgress = null, expectedTotalBytes = null) {
  const totalEst = expectedTotalBytes || estimateSizeBytesForQuality('720p', 75);
  const prog = (p, loaded, total) => {
    if (onProgress) {
      const effTotal = total > 10000 ? total : totalEst;
      const effLoaded = loaded > 0 ? loaded : Math.round((p / 100) * effTotal);
      onProgress(Math.min(88, 20 + Math.round(p * 0.68)), 'Downloading Twitter/X', effLoaded, effTotal);
    }
  };

  try {
    const data = await knightDownload('/api/download/twitter', { url }, { timeout: 90000 });
    const buf = await fetchBufferWithHeaders(data.download, { Referer: 'https://x.com/' }, 90000, prog, totalEst);
    if (buf && buf.length > 100) {
      return { type: 'video', buffer: buf, quality: data.raw?.quality || 'best' };
    }
  } catch {}

  try {
    const { data } = await axios.get('https://eliteprotech-apis.zone.id/x', { params: { url }, timeout: 30000, headers: AXIOS_DEFAULTS.headers });
    if (data?.status === 'success') {
      const vids = (data.videos || []).filter((v) => /^https?:\/\//i.test(v?.url || ''));
      if (vids.length) {
        const buf = await fetchBufferWithHeaders(vids[0].url, { Referer: 'https://x.com/' }, 90000, prog, totalEst);
        return { type: 'video', buffer: buf, quality: vids[0].quality || 'best' };
      }
      if (data.thumbnail && /^https?:\/\//i.test(data.thumbnail)) {
        const buf = await fetchBufferWithHeaders(data.thumbnail, { Referer: 'https://x.com/' }, 45000, prog, totalEst);
        return { type: 'image', buffer: buf };
      }
      if (data.mp3?.url && /^https?:\/\//i.test(data.mp3.url)) {
        const buf = await fetchBufferWithHeaders(data.mp3.url, { Referer: 'https://x.com/' }, 60000, prog, totalEst);
        return { type: 'audio', buffer: buf };
      }
    }
  } catch {}

  const { data } = await axios.get('https://api.princetechn.com/api/download/twitter', {
    params: { apikey: PRINCE_KEY, url },
    timeout: 30000,
    headers: AXIOS_DEFAULTS.headers,
  });
  const res = data?.result || {};
  const vids = (res.videoUrls || []).filter((v) => /^https?:\/\//i.test(v?.url || ''));
  if (vids.length) {
    const buf = await fetchBufferWithHeaders(vids[0].url, { Referer: 'https://x.com/' }, 90000, prog, totalEst);
    return { type: 'video', buffer: buf, quality: vids[0].quality || 'best' };
  }
  if (res.thumbnail && /^https?:\/\//i.test(res.thumbnail)) {
    const buf = await fetchBufferWithHeaders(res.thumbnail, { Referer: 'https://x.com/' }, 45000, prog, totalEst);
    return { type: 'image', buffer: buf };
  }
  throw new Error('No downloadable media found for this Twitter/X link.');
}

async function downloadPinterest(url, onProgress = null, expectedTotalBytes = null) {
  const totalEst = expectedTotalBytes || estimateSizeBytesForQuality('720p', 60);
  const { data } = await axios.get(`https://api.nexray.web.id/downloader/pinterest?url=${encodeURIComponent(url)}`, {
    timeout: 30000,
    headers: AXIOS_DEFAULTS.headers,
  });
  if (!data?.status || !data?.result) throw new Error('Invalid Pinterest API response.');
  const pin = data.result;
  const isVideo = Boolean(pin.video);
  const mediaUrl = pin.video || pin.image || pin.url;
  if (!mediaUrl) throw new Error('No media URL found in Pinterest pin.');
  const buf = await fetchBufferWithHeaders(mediaUrl, { Referer: 'https://www.pinterest.com/' }, 120000, (p, loaded, total) => {
    if (onProgress) {
      const effTotal = total > 10000 ? total : totalEst;
      const effLoaded = loaded > 0 ? loaded : Math.round((p / 100) * effTotal);
      onProgress(Math.min(88, 20 + Math.round(p * 0.68)), 'Downloading Pinterest', effLoaded, effTotal);
    }
  }, totalEst);
  if (!buf || buf.length < 100) throw new Error('Downloaded Pinterest media is empty.');
  return {
    isVideo,
    buffer: buf,
    title: pin.title || 'Pinterest Pin',
    author: pin.author || 'Unknown',
  };
}

async function executeResolvedDownload(sock, store, replyJid, mek, analysis, selectedQuality, existingMsg = null) {
  const qNorm = String(selectedQuality || '720p').toLowerCase();
  const isAudioOnly = qNorm === 'audio' || qNorm === 'mp3';
  const qualityLabel = isAudioOnly ? 'Audio Only (MP3)' : qNorm.toUpperCase();
  const matchedOption = Array.isArray(analysis?.options)
    ? analysis.options.find((o) => o.key === qNorm || (isAudioOnly && o.key === 'audio'))
    : null;
  const expectedTotalBytes = matchedOption?.sizeBytes || estimateSizeBytesForQuality(isAudioOnly ? 'audio' : qNorm, analysis?.seconds || 180);

  const tracker = createLiveProgressTracker(sock, store, replyJid, mek, analysis.title, qualityLabel, expectedTotalBytes, existingMsg);

  await tracker.start();

  try {
    if (analysis.platform === 'youtube') {
      if (isAudioOnly) {
        const res = await downloadYouTubeAudio(analysis.url, tracker.update, expectedTotalBytes);
        await tracker.complete(res.buffer.length);
        await sock.sendMessage(replyJid, {
          audio: res.buffer,
          mimetype: 'audio/mpeg',
          fileName: res.fileName,
          ptt: false,
        }, { quoted: mek });
        return;
      }

      const res = await downloadYouTubeVideo(analysis.url, qNorm, tracker.update, expectedTotalBytes);
      await tracker.complete(res.buffer.length);
      const caption =
        "╔══════════════════════╗\n" +
        "   🎬 *YOUTUBE VIDEO* 🎬\n" +
        "╚══════════════════════╝\n" +
        "◈ *Title:* " + res.title + "\n" +
        "◈ *Quality:* " + res.quality.toUpperCase() + "\n" +
        "◈ *Duration:* " + res.timestamp + "\n" +
        "────────────────────────\n" +
        "⚡ *VEXA-MD v1.5.0*";
      await sock.sendMessage(replyJid, {
        video: res.buffer,
        mimetype: 'video/mp4',
        fileName: res.fileName,
        caption,
      }, { quoted: mek });
      return;
    }

    if (analysis.platform === 'tiktok') {
      const res = await downloadTikTok(analysis.url, tracker.update, expectedTotalBytes);
      if (isAudioOnly) {
        await tracker.update(91, 'Extracting MP3 audio', Math.round(0.91 * res.buffer.length));
        const mp3Buf = await convertBufferToMp3(res.buffer, 'mp4');
        await tracker.complete(mp3Buf.length);
        await sock.sendMessage(replyJid, {
          audio: mp3Buf,
          mimetype: 'audio/mpeg',
          fileName: 'tiktok_audio.mp3',
          ptt: false,
        }, { quoted: mek });
        return;
      }
      let finalBuf = res.buffer;
      if (['144p', '240p', '360p', '480p'].includes(qNorm)) {
        await tracker.update(91, `Formatting ${qNorm}`, Math.round(0.91 * res.buffer.length));
        finalBuf = await transcodeVideoResolution(res.buffer, qNorm);
      }
      await tracker.complete(finalBuf.length);
      const caption =
        "╔══════════════════════╗\n" +
        "   🎵 *TIKTOK VIDEO* 🎵\n" +
        "╚══════════════════════╝\n" +
        "◈ *Title:* " + res.title + "\n" +
        "◈ *Quality:* " + qNorm.toUpperCase() + "\n" +
        "────────────────────────\n" +
        "⚡ *VEXA-MD v1.5.0*";
      await sock.sendMessage(replyJid, { video: finalBuf, mimetype: 'video/mp4', caption }, { quoted: mek });
      return;
    }

    if (analysis.platform === 'instagram') {
      const items = await downloadInstagram(analysis.url, tracker.update, expectedTotalBytes);
      if (isAudioOnly) {
        const vidItem = items.find((i) => i.isVideo);
        if (!vidItem) throw new Error('This Instagram post has no video track for audio extraction.');
        await tracker.update(91, 'Extracting MP3 audio', Math.round(0.91 * vidItem.buffer.length));
        const mp3Buf = await convertBufferToMp3(vidItem.buffer, 'mp4');
        await tracker.complete(mp3Buf.length);
        await sock.sendMessage(replyJid, {
          audio: mp3Buf,
          mimetype: 'audio/mpeg',
          fileName: 'instagram_audio.mp3',
          ptt: false,
        }, { quoted: mek });
        return;
      }
      const totalBytesSent = items.reduce((acc, it) => acc + (it.buffer?.length || 0), 0);
      await tracker.complete(totalBytesSent);
      const caption =
        "╔══════════════════════╗\n" +
        "  📸 *INSTAGRAM VAULT* 📸\n" +
        "╚══════════════════════╝\n" +
        "◈ *Quality:* " + qNorm.toUpperCase() + "\n" +
        "────────────────────────\n" +
        "⚡ *VEXA-MD v1.5.0*";
      for (const item of items) {
        if (item.isVideo) {
          let vBuf = item.buffer;
          if (['144p', '240p', '360p', '480p'].includes(qNorm)) {
            vBuf = await transcodeVideoResolution(item.buffer, qNorm);
          }
          await sock.sendMessage(replyJid, { video: vBuf, mimetype: 'video/mp4', caption }, { quoted: mek });
        } else {
          await sock.sendMessage(replyJid, { image: item.buffer, caption }, { quoted: mek });
        }
      }
      return;
    }

    if (analysis.platform === 'facebook') {
      const res = await downloadFacebook(analysis.url, tracker.update, expectedTotalBytes);
      if (isAudioOnly) {
        await tracker.update(91, 'Extracting MP3 audio', Math.round(0.91 * res.buffer.length));
        const mp3Buf = await convertBufferToMp3(res.buffer, 'mp4');
        await tracker.complete(mp3Buf.length);
        await sock.sendMessage(replyJid, {
          audio: mp3Buf,
          mimetype: 'audio/mpeg',
          fileName: 'facebook_audio.mp3',
          ptt: false,
        }, { quoted: mek });
        return;
      }
      let finalBuf = res.buffer;
      if (['144p', '240p', '360p', '480p'].includes(qNorm)) {
        await tracker.update(91, `Formatting ${qNorm}`, Math.round(0.91 * res.buffer.length));
        finalBuf = await transcodeVideoResolution(res.buffer, qNorm);
      }
      await tracker.complete(finalBuf.length);
      const caption =
        "╔══════════════════════╗\n" +
        "   📘 *FACEBOOK VIDEO* 📘\n" +
        "╚══════════════════════╝\n" +
        "◈ *Title:* " + res.title + "\n" +
        "◈ *Quality:* " + qNorm.toUpperCase() + "\n" +
        "────────────────────────\n" +
        "⚡ *VEXA-MD v1.5.0*";
      await sock.sendMessage(replyJid, { video: finalBuf, mimetype: 'video/mp4', caption }, { quoted: mek });
      return;
    }

    if (analysis.platform === 'twitter') {
      const res = await downloadTwitter(analysis.url, tracker.update, expectedTotalBytes);
      if (isAudioOnly) {
        if (res.type === 'audio') {
          await tracker.complete(res.buffer.length);
          await sock.sendMessage(replyJid, { audio: res.buffer, mimetype: 'audio/mpeg', ptt: false }, { quoted: mek });
          return;
        }
        if (res.type === 'video') {
          await tracker.update(91, 'Extracting MP3 audio', Math.round(0.91 * res.buffer.length));
          const mp3Buf = await convertBufferToMp3(res.buffer, 'mp4');
          await tracker.complete(mp3Buf.length);
          await sock.sendMessage(replyJid, { audio: mp3Buf, mimetype: 'audio/mpeg', fileName: 'twitter_audio.mp3', ptt: false }, { quoted: mek });
          return;
        }
        throw new Error('This Twitter/X post only contains an image.');
      }
      await tracker.complete(res.buffer.length);
      const caption =
        "╔══════════════════════╗\n" +
        "   🐦 *TWITTER / X MEDIA* 🐦\n" +
        "╚══════════════════════╝\n" +
        "◈ *Quality:* " + qNorm.toUpperCase() + "\n" +
        "────────────────────────\n" +
        "⚡ *VEXA-MD v1.5.0*";
      if (res.type === 'video') {
        let vBuf = res.buffer;
        if (['144p', '240p', '360p', '480p'].includes(qNorm)) {
          vBuf = await transcodeVideoResolution(res.buffer, qNorm);
        }
        await sock.sendMessage(replyJid, { video: vBuf, mimetype: 'video/mp4', caption }, { quoted: mek });
      } else if (res.type === 'image') {
        await sock.sendMessage(replyJid, { image: res.buffer, caption }, { quoted: mek });
      } else if (res.type === 'audio') {
        await sock.sendMessage(replyJid, { audio: res.buffer, mimetype: 'audio/mpeg', ptt: false }, { quoted: mek });
      }
      return;
    }

    if (analysis.platform === 'pinterest') {
      const res = await downloadPinterest(analysis.url, tracker.update, expectedTotalBytes);
      if (isAudioOnly) {
        if (!res.isVideo) throw new Error('This Pinterest pin is an image, not a video.');
        await tracker.update(91, 'Extracting MP3 audio', Math.round(0.91 * res.buffer.length));
        const mp3Buf = await convertBufferToMp3(res.buffer, 'mp4');
        await tracker.complete(mp3Buf.length);
        await sock.sendMessage(replyJid, { audio: mp3Buf, mimetype: 'audio/mpeg', fileName: 'pinterest_audio.mp3', ptt: false }, { quoted: mek });
        return;
      }
      await tracker.complete(res.buffer.length);
      const caption =
        "╔══════════════════════╗\n" +
        "   📌 *PINTEREST VAULT* 📌\n" +
        "╚══════════════════════╝\n" +
        "◈ *Title:* " + res.title + "\n" +
        "◈ *Author:* " + res.author + "\n" +
        "────────────────────────\n" +
        "⚡ *VEXA-MD v1.5.0*";
      if (res.isVideo) {
        let vBuf = res.buffer;
        if (['144p', '240p', '360p', '480p'].includes(qNorm)) {
          vBuf = await transcodeVideoResolution(res.buffer, qNorm);
        }
        await sock.sendMessage(replyJid, { video: vBuf, caption }, { quoted: mek });
      } else {
        await sock.sendMessage(replyJid, { image: res.buffer, caption }, { quoted: mek });
      }
      return;
    }

    throw new Error('Unsupported platform link.');
  } catch (err) {
    await tracker.fail(err.message);
  }
}


async function downloadMediafire(pageUrl) {
  const cleanHtml = (value) => String(value || '')
    .replace(/&amp;/gi, '&').replace(/&#x2f;/gi, '/')
    .replace(/&#47;/gi, '/').replace(/&quot;/gi, '"').replace(/&#39;/g, "'");

  let page;
  try {
    page = await axios.get(pageUrl, {
      timeout: 35000, maxRedirects: 8,
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1'
      }
    });
  } catch (err) {
    if (err.response?.status === 404) {
      throw new Error('MediaFire says this file page was not found (404). Check that the share link is correct and the file is still available.');
    }
    throw new Error(`Could not open the MediaFire page: ${err.message}`);
  }

  const html = cleanHtml(page.data);
  const candidates = [];
  const addCandidate = (value) => {
    if (!value) return;
    let url = cleanHtml(value).trim().replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
    try {
      url = new URL(url, pageUrl).href;
      const parsed = new URL(url);
      if (/^https?:$/.test(parsed.protocol) && /(^|\.)mediafire\.com$/i.test(parsed.hostname) && /^download/i.test(parsed.hostname)) {
        if (!candidates.includes(url)) candidates.push(url);
      }
    } catch {}
  };

  // Current MediaFire pages expose the download link on this anchor.
  const downloadAnchor = html.match(/<a\b(?=[^>]*\bid=["']downloadButton["'])([^>]+)>/i)?.[1]
    || html.match(/<a\b(?=[^>]*aria-label=["']Download file["'])([^>]+)>/i)?.[1];
  if (downloadAnchor) {
    addCandidate(downloadAnchor.match(/\bhref=["']([^"']+)["']/i)?.[1]);
    const scrambled = downloadAnchor.match(/\bdata-scrambled-url=["']([^"']+)["']/i)?.[1];
    if (scrambled) {
      try { addCandidate(Buffer.from(scrambled, 'base64').toString('utf8')); } catch {}
    }
  }

  // Keep support for encoded links, legacy HTML, and links embedded in scripts.
  for (const match of html.matchAll(/data-scrambled-url=["']([^"']+)["']/gi)) {
    try { addCandidate(Buffer.from(match[1], 'base64').toString('utf8')); } catch {}
  }
  for (const match of html.matchAll(/(?:href|content)=["']((?:https?:)?\/\/download[^"']+)["']/gi)) addCandidate(match[1]);
  for (const match of html.matchAll(/((?:https?:)?\/\/download[\w.-]*\.mediafire\.com\/[^\s"'<>]+?)(?:["'<>\s]|&amp;)/gi)) addCandidate(match[1]);
  for (const match of html.matchAll(/window\.location(?:\.href)?\s*=\s*["']([^"']+)["']/gi)) addCandidate(match[1]);

  if (!candidates.length) {
    if (/captcha|robot check|verify you are human/i.test(html)) {
      throw new Error('MediaFire is showing a CAPTCHA or bot check. This link cannot be resolved automatically right now.');
    }
    if (/file has been deleted|file you requested has been deleted|file is no longer available/i.test(html)) {
      throw new Error('This MediaFire file has been deleted or is no longer available.');
    }
    throw new Error('Could not find MediaFire’s download link. The file may be private, removed, or protected by a CAPTCHA.');
  }

  let lastError;
  for (const downloadUrl of candidates) {
    try {
      const response = await axios.get(downloadUrl, {
        responseType: 'arraybuffer', timeout: 120000, maxRedirects: 8,
        maxContentLength: 100 * 1024 * 1024,
        headers: { 'User-Agent': UA, Accept: '*/*', Referer: pageUrl }
      });
      const buffer = Buffer.from(response.data || []);
      const contentType = response.headers?.['content-type'] || 'application/octet-stream';
      const disposition = response.headers?.['content-disposition'] || '';
      const nameMatch = disposition.match(/filename\*=UTF-8''([^;]+)|filename=["']?([^;"'\r\n]+)/i);
      let fileName = nameMatch ? decodeURIComponent(nameMatch[1] || nameMatch[2]).trim() : '';
      if (!fileName) {
        try { fileName = decodeURIComponent(new URL(downloadUrl).pathname.split('/').pop() || 'mediafire-download'); }
        catch { fileName = 'mediafire-download'; }
      }
      fileName = fileName.replace(/[\/\\]/g, '_').slice(0, 180) || 'mediafire-download';
      const preview = buffer.subarray(0, 300).toString('utf8').toLowerCase();
      if (!buffer.length || /text\/html/i.test(contentType) || /<!doctype html|<html|captcha|file not found/.test(preview)) {
        throw new Error('MediaFire returned an error page instead of the file.');
      }
      return { buffer, fileName, mimetype: contentType };
    } catch (err) {
      lastError = err;
    }
  }

  if (lastError?.response?.status === 404) {
    throw new Error('MediaFire generated a download URL that returned 404. The file may have expired, been removed, or be temporarily unavailable. Please retry with the original share link.');
  }
  throw new Error(`MediaFire could not deliver this file: ${lastError?.message || 'unknown download error'}`);
}

async function fetchSongLyrics(query) {
  try {
    const res = await axios.get(`https://api.vreden.my.id/api/lyrics?query=${encodeURIComponent(query)}`, { timeout: 25000 });
    if (res?.data?.result?.lyrics) {
      return {
        title: res.data.result.title || query,
        artist: res.data.result.artist || 'Unknown',
        lyrics: res.data.result.lyrics,
        thumbnail: res.data.result.thumbnail || null,
      };
    }
  } catch {}

  const res2 = await axios.get(`https://api.siputzx.my.id/api/s/lyrics?query=${encodeURIComponent(query)}`, { timeout: 25000 });
  if (res2?.data?.status && res2?.data?.data?.lyrics) {
    return {
      title: res2.data.data.title || query,
      artist: res2.data.data.artist || 'Unknown',
      lyrics: res2.data.data.lyrics,
      thumbnail: res2.data.data.image || null,
    };
  }
  throw new Error('Could not find lyrics for this song.');
}

module.exports = {
  extractUrl,
  detectPlatform,
  parseQualityArgument,
  formatMb,
  createLiveProgressTracker,
  analyzeDownloadTarget,
  buildQualityMenuCard,
  searchTop10YouTube,
  buildSongResultsCard,
  buildVideoResultsCard,
  buildSongMediaAnalysis,
  executeResolvedDownload,
  downloadYouTubeAudio,
  downloadYouTubeVideo,
  downloadTikTok,
  downloadInstagram,
  downloadFacebook,
  downloadTwitter,
  downloadPinterest,
  fetchSongLyrics,
  downloadMediafire,
};
