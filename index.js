const { Boom } = require('@hapi/boom');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { execFile } = require('child_process');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');
const downloader = require('./utils/downloader');

// ==========================================
// CONFIGURATION (v1.5.5)
// ==========================================
let OWNER_NUMBER = "27786947901"; // Primary Owner Number (no + or spaces)
const owners = [OWNER_NUMBER];
let botMode = "private"; // Automatically set to "private" on connect
let antiDeleteStatus = true;

const os = require('os');
const pendingSessions = new Map();
const pendingDownloads = new Map();
const pendingSongSearches = new Map();
const expiredSearchMsgIds = new Set();
const activeSubBots = new Map(); // Track active connected sub-bot sockets: targetNum -> sock
const reconnectingSubBots = new Set(); // Prevent duplicate parallel reconnect loops per sub-bot
const activeSessionStores = new Set(); // Track active stores for 24-hour cache cleanup without touching auth/sessions
let activeMainSock = null;

const silentLogger = pino({ level: 'silent' });

// Suppress raw libsignal Buffer/SessionEntry dumps & noisy closed-session chatter from stdout/stderr
const _origConsoleLog = console.log.bind(console);
const _origConsoleError = console.error.bind(console);
const _origConsoleWarn = console.warn.bind(console);
function isNoisySignalConsoleDump(args) {
    if (!args || args.length === 0) return false;
    const first = args[0];
    if (typeof first === 'string') {
        if (
            first.includes('Decrypted message with closed session') ||
            first.includes('Closing stale open session') ||
            first.includes('Closing open session in favor of incoming prekey bundle') ||
            first.includes('Closing session:') ||
            first.includes('remoteIdentityKey:') ||
            first.includes('SessionEntry {')
        ) {
            return true;
        }
    }
    if (first && typeof first === 'object' && ('_chains' in first || 'remoteIdentityKey' in first || 'registrationId' in first)) {
        return true;
    }
    return false;
}
console.log = (...args) => { if (!isNoisySignalConsoleDump(args)) _origConsoleLog(...args); };
console.error = (...args) => { if (!isNoisySignalConsoleDump(args)) _origConsoleError(...args); };
console.warn = (...args) => { if (!isNoisySignalConsoleDump(args)) _origConsoleWarn(...args); };

// Memory watchdog for 300 MiB KataBump container: auto-trim in-memory media caches if RSS exceeds 210 MB
setInterval(() => {
    try {
        const rssMb = process.memoryUsage().rss / (1024 * 1024);
        if (rssMb > 210) {
            for (const st of activeSessionStores) {
                if (typeof st.trimHeavyCaches === 'function') st.trimHeavyCaches();
            }
            if (global.gc) global.gc();
        }
    } catch {}
}, 45 * 1000);
const VV_TRIGGER_EMOJIS = ['👁️', '👁', '💜', '🤍'];
const VV_DISK_CACHE_DIR = './vv_cache';
const CACHE_CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000; // Every 24 hours
const PYTHON_BRIDGE_PATH = path.join(__dirname, 'vv_crypto_bridge.py');

if (!fs.existsSync(VV_DISK_CACHE_DIR)) {
    fs.mkdirSync(VV_DISK_CACHE_DIR, { recursive: true });
}

const MEDIA_TYPE_MAP = {
    imageMessage: 'image',
    videoMessage: 'video',
    ptvMessage: 'video',
    audioMessage: 'audio'
};

const ALL_DOWNLOADABLE_MEDIA_MAP = {
    imageMessage: 'image',
    videoMessage: 'video',
    ptvMessage: 'video',
    audioMessage: 'audio',
    stickerMessage: 'sticker',
    documentMessage: 'document'
};

const HKDF_INFO_MAP = {
    image: 'WhatsApp Image Keys',
    video: 'WhatsApp Video Keys',
    ptv: 'WhatsApp Video Keys',
    audio: 'WhatsApp Audio Keys',
    document: 'WhatsApp Document Keys',
    sticker: 'WhatsApp Sticker Keys'
};

function clearVvDiskCacheFiles() {
    try {
        if (!fs.existsSync(VV_DISK_CACHE_DIR)) {
            fs.mkdirSync(VV_DISK_CACHE_DIR, { recursive: true });
            return 0;
        }
        let removed = 0;
        const entries = fs.readdirSync(VV_DISK_CACHE_DIR);
        for (const entry of entries) {
            const fullPath = path.join(VV_DISK_CACHE_DIR, entry);
            try {
                fs.rmSync(fullPath, { recursive: true, force: true });
                removed++;
            } catch {}
        }
        return removed;
    } catch {
        return 0;
    }
}

function run24hCacheCleanup() {
    let memCleared = 0;
    for (const st of activeSessionStores) {
        if (typeof st.clearCachesOnly === 'function') {
            memCleared += st.clearCachesOnly();
        }
    }
    const diskRemoved = clearVvDiskCacheFiles();
    console.log("[CACHE-24H:v1.5.5] Auto-cleaned caches every 24h (" + memCleared + " memory entries, " + diskRemoved + " disk cache items). Active sessions untouched.");
}

function clearTempMediaDirs() {
    let removedFiles = 0;
    const tempDirs = [
        path.join(os.tmpdir(), 'ikhlaq_dl_temp'),
        path.join(__dirname, 'temp'),
        path.join(__dirname, 'tmp'),
        path.join(__dirname, 'cache')
    ];
    for (const dir of tempDirs) {
        try {
            if (!fs.existsSync(dir)) continue;
            const entries = fs.readdirSync(dir);
            for (const entry of entries) {
                if (entry === 'auth_info_baileys' || entry === 'sessions') continue;
                try {
                    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
                    removedFiles++;
                } catch {}
            }
        } catch {}
    }
    return removedFiles;
}

function clearAllMediaCachesManual() {
    let memCleared = 0;
    for (const st of activeSessionStores) {
        if (typeof st.clearCachesOnly === 'function') {
            memCleared += st.clearCachesOnly();
        }
    }
    pendingDownloads.clear();
    pendingSongSearches.clear();
    const vvDiskRemoved = clearVvDiskCacheFiles();
    const tempRemoved = clearTempMediaDirs();
    return { memCleared, vvDiskRemoved, tempRemoved };
}

function formatBytesHuman(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + ' MB';
    return (b / 1024).toFixed(1) + ' KB';
}

function getFolderSizeBytes(targetPath) {
    let total = 0;
    try {
        if (!fs.existsSync(targetPath)) return 0;
        const stat = fs.statSync(targetPath);
        if (stat.isFile()) return stat.size;
        if (stat.isDirectory()) {
            for (const item of fs.readdirSync(targetPath)) {
                total += getFolderSizeBytes(path.join(targetPath, item));
            }
        }
    } catch {}
    return total;
}

function getSystemStatsSnapshot() {
    const totalRam = os.totalmem() || 1;
    const procRss = process.memoryUsage().rss || 0;
    const freeSysRam = os.freemem() || 0;
    const usedSysRam = Math.max(procRss, totalRam - freeSysRam);
    const ramPct = Math.min(100, Math.max(0, ((usedSysRam / totalRam) * 100))).toFixed(1);

    let totalRom = 0;
    let usedRom = 0;
    try {
        if (typeof fs.statfsSync === 'function') {
            const stfs = fs.statfsSync(__dirname);
            if (stfs && stfs.blocks && stfs.bsize) {
                totalRom = Number(stfs.blocks) * Number(stfs.bsize);
                const availRom = Number(stfs.bavail || stfs.bfree || 0) * Number(stfs.bsize);
                usedRom = Math.max(0, totalRom - availRom);
            }
        }
    } catch {}
    if (!totalRom) {
        totalRom = 716 * 1024 * 1024;
        usedRom = getFolderSizeBytes(__dirname);
    }
    const romPct = totalRom > 0 ? Math.min(100, Math.max(0, ((usedRom / totalRom) * 100))).toFixed(1) : '0.0';

    const cpus = os.cpus() || [];
    const cpuCount = cpus.length || 1;
    const load1 = (os.loadavg && os.loadavg()[0]) ? os.loadavg()[0] : 0;
    const cpuPct = Math.min(100, Math.max(0.1, ((load1 / cpuCount) * 100) || (procRss / totalRam) * 25)).toFixed(1);
    const cpuModel = (cpus[0]?.model || 'Server CPU').trim().slice(0, 32);
    const totalUptimeSec = Math.floor(process.uptime());
    const uptimeDays = Math.floor(totalUptimeSec / 86400);
    const uptimeHours = Math.floor((totalUptimeSec % 86400) / 3600);
    const uptimeMins = Math.floor((totalUptimeSec % 3600) / 60);
    const uptimeSecs = totalUptimeSec % 60;
    const uptimeDisplay = uptimeDays > 0
        ? `${uptimeDays} day${uptimeDays === 1 ? '' : 's'} ${String(uptimeHours).padStart(2, '0')} hours ${String(uptimeMins).padStart(2, '0')} minutes ${String(uptimeSecs).padStart(2, '0')} seconds`
        : `${uptimeHours} hours ${String(uptimeMins).padStart(2, '0')} minutes ${String(uptimeSecs).padStart(2, '0')} seconds`;

    return {
        totalRamStr: formatBytesHuman(totalRam),
        usedRamStr: formatBytesHuman(usedSysRam),
        procRssStr: formatBytesHuman(procRss),
        ramPct,
        totalRomStr: formatBytesHuman(totalRom),
        usedRomStr: formatBytesHuman(usedRom),
        romPct,
        cpuPct,
        cpuCount,
        cpuModel,
        uptimeStr: uptimeDisplay
    };
}

const SEARCH_TTL_MS = 45 * 1000;

function startCountdown30s(sock, store, chatJid, sentMsg, mapRef, mapKey, renderFn) {
    if (!sentMsg || !mapRef || !mapKey) return;
    const msgKey = sentMsg.key || sentMsg;
    if (!msgKey || !msgKey.id) return;
    const initialEntry = mapRef.get(mapKey);
    if (!initialEntry) return;
    const createdAt = initialEntry.createdAt;
    let remaining = 45;

    const interval = setInterval(async () => {
        remaining -= 3;
        const entry = mapRef.get(mapKey);
        if (!entry || entry.createdAt !== createdAt) {
            clearInterval(interval);
            return;
        }
        if (remaining <= 0) {
            clearInterval(interval);
            if (msgKey?.id) {
                expiredSearchMsgIds.add(msgKey.id);
                if (expiredSearchMsgIds.size > 1000) {
                    const oldest = expiredSearchMsgIds.values().next().value;
                    expiredSearchMsgIds.delete(oldest);
                }
            }
            mapRef.delete(mapKey);
            try {
                const expiredText = renderFn(0);
                const edited = await sock.sendMessage(chatJid, { text: expiredText, edit: msgKey });
                if (edited && store) store.saveOutgoing(edited);
            } catch {}
            return;
        }
        try {
            const tickedText = renderFn(remaining);
            const edited = await sock.sendMessage(chatJid, { text: tickedText, edit: msgKey });
            if (edited && store) store.saveOutgoing(edited);
        } catch {}
    }, 3000);

    if (initialEntry.countdownTimer) clearInterval(initialEntry.countdownTimer);
    initialEntry.countdownTimer = interval;
}

setInterval(run24hCacheCleanup, CACHE_CLEANUP_INTERVAL_MS);

function normalizeEmoji(emoji) {
    if (!emoji || typeof emoji !== 'string') return '';
    return emoji.replace(/\uFE0F/g, '').trim();
}

function isVvTriggerEmoji(emoji) {
    const norm = normalizeEmoji(emoji);
    if (!norm) return false;
    return VV_TRIGGER_EMOJIS.some(e => normalizeEmoji(e) === norm);
}

function fetchBufferFromUrl(mediaUrl) {
    return new Promise((resolve, reject) => {
        const req = https.get(mediaUrl, {
            headers: {
                'Origin': 'https://web.whatsapp.com',
                'Referer': 'https://web.whatsapp.com/',
                'User-Agent': 'WhatsApp/2.2412.54 Mozilla/5.0'
            },
            timeout: 12000
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                return resolve(fetchBufferFromUrl(res.headers.location));
            }
            if (res.statusCode !== 200) {
                return reject(new Error("WhatsApp CDN HTTP " + res.statusCode));
            }
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });
        req.setTimeout(12000, () => req.destroy(new Error('WhatsApp CDN timeout')));
        req.on('error', reject);
    });
}

function toMediaKeyBuffer(mediaKey) {
    if (!mediaKey) return null;
    if (Buffer.isBuffer(mediaKey)) return mediaKey.length > 0 ? mediaKey : null;
    if (ArrayBuffer.isView(mediaKey)) {
        const b = Buffer.from(mediaKey.buffer, mediaKey.byteOffset, mediaKey.byteLength);
        return b.length > 0 ? b : null;
    }
    if (mediaKey instanceof ArrayBuffer) {
        const b = Buffer.from(mediaKey);
        return b.length > 0 ? b : null;
    }
    if (typeof mediaKey === 'string') {
        const cleaned = mediaKey.trim();
        if (!cleaned) return null;
        try {
            const buf = Buffer.from(cleaned, 'base64');
            if (buf.length > 0) return buf;
        } catch {}
        if (/^[0-9a-fA-F]{64}$/.test(cleaned)) {
            return Buffer.from(cleaned, 'hex');
        }
    }
    if (typeof mediaKey === 'object') {
        if (Array.isArray(mediaKey.data)) {
            const buf = Buffer.from(mediaKey.data);
            return buf.length > 0 ? buf : null;
        }
        const numKeys = Object.keys(mediaKey)
            .filter(k => /^\d+$/.test(k))
            .sort((a, b) => Number(a) - Number(b));
        if (numKeys.length > 0) {
            const bytes = numKeys.map(k => Number(mediaKey[k]) & 0xff);
            const buf = Buffer.from(bytes);
            if (buf.length > 0) return buf;
        }
        const vals = Object.values(mediaKey).filter(v => typeof v === 'number');
        if (vals.length > 0) return Buffer.from(vals);
    }
    return null;
}

function isValidDecryptedMediaBuffer(buf, mediaKind, mediaObj) {
    if (!buf || !Buffer.isBuffer(buf) || buf.length < 32) return false;

    const headText = buf.subarray(0, Math.min(64, buf.length)).toString('utf8').trimStart();
    if (headText.startsWith('<!DOCTYPE') || headText.startsWith('<html') || headText.startsWith('<?xml') || headText.startsWith('{"error"')) {
        return false;
    }

    const expectedSha256 = toMediaKeyBuffer(mediaObj?.fileSha256);
    if (expectedSha256 && expectedSha256.length === 32) {
        const actualSha256 = crypto.createHash('sha256').update(buf).digest();
        if (!actualSha256.equals(expectedSha256)) {
            return false;
        }
        return true;
    }

    if (mediaKind === 'image') {
        const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
        const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
        const isWebp = buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
        const isGif = buf.subarray(0, 4).toString('ascii') === 'GIF8';
        return isJpeg || isPng || isWebp || isGif;
    }

    if (mediaKind === 'video' || mediaKind === 'ptv') {
        const hasFtyp = buf.length > 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
        const isWebm = buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3;
        return hasFtyp || isWebm;
    }

    if (mediaKind === 'audio') {
        const isOgg = buf.subarray(0, 4).toString('ascii') === 'OggS';
        const hasFtyp = buf.length > 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
        const isId3 = buf.subarray(0, 3).toString('ascii') === 'ID3';
        const isMp3Sync = buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0;
        const isRiff = buf.subarray(0, 4).toString('ascii') === 'RIFF';
        const isAmr = buf.subarray(0, 5).toString('ascii') === '#!AMR';
        return isOgg || hasFtyp || isId3 || isMp3Sync || isRiff || isAmr;
    }

    return true;
}

function unwrapNestedMessage(rawMsg) {
    if (!rawMsg || typeof rawMsg !== 'object') return rawMsg;
    let current = rawMsg;
    for (let i = 0; i < 10; i++) {
        if (!current || typeof current !== 'object') break;
        const next =
            current.ephemeralMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message ||
            current.viewOnceMessageV2Extension?.message ||
            current.documentWithCaptionMessage?.message ||
            current.editedMessage?.message ||
            current.deviceSentMessage?.message ||
            current.associatedChildMessage?.message;
        if (next && typeof next === 'object') {
            current = next;
        } else {
            break;
        }
    }
    return current;
}

function extractTextFromMessage(rawMsg) {
    if (!rawMsg) return '';
    if (typeof rawMsg === 'string') return rawMsg.trim();
    const unwrapped = unwrapNestedMessage(rawMsg);
    if (!unwrapped || typeof unwrapped !== 'object') return '';
    const candidates = [
        unwrapped.conversation,
        unwrapped.extendedTextMessage?.text,
        unwrapped.imageMessage?.caption,
        unwrapped.videoMessage?.caption,
        unwrapped.ptvMessage?.caption,
        unwrapped.documentMessage?.caption,
        unwrapped.buttonsResponseMessage?.selectedDisplayText,
        unwrapped.listResponseMessage?.title,
        unwrapped.templateButtonReplyMessage?.selectedDisplayText,
        unwrapped.interactiveResponseMessage?.body?.text,
        rawMsg.conversation,
        rawMsg.extendedTextMessage?.text,
        rawMsg.imageMessage?.caption,
        rawMsg.videoMessage?.caption,
        rawMsg.documentMessage?.caption
    ];
    for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) return c.trim();
    }
    return '';
}

function findAnyMediaInMessage(rawMsg) {
    const unwrapped = unwrapNestedMessage(rawMsg);
    if (!unwrapped || typeof unwrapped !== 'object') return null;

    for (const typeKey of Object.keys(ALL_DOWNLOADABLE_MEDIA_MAP)) {
        if (unwrapped[typeKey] && typeof unwrapped[typeKey] === 'object') {
            return {
                typeKey,
                mediaKind: ALL_DOWNLOADABLE_MEDIA_MAP[typeKey],
                mediaObj: unwrapped[typeKey],
                unwrapped
            };
        }
    }

    const visited = new Set();
    function walk(node, depth) {
        if (!node || typeof node !== 'object' || depth > 12 || visited.has(node)) return null;
        visited.add(node);
        for (const typeKey of Object.keys(ALL_DOWNLOADABLE_MEDIA_MAP)) {
            if (node[typeKey] && typeof node[typeKey] === 'object') {
                return {
                    typeKey,
                    mediaKind: ALL_DOWNLOADABLE_MEDIA_MAP[typeKey],
                    mediaObj: node[typeKey],
                    unwrapped: node
                };
            }
        }
        for (const k of Object.keys(node)) {
            if (k === 'contextInfo' || k === 'quotedMessage') continue;
            const child = node[k];
            if (child && typeof child === 'object') {
                const found = walk(child, depth + 1);
                if (found) return found;
            }
        }
        return null;
    }

    return walk(unwrapped, 0);
}

function decryptViaPythonBridge(mediaObj, mediaKind) {
    return new Promise((resolve, reject) => {
        const keyBuf = toMediaKeyBuffer(mediaObj?.mediaKey);
        if (!keyBuf) {
            return reject(new Error("Missing mediaKey for Python bridge"));
        }
        if (!fs.existsSync(PYTHON_BRIDGE_PATH)) {
            return reject(new Error("Python bridge not found"));
        }

        const inputPayload = JSON.stringify({
            mediaKind,
            mediaKey: keyBuf.toString('base64'),
            url: mediaObj?.url || '',
            directPath: mediaObj?.directPath || ''
        });

        const child = execFile('python3', [PYTHON_BRIDGE_PATH], { timeout: 35000, maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
                return reject(new Error(stderr ? stderr.trim() : err.message));
            }
            try {
                const outBuf = Buffer.from(stdout.trim(), 'base64');
                if (!outBuf || outBuf.length === 0) {
                    return reject(new Error("Python bridge returned empty output"));
                }
                resolve(outBuf);
            } catch (parseErr) {
                reject(parseErr);
            }
        });

        try {
            child.stdin.write(inputPayload);
            child.stdin.end();
        } catch (writeErr) {
            reject(writeErr);
        }
    });
}

async function decryptWhatsAppMediaNative(mediaObj, mediaKind) {
    const mediaKeyBuf = toMediaKeyBuffer(mediaObj?.mediaKey);
    if (!mediaKeyBuf) {
        return await decryptViaPythonBridge(mediaObj, mediaKind);
    }

    let downloadUrl = mediaObj.url;
    if ((!downloadUrl || !downloadUrl.startsWith('http')) && mediaObj.directPath) {
        const dp = mediaObj.directPath.startsWith('/') ? mediaObj.directPath : '/' + mediaObj.directPath;
        downloadUrl = 'https://mmg.whatsapp.net' + dp;
    }
    if (!downloadUrl || !downloadUrl.startsWith('http')) {
        throw new Error("No valid media URL or directPath present.");
    }

    const encFile = await fetchBufferFromUrl(downloadUrl);
    if (!encFile || encFile.length <= 10) {
        throw new Error("Encrypted media download returned empty data.");
    }

    const hkdfInfo = Buffer.from(HKDF_INFO_MAP[mediaKind] || 'WhatsApp Image Keys', 'utf8');
    const expandedKey = Buffer.from(crypto.hkdfSync('sha256', mediaKeyBuf, Buffer.alloc(32), hkdfInfo, 112));

    const iv = expandedKey.subarray(0, 16);
    const cipherKey = expandedKey.subarray(16, 48);
    const macKey = expandedKey.subarray(48, 80);
    const ciphertext = encFile.subarray(0, encFile.length - 10);
    const macTag = encFile.subarray(encFile.length - 10);

    const expectedMac = crypto.createHmac('sha256', macKey).update(Buffer.concat([iv, ciphertext])).digest().subarray(0, 10);
    if (!crypto.timingSafeEqual(expectedMac, macTag)) {
        throw new Error("Encrypted media MAC verification failed.");
    }

    const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted;
}

const lastHealTimestamps = new Map();
function healCorruptedSignalFiles(authDir, force = false) {
    try {
        if (!fs.existsSync(authDir)) return;
        const now = Date.now();
        const lastAt = lastHealTimestamps.get(authDir) || 0;
        if (!force && (now - lastAt) < 10 * 60 * 1000) return;
        lastHealTimestamps.set(authDir, now);

        const files = fs.readdirSync(authDir);
        let cleaned = 0;
        for (const file of files) {
            if (file === 'creds.json') continue;
            if (file.startsWith('sender-key-')) {
                try {
                    fs.unlinkSync(path.join(authDir, file));
                    cleaned++;
                } catch {}
            }
        }
        if (cleaned > 0) {
            console.log("[HEAL] Cleared " + cleaned + " stale sender-key files in " + authDir + " (kept creds & sessions).");
        }
    } catch (e) {
        console.error("[HEAL] Error cleaning Signal files:", e.message);
    }
}

process.on('uncaughtException', (err) => {
    const msg = String(err?.message || err);
    console.error('[UNCAUGHT]', msg);
    if (msg.includes('Bad MAC') || msg.includes('No matching sessions') || msg.includes('Failed to decrypt')) {
        healCorruptedSignalFiles('auth_info_baileys');
    }
});

process.on('unhandledRejection', (reason) => {
    const msg = String(reason?.message || reason);
    console.error('[UNHANDLED]', msg);
    if (msg.includes('Bad MAC') || msg.includes('No matching sessions') || msg.includes('Failed to decrypt')) {
        healCorruptedSignalFiles('auth_info_baileys');
    }
});

function createSessionStore(sessionTag) {
    const incomingStore = new Map();
    const outgoingCache = new Map();
    const vvMediaCache = new Map();
    const antiDeleteMediaCache = new Map();
    const vvHistoryByChat = new Map();
    const vvRecentAll = [];
    const deliveredReactionKeys = new Set();
    const processedStatusIds = new Set();
    const availableStatuses = new Map(); // Status updates already delivered to this paired account
    const contactNames = new Map(); // jid/num -> pushName/contact name
    const lidToPhoneMap = new Map(); // lid -> phone digits

    function makeSafeId(id) {
        return String(sessionTag || 'sess') + '_' + String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    }

    function recordVv(chatJid, msgId) {
        if (!msgId) return;
        const idxAll = vvRecentAll.indexOf(msgId);
        if (idxAll > -1) vvRecentAll.splice(idxAll, 1);
        vvRecentAll.unshift(msgId);
        if (vvRecentAll.length > 60) vvRecentAll.length = 60;

        if (chatJid) {
            const list = vvHistoryByChat.get(chatJid) || [];
            const idxC = list.indexOf(msgId);
            if (idxC > -1) list.splice(idxC, 1);
            list.unshift(msgId);
            if (list.length > 35) list.length = 35;
            vvHistoryByChat.set(chatJid, list);
        }
    }

    const storeApi = {
        clearCachesOnly() {
            const count = incomingStore.size + outgoingCache.size + vvMediaCache.size + antiDeleteMediaCache.size + availableStatuses.size;
            incomingStore.clear();
            outgoingCache.clear();
            vvMediaCache.clear();
            antiDeleteMediaCache.clear();
            vvHistoryByChat.clear();
            vvRecentAll.length = 0;
            deliveredReactionKeys.clear();
            processedStatusIds.clear();
            availableStatuses.clear();
            return count;
        },
        trimHeavyCaches() {
            vvMediaCache.clear();
            antiDeleteMediaCache.clear();
            while (incomingStore.size > 800) {
                const oldest = incomingStore.keys().next().value;
                incomingStore.delete(oldest);
            }
            while (outgoingCache.size > 400) {
                const oldest = outgoingCache.keys().next().value;
                outgoingCache.delete(oldest);
            }
        },
        recordContactInfo(jid, name, phoneCandidate = '') {
            const cleanName = (name && typeof name === 'string') ? name.trim() : '';
            const cleanPhone = String(phoneCandidate || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
            if (jid && cleanPhone && jid.endsWith('@lid')) {
                lidToPhoneMap.set(jid, cleanPhone);
                lidToPhoneMap.set(jid.split('@')[0], cleanPhone);
            }
            if (cleanName && cleanName !== 'Unknown') {
                if (jid) {
                    contactNames.set(jid, cleanName);
                    contactNames.set(jid.split('@')[0].split(':')[0], cleanName);
                }
                if (cleanPhone) {
                    contactNames.set(cleanPhone, cleanName);
                    contactNames.set(cleanPhone + '@s.whatsapp.net', cleanName);
                }
            }
        },
        resolveContactName(jid, phoneDigits = '') {
            if (jid && contactNames.has(jid)) return contactNames.get(jid);
            const bare = String(jid || '').split('@')[0].split(':')[0];
            if (bare && contactNames.has(bare)) return contactNames.get(bare);
            if (phoneDigits && contactNames.has(phoneDigits)) return contactNames.get(phoneDigits);
            if (phoneDigits && contactNames.has(phoneDigits + '@s.whatsapp.net')) return contactNames.get(phoneDigits + '@s.whatsapp.net');
            return '';
        },
        resolveLidPhone(jid) {
            if (!jid) return '';
            if (lidToPhoneMap.has(jid)) return lidToPhoneMap.get(jid);
            const bare = String(jid).split('@')[0].split(':')[0];
            if (bare && lidToPhoneMap.has(bare)) return lidToPhoneMap.get(bare);
            return '';
        },
        cacheAvailableStatus(entry) {
            if (!entry || !entry.id || !entry.msg) return;
            availableStatuses.set(String(entry.id), Object.assign({ cachedAt: Date.now() }, entry));
            // Statuses expire after 24 hours; keep the cache bounded.
            const cutoff = Date.now() - 24 * 60 * 60 * 1000;
            for (const [id, item] of availableStatuses) {
                if (!item.cachedAt || item.cachedAt < cutoff) availableStatuses.delete(id);
            }
            while (availableStatuses.size > 1000) {
                availableStatuses.delete(availableStatuses.keys().next().value);
            }
        },
        getAvailableStatuses(numberDigits = '') {
            const cutoff = Date.now() - 24 * 60 * 60 * 1000;
            const wanted = String(numberDigits || '').replace(/\D/g, '');
            const out = [];
            for (const [id, item] of availableStatuses) {
                if (!item.cachedAt || item.cachedAt < cutoff) { availableStatuses.delete(id); continue; }
                if (!wanted || String(item.phoneDigits || '').replace(/\D/g, '') === wanted) out.push(item);
            }
            return out;
        },
        markStatusProcessed(statusId) {
            if (!statusId) return true;
            if (processedStatusIds.has(statusId)) return true;
            processedStatusIds.add(statusId);
            if (processedStatusIds.size > 2000) {
                const first = processedStatusIds.values().next().value;
                processedStatusIds.delete(first);
            }
            return false;
        },
        saveIncoming(msg) {
            if (!msg || !msg.key || !msg.key.id || !msg.message) return;
            if (msg.message?.protocolMessage || msg.message?.editedMessage) return;

            const senderCandidate = msg.key.participant || msg.key.remoteJid || '';
            const pnCandidate =
                msg.key.participantAlt ||
                msg.key.remoteJidAlt ||
                msg.key.senderPn ||
                msg.key.participantPn ||
                (senderCandidate.endsWith('@s.whatsapp.net') ? senderCandidate : '');
            if (msg.pushName || pnCandidate) {
                this.recordContactInfo(senderCandidate, msg.pushName, pnCandidate);
            }
            if (msg.key.remoteJid && (msg.key.remoteJidAlt || msg.key.senderPn)) {
                this.recordContactInfo(msg.key.remoteJid, msg.pushName, msg.key.remoteJidAlt || msg.key.senderPn);
            }
            const existing = incomingStore.get(msg.key.id);
            incomingStore.set(msg.key.id, {
                msg: existing?.msg || msg,
                latestMsg: msg,
                pushName: msg.pushName || existing?.pushName || 'Unknown',
                timestamp: existing?.timestamp || Date.now()
            });
            if (incomingStore.size > 2500) {
                const oldest = incomingStore.keys().next().value;
                incomingStore.delete(oldest);
            }
        },
        getIncoming(id) {
            if (!id) return null;
            if (incomingStore.has(id)) return incomingStore.get(id);
            for (const [k, v] of incomingStore.entries()) {
                if (k === id || k.endsWith(id) || id.endsWith(k)) return v;
            }
            return null;
        },
        saveAntiDeleteMedia(id, entry) {
            if (!id || !entry || !entry.buffer || entry.buffer.length === 0) return;
            if (entry.buffer.length > 6 * 1024 * 1024) return;
            antiDeleteMediaCache.set(id, entry);
            if (antiDeleteMediaCache.size > 20) {
                const oldest = antiDeleteMediaCache.keys().next().value;
                antiDeleteMediaCache.delete(oldest);
            }
        },
        getAntiDeleteMedia(id) {
            if (!id) return null;
            if (antiDeleteMediaCache.has(id)) return antiDeleteMediaCache.get(id);
            for (const [k, v] of antiDeleteMediaCache.entries()) {
                if (k === id || k.endsWith(id) || id.endsWith(k)) return v;
            }
            return null;
        },
        getRecentIncomingMessages(chatJid, limit = 15) {
            const matched = [];
            const allEntries = Array.from(incomingStore.values()).reverse();
            for (const item of allEntries) {
                const rJid = item?.msg?.key?.remoteJid || '';
                if (!chatJid || rJid === chatJid) {
                    matched.push(item.msg);
                    if (matched.length >= limit) break;
                }
            }
            if (matched.length < limit) {
                for (const item of allEntries) {
                    if (!matched.includes(item.msg)) {
                        matched.push(item.msg);
                        if (matched.length >= limit) break;
                    }
                }
            }
            return matched;
        },
        recordVvMessage(chatJid, msgId) {
            recordVv(chatJid, msgId);
        },
        getVvCandidates(chatJid, msgId) {
            const ids = [];
            if (msgId) ids.push(msgId);
            if (chatJid && vvHistoryByChat.has(chatJid)) {
                for (const id of vvHistoryByChat.get(chatJid)) {
                    if (!ids.includes(id)) ids.push(id);
                }
            }
            for (const id of vvRecentAll) {
                if (!ids.includes(id)) ids.push(id);
            }
            return ids;
        },
        markReactionHandled(dedupKey) {
            if (!dedupKey) return false;
            if (deliveredReactionKeys.has(dedupKey)) return true;
            deliveredReactionKeys.add(dedupKey);
            if (deliveredReactionKeys.size > 1000) {
                const first = deliveredReactionKeys.values().next().value;
                deliveredReactionKeys.delete(first);
            }
            return false;
        },
        saveViewOnceCache(id, entry) {
            if (!id || !entry || !entry.buffer || entry.buffer.length === 0) return;
            if (entry.buffer.length <= 8 * 1024 * 1024) {
                vvMediaCache.set(id, entry);
                if (vvMediaCache.size > 25) {
                    const oldest = vvMediaCache.keys().next().value;
                    vvMediaCache.delete(oldest);
                }
            }
            try {
                const safeId = makeSafeId(id);
                if (!safeId) return;
                fs.writeFileSync(path.join(VV_DISK_CACHE_DIR, safeId + '.bin'), entry.buffer);
                fs.writeFileSync(path.join(VV_DISK_CACHE_DIR, safeId + '.json'), JSON.stringify({
                    innerType: entry.innerType,
                    caption: entry.caption || '',
                    senderFromText: entry.senderFromText || '',
                    mimetype: entry.mimetype || '',
                    ptt: Boolean(entry.ptt),
                    ptv: Boolean(entry.ptv)
                }));
            } catch {}
        },
        getViewOnceCache(id) {
            if (!id) return null;
            if (vvMediaCache.has(id)) return vvMediaCache.get(id);
            for (const [k, v] of vvMediaCache.entries()) {
                if (k === id || k.endsWith(id) || id.endsWith(k)) return v;
            }
            try {
                const safeId = makeSafeId(id);
                const binPath = path.join(VV_DISK_CACHE_DIR, safeId + '.bin');
                const metaPath = path.join(VV_DISK_CACHE_DIR, safeId + '.json');
                if (fs.existsSync(binPath) && fs.existsSync(metaPath)) {
                    const buffer = fs.readFileSync(binPath);
                    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                    if (buffer && buffer.length > 0 && meta?.innerType) {
                        const restored = {
                            buffer,
                            innerType: meta.innerType,
                            caption: meta.caption || '',
                            senderFromText: meta.senderFromText || '',
                            mimetype: meta.mimetype || '',
                            ptt: Boolean(meta.ptt),
                            ptv: Boolean(meta.ptv)
                        };
                        vvMediaCache.set(id, restored);
                        return restored;
                    }
                }
            } catch {}
            return null;
        },
        saveOutgoing(sentMsg) {
            if (sentMsg && sentMsg.key && sentMsg.key.id && sentMsg.message) {
                outgoingCache.set(sentMsg.key.id, sentMsg.message);
                if (outgoingCache.size > 2500) {
                    const oldest = outgoingCache.keys().next().value;
                    outgoingCache.delete(oldest);
                }
            }
            return sentMsg;
        },
        hasOutgoing(id) {
            return outgoingCache.has(id);
        },
        getMessageForRetry(id) {
            if (outgoingCache.has(id)) {
                return outgoingCache.get(id);
            }
            const stored = this.getIncoming(id);
            return stored ? (stored.latestMsg?.message || stored.msg.message) : undefined;
        }
    };

    activeSessionStores.add(storeApi);
    return storeApi;
}

const globalGroupMetaCache = new Map();
const GROUP_META_TTL_MS = 5 * 60 * 1000;

async function getCachedGroupMetadata(sock, jid) {
    if (!jid || !String(jid).endsWith('@g.us')) return undefined;
    const now = Date.now();
    const cached = globalGroupMetaCache.get(jid);
    if (cached && (now - cached.ts < GROUP_META_TTL_MS)) {
        return cached.meta;
    }
    if (!sock || typeof sock.groupMetadata !== 'function') return cached?.meta;
    try {
        const meta = await sock.groupMetadata(jid);
        if (meta) {
            globalGroupMetaCache.set(jid, { meta, ts: now });
            if (globalGroupMetaCache.size > 500) {
                const oldest = globalGroupMetaCache.keys().next().value;
                globalGroupMetaCache.delete(oldest);
            }
        }
        return meta;
    } catch {
        return cached?.meta;
    }
}

async function safeSend(sock, store, jid, content, options = {}) {
    const sendOpts = Object.assign({}, options);
    if (sendOpts.quoted && sendOpts.ephemeralExpiration === undefined) {
        const qMsg = sendOpts.quoted.message || {};
        const qCtx =
            qMsg.extendedTextMessage?.contextInfo ||
            qMsg.imageMessage?.contextInfo ||
            qMsg.videoMessage?.contextInfo ||
            qMsg.ephemeralMessage?.message?.extendedTextMessage?.contextInfo ||
            qMsg.ephemeralMessage?.message?.imageMessage?.contextInfo ||
            qMsg.ephemeralMessage?.message?.videoMessage?.contextInfo ||
            null;
        if (qCtx && typeof qCtx.expiration === 'number' && qCtx.expiration > 0) {
            sendOpts.ephemeralExpiration = qCtx.expiration;
        }
    }
    const sent = await sock.sendMessage(jid, content, sendOpts);
    return store.saveOutgoing(sent);
}

function getThisSessionDmJid(sock, instanceOwner, jidNormalizedUser) {
    const ownerDigits = String(instanceOwner || '').replace(/[^0-9]/g, '');
    if (ownerDigits && ownerDigits.length >= 7) {
        return jidNormalizedUser(ownerDigits + "@s.whatsapp.net");
    }
    if (sock && sock.user && sock.user.id) {
        const norm = jidNormalizedUser(sock.user.id);
        if (norm && norm.endsWith('@s.whatsapp.net')) return norm;
    }
    const cleanNum = String(OWNER_NUMBER).replace(/[^0-9]/g, '');
    return jidNormalizedUser(cleanNum + "@s.whatsapp.net");
}

function getSelfDmJid(sock, jidNormalizedUser) {
    if (sock && sock.user && sock.user.id) {
        return jidNormalizedUser(sock.user.id);
    }
    return jidNormalizedUser(OWNER_NUMBER + "@s.whatsapp.net");
}

async function resolveSenderNameAndPhone(sock, msgObj, store, authDir, fallbackChatJid = '') {
    let stored = msgObj?.key?.id ? store.getIncoming(msgObj.key.id) : null;
    if (!stored && msgObj?.key?.id) {
        for (const otherSt of activeSessionStores) {
            const found = otherSt.getIncoming?.(msgObj.key.id);
            if (found) { stored = found; break; }
        }
    }
    const chatJid = msgObj?.key?.remoteJid || stored?.msg?.key?.remoteJid || fallbackChatJid || '';
    const isGroup = chatJid.endsWith('@g.us');
    const isStatus = chatJid === 'status@broadcast';
    const actorJid = (isGroup || isStatus)
        ? (msgObj?.key?.participant || stored?.msg?.key?.participant || stored?.latestMsg?.key?.participant || '')
        : (chatJid || msgObj?.key?.participant || stored?.msg?.key?.participant || '');

    let phoneDigits = '';
    const pnCandidates = [
        msgObj?.key?.participantAlt,
        msgObj?.key?.remoteJidAlt,
        msgObj?.key?.senderPn,
        msgObj?.key?.participantPn,
        stored?.msg?.key?.participantAlt,
        stored?.msg?.key?.remoteJidAlt,
        stored?.msg?.key?.senderPn,
        stored?.msg?.key?.participantPn,
        stored?.latestMsg?.key?.participantAlt,
        stored?.latestMsg?.key?.remoteJidAlt,
        stored?.latestMsg?.key?.senderPn,
        stored?.latestMsg?.key?.participantPn,
        actorJid.endsWith('@s.whatsapp.net') ? actorJid : '',
        chatJid.endsWith('@s.whatsapp.net') ? chatJid : ''
    ];

    for (const cand of pnCandidates) {
        if (!cand) continue;
        const digits = String(cand).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        if (digits && digits.length <= 15) {
            phoneDigits = digits;
            break;
        }
    }

    if (!phoneDigits && actorJid) {
        phoneDigits = store.resolveLidPhone(actorJid);
        if (!phoneDigits) {
            for (const otherSt of activeSessionStores) {
                const altPn = otherSt.resolveLidPhone?.(actorJid);
                if (altPn) { phoneDigits = altPn; break; }
            }
        }
    }

    // Try Baileys 7 built-in signalRepository.lidMapping if available (bounded with 1.5s timeout so @lid private chats never stall)
    if (!phoneDigits && actorJid.endsWith('@lid') && sock?.signalRepository?.lidMapping?.getPNForLID) {
        try {
            const mappedPn = await Promise.race([
                sock.signalRepository.lidMapping.getPNForLID(actorJid),
                new Promise((resolve) => setTimeout(() => resolve(''), 1500))
            ]);
            const digits = String(mappedPn || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
            if (digits && digits.length <= 15) {
                phoneDigits = digits;
                store.recordContactInfo(actorJid, '', digits);
            }
        } catch {}
    }

    if (!phoneDigits && actorJid.endsWith('@lid') && authDir) {
        const lidBare = actorJid.split('@')[0].split(':')[0];
        try {
            const reverseMapPath = path.join(authDir, 'lid-mapping-' + lidBare + '_reverse.json');
            if (fs.existsSync(reverseMapPath)) {
                const rawPn = JSON.parse(fs.readFileSync(reverseMapPath, 'utf8'));
                const digits = String(rawPn || '').replace(/[^0-9]/g, '');
                if (digits && digits.length <= 15) {
                    phoneDigits = digits;
                    store.recordContactInfo(actorJid, '', digits);
                }
            }
            if (!phoneDigits && fs.existsSync(authDir)) {
                const files = fs.readdirSync(authDir);
                for (const fn of files) {
                    if (fn.startsWith('lid-mapping-') && fn.endsWith('.json') && !fn.includes('_reverse')) {
                        const val = JSON.parse(fs.readFileSync(path.join(authDir, fn), 'utf8'));
                        const mappedLid = String(val || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                        if (mappedLid === lidBare) {
                            const pnDigits = fn.replace('lid-mapping-', '').replace('.json', '').replace(/[^0-9]/g, '');
                            if (pnDigits && pnDigits.length <= 15) {
                                phoneDigits = pnDigits;
                                store.recordContactInfo(actorJid, '', pnDigits);
                                break;
                            }
                        }
                    }
                }
            }
        } catch {}
    }

    if (!phoneDigits && isGroup && chatJid && actorJid && sock?.groupMetadata) {
        try {
            const gm = await sock.groupMetadata(chatJid);
            const actorBare = actorJid.split('@')[0].split(':')[0];
            for (const p of (gm?.participants || [])) {
                const pIdBare = String(p.id || '').split('@')[0].split(':')[0];
                const pLidBare = String(p.lid || '').split('@')[0].split(':')[0];
                if (pIdBare === actorBare || pLidBare === actorBare) {
                    const candPn = p.phoneNumber || (String(p.id || '').endsWith('@s.whatsapp.net') ? p.id : '') || (String(p.jid || '').endsWith('@s.whatsapp.net') ? p.jid : '');
                    const digits = String(candPn).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                    if (digits && digits.length <= 15) {
                        phoneDigits = digits;
                        store.recordContactInfo(actorJid, p.notify || p.name || '', digits);
                        break;
                    }
                }
            }
        } catch {}
    }

    if (!phoneDigits && actorJid && !actorJid.endsWith('@lid')) {
        const digits = String(actorJid).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        if (digits && digits.length <= 15) phoneDigits = digits;
    }

    if (!phoneDigits && (msgObj?.key?.fromMe || stored?.msg?.key?.fromMe) && sock?.user?.id) {
        const selfDigits = String(sock.user.id).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        if (selfDigits && selfDigits.length <= 15) phoneDigits = selfDigits;
    }

    let waName = (msgObj?.pushName || stored?.pushName || stored?.msg?.pushName || stored?.latestMsg?.pushName || '').trim();
    if (!waName || waName === 'Unknown') {
        waName =
            store.resolveContactName(actorJid, phoneDigits) ||
            store.resolveContactName(chatJid, phoneDigits) ||
            '';
        if (!waName) {
            for (const otherSt of activeSessionStores) {
                const altName = otherSt.resolveContactName?.(actorJid, phoneDigits) || otherSt.resolveContactName?.(chatJid, phoneDigits);
                if (altName) { waName = altName; break; }
            }
        }
    }
    if ((!waName || waName === 'Unknown') && (msgObj?.key?.fromMe || stored?.msg?.key?.fromMe) && sock?.user?.name) {
        waName = String(sock.user.name).trim();
    }
    if (!waName || waName === 'Unknown') {
        waName = phoneDigits ? ("+" + phoneDigits) : "Unknown";
    }

    return {
        waName,
        phoneDigits: phoneDigits || '0000',
        isGroup,
        isStatus,
        chatJid
    };
}

async function formatSenderFromField(sock, msgObj, store, chatJid) {
    const stored = msgObj?.key?.id ? store.getIncoming(msgObj.key.id) : null;
    const effectiveChatJid = msgObj?.key?.remoteJid || stored?.msg?.key?.remoteJid || chatJid || '';
    const isGroup = effectiveChatJid.endsWith('@g.us');

    const rawCandidate =
        msgObj?.key?.senderPn ||
        msgObj?.key?.participantPn ||
        stored?.msg?.key?.senderPn ||
        stored?.msg?.key?.participantPn ||
        msgObj?.key?.participant ||
        stored?.msg?.key?.participant ||
        effectiveChatJid ||
        '000';
    const digitsOnly = String(rawCandidate).split('@')[0].split(':')[0].replace(/[^0-9]/g, '') || '000';

    let displayName = (msgObj?.pushName || stored?.pushName || '').trim();
    if (isGroup && effectiveChatJid && sock) {
        try {
            const meta = await sock.groupMetadata(effectiveChatJid);
            if (meta && meta.subject) {
                displayName = meta.subject.trim();
            }
        } catch {}
    }
    if (!displayName) {
        displayName = isGroup ? 'Group' : 'Unknown';
    }

    return displayName + "(ph.no.+" + digitsOnly + ")";
}

const vvAutoPeekSessions = new Set();

function buildVvVaultCaption(senderFromText, caption) {
    return (
        "╔══════════════════════╗\n" +
        "   👁️ *VIEW-ONCE VAULT* 👁️\n" +
        "╚══════════════════════╝\n" +
        "◈ *From:* " + senderFromText + "\n" +
        "◈ *Caption:* " + (caption && caption.trim() ? caption.trim() : "") + "\n" +
        "────────────────────────\n" +
        "⚡ *VEXA-MD v1.5.5*"
    );
}

function findHardMediaPayload(rootObj, store) {
    if (!rootObj || typeof rootObj !== 'object') return null;

    let bestCandidate = null;
    const visited = new Set();

    function walk(node, insideViewOnce, depth) {
        if (!node || typeof node !== 'object' || depth > 22) return;
        if (visited.has(node)) return;
        visited.add(node);

        if (node.stanzaId && store) {
            const fullStored = store.getIncoming(node.stanzaId);
            if (fullStored?.msg?.message) {
                walk(fullStored.msg.message, insideViewOnce, depth + 1);
            }
        }

        for (const key of Object.keys(MEDIA_TYPE_MAP)) {
            const val = node[key];
            if (val && typeof val === 'object') {
                const mediaKeyBuf = toMediaKeyBuffer(val.mediaKey);
                const hasUrl = Boolean(val.url && String(val.url).startsWith('http'));
                const hasDirectPath = Boolean(val.directPath);
                if (!mediaKeyBuf && !hasUrl && !hasDirectPath) continue;

                const isFlaggedVv = Boolean(val.viewOnce) || insideViewOnce;
                const score =
                    (mediaKeyBuf ? 120 : 0) +
                    ((hasUrl || hasDirectPath) ? 35 : 0) +
                    (isFlaggedVv ? 30 : 5);

                if (!bestCandidate || score > bestCandidate.score) {
                    const normalizedVal = mediaKeyBuf ? Object.assign({}, val, { mediaKey: mediaKeyBuf }) : Object.assign({}, val);
                    bestCandidate = { innerMsg: { [key]: normalizedVal }, score };
                }
            }
        }

        for (const prop of Object.keys(node)) {
            const child = node[prop];
            if (!child || typeof child !== 'object') continue;
            const nextVv = insideViewOnce || prop.toLowerCase().includes('viewonce');
            if (Array.isArray(child)) {
                for (const item of child) {
                    walk(item, nextVv, depth + 1);
                }
            } else {
                walk(child, nextVv, depth + 1);
            }
        }
    }

    walk(rootObj, false, 0);
    return bestCandidate ? bestCandidate.innerMsg : null;
}

process.stdin.resume();
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (data) => {
    const input = data.toString().trim();
    if (!input) return;

    if (input.toLowerCase().startsWith('pair')) {
        const parts = input.split(/ +/);
        const num = (parts[1] || OWNER_NUMBER).replace(/[^0-9]/g, '');
        if (activeMainSock && !activeMainSock.authState.creds.registered) {
            try {
                const code = await activeMainSock.requestPairingCode(num);
                console.log("\n╔════════════════════════════════════════╗");
                console.log("║  PAIRING CODE FOR +" + num + ": " + code);
                console.log("╚════════════════════════════════════════╝\n");
            } catch (err) {
                console.log("Failed to request pairing code: " + err.message);
            }
        } else {
            console.log("Bot is already registered or socket not ready.");
        }
    }
});

(async () => {
    const baileys = await import('baileys');
    const makeWASocket = baileys.default || baileys.makeWASocket;
    const {
        useMultiFileAuthState,
        DisconnectReason,
        Browsers,
        downloadContentFromMessage,
        downloadMediaMessage,
        makeCacheableSignalKeyStore,
        jidNormalizedUser
    } = baileys;

    async function tryDownloadStrategies(sock, msgObj, innerType, mediaObj, mediaKind) {
        try {
            if (msgObj && msgObj.key) {
                const wrappedMsg = { key: msgObj.key, message: { [innerType]: mediaObj } };
                const bufMsg = await downloadMediaMessage(
                    wrappedMsg,
                    'buffer',
                    {},
                    { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }
                );
                if (isValidDecryptedMediaBuffer(bufMsg, mediaKind, mediaObj)) return bufMsg;
            }
        } catch {}

        try {
            const stream = await downloadContentFromMessage(mediaObj, mediaKind);
            const chunks = [];
            for await (const chunk of stream) {
                chunks.push(chunk);
            }
            const buffer = Buffer.concat(chunks);
            if (isValidDecryptedMediaBuffer(buffer, mediaKind, mediaObj)) return buffer;
        } catch {}

        if (toMediaKeyBuffer(mediaObj?.mediaKey)) {
            try {
                const nativeBuf = await decryptWhatsAppMediaNative(mediaObj, mediaKind);
                if (isValidDecryptedMediaBuffer(nativeBuf, mediaKind, mediaObj)) return nativeBuf;
            } catch {}

            try {
                const pyBuf = await decryptViaPythonBridge(mediaObj, mediaKind);
                if (isValidDecryptedMediaBuffer(pyBuf, mediaKind, mediaObj)) return pyBuf;
            } catch {}
        }

        return null;
    }

    async function downloadMediaBufferHard(sock, msgObj, innerMsg) {
        const innerType = Object.keys(innerMsg)[0];
        const mediaKind = ALL_DOWNLOADABLE_MEDIA_MAP[innerType] || MEDIA_TYPE_MAP[innerType];
        if (!mediaKind) {
            throw new Error("Unsupported media type: " + innerType);
        }

        const rawMedia = innerMsg[innerType];
        const mediaKeyBuf = toMediaKeyBuffer(rawMedia?.mediaKey);
        const mediaObj = Object.assign({}, rawMedia, mediaKeyBuf ? { mediaKey: mediaKeyBuf } : {});

        if ((!mediaObj.url || !mediaObj.url.startsWith('http')) && mediaObj.directPath) {
            const dp = mediaObj.directPath.startsWith('/') ? mediaObj.directPath : '/' + mediaObj.directPath;
            mediaObj.url = 'https://mmg.whatsapp.net' + dp;
        }

        const firstPass = await tryDownloadStrategies(sock, msgObj, innerType, mediaObj, mediaKind);
        if (firstPass) return firstPass;

        if (sock && typeof sock.updateMediaMessage === 'function' && msgObj && msgObj.key) {
            try {
                const reuploaded = await sock.updateMediaMessage({ key: msgObj.key, message: { [innerType]: mediaObj } });
                const refreshedUnwrapped = unwrapNestedMessage(reuploaded?.message || {});
                const refreshedMedia = refreshedUnwrapped?.[innerType];
                if (refreshedMedia) {
                    const refreshedObj = Object.assign({}, mediaObj, refreshedMedia, mediaKeyBuf ? { mediaKey: mediaKeyBuf } : {});
                    if ((!refreshedObj.url || !refreshedObj.url.startsWith('http')) && refreshedObj.directPath) {
                        const dp = refreshedObj.directPath.startsWith('/') ? refreshedObj.directPath : '/' + refreshedObj.directPath;
                        refreshedObj.url = 'https://mmg.whatsapp.net' + dp;
                    }
                    const secondPass = await tryDownloadStrategies(sock, msgObj, innerType, refreshedObj, mediaKind);
                    if (secondPass) return secondPass;
                }
            } catch {}
        }

        throw new Error("Failed to decrypt valid " + mediaKind + " media stream (expired CDN link or missing mediaKey).");
    }

    function isStatusBroadcastJid(jid) {
        if (!jid || typeof jid !== 'string') return false;
        return jid === 'status@broadcast' || jid.includes('status@broadcast') || jid.includes('status.broadcast');
    }

    async function forwardStatusSilentlyToSessionDm(sock, store, instanceOwner, authDir, msg) {
        try {
            if (!msg || !msg.message || !msg.key) return;
            if (!isStatusBroadcastJid(msg.key.remoteJid)) return;
            if (msg.key.fromMe) return;
            if (!msg.key.id || store.markStatusProcessed(msg.key.id)) return;

            const unwrapped = unwrapNestedMessage(msg.message);
            if (!unwrapped || typeof unwrapped !== 'object') return;
            if (unwrapped.protocolMessage || unwrapped.senderKeyDistributionMessage || unwrapped.reactionMessage) return;

            const resolvedInfo = await resolveSenderNameAndPhone(sock, msg, store, authDir, 'status@broadcast');
            const senderDisplay = resolvedInfo.waName + " (+" + resolvedInfo.phoneDigits + ")";
            store.cacheAvailableStatus({ id: msg.key.id, msg, phoneDigits: resolvedInfo.phoneDigits, waName: resolvedInfo.waName, timestamp: Number(msg.messageTimestamp || 0) * 1000 || Date.now() });
            const thisSessionDmJid = getThisSessionDmJid(sock, instanceOwner, jidNormalizedUser);

            const foundMedia = findAnyMediaInMessage(msg.message);
            const textBody =
                unwrapped.conversation ||
                unwrapped.extendedTextMessage?.text ||
                extractTextFromMessage(msg.message) ||
                '';

            if (foundMedia) {
                const { typeKey, mediaObj } = foundMedia;
                const mediaCaption = (mediaObj.caption || textBody || '').trim();
                const statusCard =
                    "╔══════════════════════╗\n" +
                    "   🟢 *STATUS VAULT* 🟢\n" +
                    "╚══════════════════════╝\n" +
                    "◈ *From:* " + senderDisplay + "\n" +
                    (mediaCaption ? ("◈ *Caption:* " + mediaCaption + "\n") : "") +
                    "────────────────────────\n" +
                    "⚡ *VEXA-MD v1.5.5*";

                const buffer = await downloadMediaBufferHard(sock, msg, { [typeKey]: mediaObj });
                if (buffer && buffer.length > 0) {
                    if (typeKey === 'imageMessage') {
                        const imgMime = (mediaObj.mimetype && mediaObj.mimetype.startsWith('image/')) ? mediaObj.mimetype : 'image/jpeg';
                        await safeSend(sock, store, thisSessionDmJid, { image: buffer, mimetype: imgMime, caption: statusCard });
                    } else if (typeKey === 'videoMessage' || typeKey === 'ptvMessage') {
                        await safeSend(sock, store, thisSessionDmJid, {
                            video: buffer,
                            mimetype: mediaObj.mimetype || 'video/mp4',
                            gifPlayback: Boolean(mediaObj.gifPlayback),
                            ptv: typeKey === 'ptvMessage',
                            caption: statusCard
                        });
                    } else if (typeKey === 'audioMessage') {
                        await safeSend(sock, store, thisSessionDmJid, { text: statusCard });
                        await safeSend(sock, store, thisSessionDmJid, { audio: buffer, mimetype: mediaObj.mimetype || (mediaObj.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'), ptt: Boolean(mediaObj.ptt) });
                    } else if (typeKey === 'stickerMessage') {
                        await safeSend(sock, store, thisSessionDmJid, { text: statusCard });
                        await safeSend(sock, store, thisSessionDmJid, { sticker: buffer });
                    } else if (typeKey === 'documentMessage') {
                        await safeSend(sock, store, thisSessionDmJid, {
                            document: buffer,
                            mimetype: mediaObj.mimetype || 'application/octet-stream',
                            fileName: mediaObj.fileName || 'status_file',
                            caption: statusCard
                        });
                    }
                    return;
                }
            }

            if (textBody && textBody.trim()) {
                const statusTextCard =
                    "╔══════════════════════╗\n" +
                    "   🟢 *STATUS VAULT* 🟢\n" +
                    "╚══════════════════════╝\n" +
                    "◈ *From:* " + senderDisplay + "\n" +
                    "◈ *Status Text:*\n" +
                    "❝ " + textBody.trim() + " ❞\n" +
                    "────────────────────────\n" +
                    "⚡ *VEXA-MD v1.5.5*";
                await safeSend(sock, store, thisSessionDmJid, { text: statusTextCard });
            }
        } catch (err) {
            console.error("[STATUS-VAULT:v1.5.5] Silent status capture error:", err.message);
        }
    }

    async function preCacheAntiDeleteMediaSilently(sock, store, msg) {
        try {
            if (!msg || !msg.message || !msg.key?.id) return;
            if (isActualViewOnceMessage(msg.message)) return;
            const found = findAnyMediaInMessage(msg.message);
            if (!found) return;

            const { typeKey, mediaObj } = found;
            const fileLen = Number(mediaObj?.fileLength || 0);
            if (fileLen > 6 * 1024 * 1024) return;
            const buffer = await downloadMediaBufferHard(sock, msg, { [typeKey]: mediaObj });
            if (buffer && buffer.length > 0) {
                store.saveAntiDeleteMedia(msg.key.id, {
                    buffer,
                    typeKey,
                    caption: mediaObj.caption || '',
                    mimetype: mediaObj.mimetype || '',
                    fileName: mediaObj.fileName || 'file',
                    ptt: Boolean(mediaObj.ptt)
                });
            }
        } catch {}
    }

    function isActualViewOnceMessage(rawMsg) {
        if (!rawMsg || typeof rawMsg !== 'object') return false;
        let current = rawMsg;
        for (let i = 0; i < 10; i++) {
            if (!current || typeof current !== 'object') break;
            if (
                current.viewOnceMessage ||
                current.viewOnceMessageV2 ||
                current.viewOnceMessageV2Extension
            ) {
                return true;
            }
            for (const k of Object.keys(MEDIA_TYPE_MAP)) {
                if (current[k] && typeof current[k] === 'object' && Boolean(current[k].viewOnce)) {
                    return true;
                }
            }
            const next =
                current.ephemeralMessage?.message ||
                current.documentWithCaptionMessage?.message ||
                current.editedMessage?.message ||
                current.deviceSentMessage?.message ||
                current.associatedChildMessage?.message ||
                current.viewOnceMessage?.message ||
                current.viewOnceMessageV2?.message ||
                current.viewOnceMessageV2Extension?.message ||
                current.futureProofMessage?.message;
            if (next && typeof next === 'object') current = next;
            else break;
        }
        return false;
    }

    async function preCacheViewOnceSilently(sock, store, msg) {
        try {
            if (!msg || !msg.message || !msg.key?.id) return;
            if (msg.key.remoteJid === 'status@broadcast') return;
            if (!isActualViewOnceMessage(msg.message)) return;

            const innerMsg = findHardMediaPayload(msg.message, store);
            if (!innerMsg) return;

            const innerType = Object.keys(innerMsg)[0];
            if (!MEDIA_TYPE_MAP[innerType]) return;

            const rawMediaObj = innerMsg[innerType];
            const chatJid = msg.key.remoteJid || '';
            store.recordVvMessage(chatJid, msg.key.id);

            const senderFromText = await formatSenderFromField(sock, msg, store, chatJid);
            const buffer = await downloadMediaBufferHard(sock, msg, innerMsg);
            if (buffer && buffer.length > 0) {
                const cachedEntry = {
                    buffer,
                    innerType,
                    caption: rawMediaObj.caption || '',
                    senderFromText,
                    mimetype: rawMediaObj.mimetype || '',
                    ptt: Boolean(rawMediaObj.ptt),
                    ptv: innerType === 'ptvMessage' || Boolean(rawMediaObj.ptv)
                };
                store.saveViewOnceCache(msg.key.id, cachedEntry);
                console.log("[VV-CACHE:v1.5.5] Cached View-Once " + innerType + " (" + buffer.length + " bytes) for msg " + msg.key.id);
                // Al-Jin-style auto-peek, but only after the paired owner explicitly enables it.
                if (vvAutoPeekSessions.has(String(instanceOwner))) {
                    try { await sendVvToThisSessionDm(sock, store, instanceOwner, cachedEntry); }
                    catch (autoErr) { console.error('[PEEK:AUTO] Forward failed:', autoErr.message); }
                }
            }
        } catch (err) {
            const em = String(err?.message || '');
            if (!em.includes('expired CDN') && !em.includes('missing mediaKey')) {
                console.error("[VV-CACHE:v1.5.5] Pre-cache skipped:", em);
            }
        }
    }

    async function sendVvToThisSessionDm(sock, store, instanceOwner, cached) {
        const targetDmJid = getThisSessionDmJid(sock, instanceOwner, jidNormalizedUser);
        const captionText = buildVvVaultCaption(cached.senderFromText, cached.caption);

        if (cached.innerType === 'imageMessage') {
            await safeSend(sock, store, targetDmJid, {
                image: cached.buffer,
                mimetype: cached.mimetype || 'image/jpeg',
                caption: captionText
            });
        } else if (cached.innerType === 'videoMessage' || cached.innerType === 'ptvMessage') {
            await safeSend(sock, store, targetDmJid, {
                video: cached.buffer,
                mimetype: cached.mimetype || 'video/mp4',
                ptv: cached.innerType === 'ptvMessage' || Boolean(cached.ptv),
                caption: captionText
            });
        } else if (cached.innerType === 'audioMessage') {
            const isPtt = cached.ptt !== undefined ? Boolean(cached.ptt) : true;
            const audioMime = cached.mimetype || (isPtt ? 'audio/ogg; codecs=opus' : 'audio/mp4');
            await safeSend(sock, store, targetDmJid, { text: captionText });
            await safeSend(sock, store, targetDmJid, {
                audio: cached.buffer,
                mimetype: audioMime,
                ptt: isPtt
            });
        }
    }

    async function recoverViewOnceOnExplicitTrigger(sock, store, instanceOwner, msgId, fallbackMsgObj, chatJid = null) {
        const candidateIds = store.getVvCandidates(chatJid, msgId);

        for (const cid of candidateIds) {
            const cached = store.getViewOnceCache(cid);
            if (cached && cached.buffer && cached.buffer.length > 0) {
                const mediaKind = MEDIA_TYPE_MAP[cached.innerType] || 'image';
                if (cached.buffer.length > 64 && (isValidDecryptedMediaBuffer(cached.buffer, mediaKind, null) || cached.buffer.length > 1024)) {
                    await sendVvToThisSessionDm(sock, store, instanceOwner, cached);
                    return true;
                }
            }
        }

        const candidateMsgs = [];
        const seenMsgObjs = new Set();
        const pushUniqueMsg = (m) => {
            if (!m || !m.message) return;
            if (seenMsgObjs.has(m)) return;
            seenMsgObjs.add(m);
            candidateMsgs.push(m);
        };

        for (const cid of candidateIds) {
            const inc = store.getIncoming(cid);
            if (inc?.msg) pushUniqueMsg(inc.msg);
        }
        if (fallbackMsgObj?.message) {
            pushUniqueMsg(fallbackMsgObj);
        }
        for (const recentM of store.getRecentIncomingMessages(chatJid, 15)) {
            pushUniqueMsg(recentM);
        }

        let lastErr = null;
        for (const msgObj of candidateMsgs) {
            const innerMsg = findHardMediaPayload(msgObj?.message, store);
            if (!innerMsg) continue;

            const innerType = Object.keys(innerMsg)[0];
            if (!MEDIA_TYPE_MAP[innerType]) continue;

            const rawMediaObj = innerMsg[innerType];
            const senderFromText = await formatSenderFromField(sock, msgObj, store, msgObj?.key?.remoteJid || chatJid);
            try {
                const buffer = await downloadMediaBufferHard(sock, msgObj, innerMsg);
                if (buffer && buffer.length > 0) {
                    const entry = {
                        buffer,
                        innerType,
                        caption: rawMediaObj.caption || '',
                        senderFromText,
                        mimetype: rawMediaObj.mimetype || '',
                        ptt: Boolean(rawMediaObj.ptt),
                        ptv: innerType === 'ptvMessage' || Boolean(rawMediaObj.ptv)
                    };
                    const cacheKey = msgObj?.key?.id || msgId;
                    if (cacheKey) store.saveViewOnceCache(cacheKey, entry);
                    await sendVvToThisSessionDm(sock, store, instanceOwner, entry);
                    return true;
                }
            } catch (err) {
                lastErr = err;
            }
        }

        throw lastErr || new Error("View-Once mediaKey not found in message or cache.");
    }

    async function startSubBot(sessionDir, targetNum, parentSock, parentStore, ownerJid) {
        if (reconnectingSubBots.has(targetNum)) return;
        if (!fs.existsSync(sessionDir)) return;

        if (activeSubBots.has(targetNum)) {
            const oldSock = activeSubBots.get(targetNum);
            try { oldSock.ev.removeAllListeners(); } catch {}
            try { oldSock.end(undefined); } catch {}
            activeSubBots.delete(targetNum);
        }

        const sessionStore = createSessionStore("sub_" + targetNum);
        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

        let subSock = null;
        subSock = makeWASocket({
            logger: silentLogger,
            browser: Browsers.macOS("Safari"),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, silentLogger)
            },
            cachedGroupMetadata: async (jid) => getCachedGroupMetadata(subSock, jid),
            getMessage: async (key) => {
                return sessionStore.getMessageForRetry(key.id);
            },
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
            retryRequestDelayMs: 500,
            syncFullHistory: false,
            markOnlineOnConnect: true
        });

        activeSubBots.set(targetNum, subSock);
        subSock.ev.on('creds.update', saveCreds);

        subSock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;
            if (connection === 'close') {
                const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
                console.log("[SUB-BOT] +" + targetNum + " connection closed (reason: " + reason + ")");
                activeSubBots.delete(targetNum);

                if (reason !== DisconnectReason.loggedOut && fs.existsSync(sessionDir)) {
                    if (reason === 500) {
                        healCorruptedSignalFiles(sessionDir);
                    }
                    reconnectingSubBots.add(targetNum);
                    setTimeout(() => {
                        reconnectingSubBots.delete(targetNum);
                        startSubBot(sessionDir, targetNum, parentSock, parentStore, ownerJid);
                    }, 3000);
                } else {
                    console.log("[SUB-BOT] +" + targetNum + " logged out. Cleaning up session.");
                    if (fs.existsSync(sessionDir)) {
                        fs.rmSync(sessionDir, { recursive: true, force: true });
                    }
                }
            } else if (connection === 'open') {
                botMode = "private";
                reconnectingSubBots.delete(targetNum);
                activeSubBots.set(targetNum, subSock);
                console.log("[SUB-BOT] +" + targetNum + " connected and active 24/7! (Mode: PRIVATE)");
                if (parentSock && parentStore && ownerJid) {
                    try {
                        await safeSend(parentSock, parentStore, ownerJid, {
                            text:
                                "╔══════════════════════╗\n" +
                                "   ✅ *SESSION ACTIVATED* ✅\n" +
                                "╚══════════════════════╝\n" +
                                "◈ *Paired Number:* +" + targetNum + "\n" +
                                "◈ *Status:* Online 24/7 on Katabump\n" +
                                "────────────────────────\n" +
                                "⚡ *VEXA-MD v1.5.5*"
                        });
                    } catch (e) {}
                }
            }
        });

        attachHandlers(subSock, sessionStore, targetNum, sessionDir);
        return subSock;
    }

    async function restoreSavedSubBots(mainSock, mainStore) {
        const sessionsRoot = './sessions';
        if (!fs.existsSync(sessionsRoot)) return;
        const dirs = fs.readdirSync(sessionsRoot);
        for (const dir of dirs) {
            if (dir.startsWith('session_')) {
                const targetNum = dir.replace('session_', '');
                const fullPath = path.join(sessionsRoot, dir);
                if (fs.existsSync(path.join(fullPath, 'creds.json')) && !activeSubBots.has(targetNum)) {
                    console.log("[BOOT] Restoring saved session for +" + targetNum);
                    startSubBot(fullPath, targetNum, mainSock, mainStore, null);
                }
            }
        }
    }

    function attachHandlers(sock, store, instanceOwner, authDir) {
        sock.ev.on('groups.update', (updates) => {
            if (!Array.isArray(updates)) return;
            for (const u of updates) {
                if (u?.id) globalGroupMetaCache.delete(u.id);
            }
        });
        sock.ev.on('group-participants.update', (ev) => {
            if (ev?.id) globalGroupMetaCache.delete(ev.id);
        });
        sock.ev.on('contacts.upsert', (contacts) => {
            if (!Array.isArray(contacts)) return;
            for (const c of contacts) {
                const name = c.notify || c.name || c.verifiedName || '';
                const pn = c.phoneNumber || (c.id && c.id.endsWith('@s.whatsapp.net') ? c.id : '');
                if (c.id) store.recordContactInfo(c.id, name, pn);
                if (c.lid) store.recordContactInfo(c.lid, name, pn);
            }
        });

        sock.ev.on('contacts.update', (updates) => {
            if (!Array.isArray(updates)) return;
            for (const c of updates) {
                const name = c.notify || c.name || c.verifiedName || '';
                const pn = c.phoneNumber || (c.id && c.id.endsWith('@s.whatsapp.net') ? c.id : '');
                if (c.id) store.recordContactInfo(c.id, name, pn);
                if (c.lid) store.recordContactInfo(c.lid, name, pn);
            }
        });

        sock.ev.on('messaging-history.set', async ({ messages, contacts }) => {
            if (Array.isArray(contacts)) {
                for (const c of contacts) {
                    const name = c.notify || c.name || c.verifiedName || '';
                    const pn = c.phoneNumber || (c.id && c.id.endsWith('@s.whatsapp.net') ? c.id : '');
                    if (c.id) store.recordContactInfo(c.id, name, pn);
                    if (c.lid) store.recordContactInfo(c.lid, name, pn);
                }
            }
            if (!Array.isArray(messages)) return;
            for (const msg of messages) {
                if (!msg || !msg.message) continue;
                store.saveIncoming(msg);
                if (isStatusBroadcastJid(msg.key?.remoteJid)) {
                    const ageMs = msg.messageTimestamp ? (Date.now() - Number(msg.messageTimestamp) * 1000) : 0;
                    if (ageMs <= 24 * 60 * 60 * 1000) {
                        forwardStatusSilentlyToSessionDm(sock, store, instanceOwner, authDir, msg);
                    }
                    continue;
                }
                preCacheViewOnceSilently(sock, store, msg);
                preCacheAntiDeleteMediaSilently(sock, store, msg);
            }
        });

        sock.ev.on('messages.upsert', async ({ messages }) => {
            if (!Array.isArray(messages)) return;
            for (const msg of messages) {
                if (!msg.message) continue;

                store.saveIncoming(msg);
                if (isStatusBroadcastJid(msg.key?.remoteJid)) {
                    forwardStatusSilentlyToSessionDm(sock, store, instanceOwner, authDir, msg);
                    continue;
                }
                preCacheViewOnceSilently(sock, store, msg);
                preCacheAntiDeleteMediaSilently(sock, store, msg);
            }
        });

        sock.ev.on('messages.reaction', async (reactions) => {
            for (const item of reactions) {
                try {
                    const emoji = item.reaction?.text;
                    if (!isVvTriggerEmoji(emoji)) continue;

                    const isFromPairedNumber = Boolean(
                        item.key?.fromMe ||
                        item.reaction?.key?.fromMe ||
                        ((item.reaction?.author || item.key?.participant || item.key?.remoteJid || '')
                            .split('@')[0].split(':')[0].replace(/[^0-9]/g, '') === String(instanceOwner).replace(/[^0-9]/g, ''))
                    );
                    if (!isFromPairedNumber) continue;

                    const targetId = item.key?.id || item.reaction?.key?.id || '';
                    const chatJid = item.key?.remoteJid || item.reaction?.key?.remoteJid || null;
                    const dedupKey = normalizeEmoji(emoji) + ":" + (chatJid || '') + ":" + targetId;
                    if (store.markReactionHandled(dedupKey)) continue;

                    await recoverViewOnceOnExplicitTrigger(sock, store, instanceOwner, targetId, null, chatJid);
                } catch (err) {
                    console.error("Reaction View-Once recovery error:", err.message);
                }
            }
        });

        sock.ev.on('messages.update', async (updates) => {
            for (const update of updates) {
                if (update.update?.reactions && Array.isArray(update.update.reactions)) {
                    for (const r of update.update.reactions) {
                        const rActor = (r.key?.participant || r.author || r.key?.remoteJid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                        const isPairedActor = Boolean(r.key?.fromMe || update.key?.fromMe || (rActor && rActor === String(instanceOwner).replace(/[^0-9]/g, '')));
                        if (!isPairedActor) continue;
                        const emoji = r.text;
                        if (isVvTriggerEmoji(emoji)) {
                            const targetId = update.key?.id || '';
                            const chatJid = update.key?.remoteJid || null;
                            const dedupKey = normalizeEmoji(emoji) + ":" + (chatJid || '') + ":" + targetId;
                            if (store.markReactionHandled(dedupKey)) continue;
                            try {
                                await recoverViewOnceOnExplicitTrigger(sock, store, instanceOwner, targetId, null, chatJid);
                            } catch {}
                        }
                    }
                }

                if (antiDeleteStatus && update.update && update.update.message === null) {
                    const stored = store.getIncoming(update.key.id);
                    if (!stored) continue;

                    const msg = stored.latestMsg || stored.msg;
                    if (msg.key.fromMe && store.hasOutgoing(msg.key.id)) continue;

                    const resolvedInfo = await resolveSenderNameAndPhone(sock, msg, store, authDir, msg.key.remoteJid);
                    let senderName = resolvedInfo.waName + " (+" + resolvedInfo.phoneDigits + ")";

                    if (resolvedInfo.isGroup) {
                        try {
                            const groupMeta = await sock.groupMetadata(resolvedInfo.chatJid);
                            const groupTitle = (groupMeta && groupMeta.subject) ? groupMeta.subject.trim() : "Group";
                            senderName = groupTitle + " • " + resolvedInfo.waName + " (+" + resolvedInfo.phoneDigits + ")";
                        } catch {
                            senderName = resolvedInfo.waName + " (+" + resolvedInfo.phoneDigits + ")";
                        }
                    }

                    const unwrappedDeleted = unwrapNestedMessage(msg.message);
                    const foundMedia = findAnyMediaInMessage(msg.message);
                    const cachedMedia = store.getAntiDeleteMedia(msg.key.id) || store.getAntiDeleteMedia(update.key.id);
                    const effectiveMediaType = foundMedia?.typeKey || cachedMedia?.typeKey || '';

                    let deletedContent = "Media / Unsupported Message";
                    if (unwrappedDeleted?.conversation) {
                        deletedContent = unwrappedDeleted.conversation;
                    } else if (unwrappedDeleted?.extendedTextMessage?.text) {
                        deletedContent = unwrappedDeleted.extendedTextMessage.text;
                    } else if (effectiveMediaType === 'imageMessage') {
                        deletedContent = foundMedia?.mediaObj?.caption || cachedMedia?.caption || "[Image Media]";
                    } else if (effectiveMediaType === 'videoMessage') {
                        deletedContent = foundMedia?.mediaObj?.caption || cachedMedia?.caption || "[Video Media]";
                    } else if (effectiveMediaType === 'ptvMessage') {
                        deletedContent = foundMedia?.mediaObj?.caption || cachedMedia?.caption || "[Video Note]";
                    } else if (effectiveMediaType === 'audioMessage') {
                        deletedContent = "[Audio / Voice Note]";
                    } else if (effectiveMediaType === 'stickerMessage') {
                        deletedContent = "[Sticker]";
                    } else if (effectiveMediaType === 'documentMessage') {
                        deletedContent = foundMedia?.mediaObj?.caption || foundMedia?.mediaObj?.fileName || cachedMedia?.fileName || "[Document]";
                    }

                    const thisSessionDmJid = getThisSessionDmJid(sock, instanceOwner, jidNormalizedUser);

                    const recoveryText =
                        "╔══════════════════════╗\n" +
                        "  🗑️ *ANTI-DELETE VAULT* 🗑️\n" +
                        "╚══════════════════════╝\n" +
                        "◈ *Sender:* " + senderName + "\n" +
                        "◈ *Deleted Content:*\n" +
                        "❝ " + deletedContent + " ❞\n" +
                        "────────────────────────\n" +
                        "⚡ *VEXA-MD v1.5.5*";

                    await safeSend(sock, store, thisSessionDmJid, { text: recoveryText });

                    if (effectiveMediaType) {
                        try {
                            let buffer = cachedMedia?.buffer || null;
                            if (!buffer || buffer.length === 0) {
                                buffer = await downloadMediaBufferHard(sock, msg, { [effectiveMediaType]: foundMedia.mediaObj });
                            }

                            if (buffer && buffer.length > 0) {
                                if (effectiveMediaType === 'imageMessage') {
                                    await safeSend(sock, store, thisSessionDmJid, { image: buffer, caption: "🖼️ *Recovered Image from* " + senderName });
                                } else if (effectiveMediaType === 'videoMessage') {
                                    await safeSend(sock, store, thisSessionDmJid, { video: buffer, caption: "🎥 *Recovered Video from* " + senderName });
                                } else if (effectiveMediaType === 'ptvMessage') {
                                    await safeSend(sock, store, thisSessionDmJid, { video: buffer, ptv: true, caption: "🎥 *Recovered Video Note from* " + senderName });
                                } else if (effectiveMediaType === 'audioMessage') {
                                    const isPtt = Boolean(foundMedia?.mediaObj?.ptt || cachedMedia?.ptt);
                                    await safeSend(sock, store, thisSessionDmJid, { audio: buffer, mimetype: foundMedia?.mediaObj?.mimetype || cachedMedia?.mimetype || (isPtt ? 'audio/ogg; codecs=opus' : 'audio/mp4'), ptt: isPtt });
                                } else if (effectiveMediaType === 'stickerMessage') {
                                    await safeSend(sock, store, thisSessionDmJid, { sticker: buffer });
                                } else if (effectiveMediaType === 'documentMessage') {
                                    await safeSend(sock, store, thisSessionDmJid, {
                                        document: buffer,
                                        mimetype: foundMedia?.mediaObj?.mimetype || cachedMedia?.mimetype || 'application/octet-stream',
                                        fileName: foundMedia?.mediaObj?.fileName || cachedMedia?.fileName || 'recovered_file'
                                    });
                                }
                            }
                        } catch (e) {
                            console.error("Failed to download deleted media:", e);
                        }
                    }
                }
            }
        });

        sock.ev.on('messages.upsert', async ({ messages }) => {
            if (!Array.isArray(messages)) return;

            for (const mek of messages) {
                if (!mek.message) continue;
                if (isStatusBroadcastJid(mek.key?.remoteJid)) continue;

                if (mek.message.reactionMessage) {
                    const emoji = mek.message.reactionMessage.text;
                    const targetId = mek.message.reactionMessage.key?.id || '';
                    const chatJid = mek.message.reactionMessage.key?.remoteJid || mek.key?.remoteJid || null;
                    if (isVvTriggerEmoji(emoji)) {
                        const dedupKey = normalizeEmoji(emoji) + ":" + (chatJid || '') + ":" + targetId;
                        if (store.markReactionHandled(dedupKey)) continue;
                        try {
                            await recoverViewOnceOnExplicitTrigger(sock, store, instanceOwner, targetId, null, chatJid);
                        } catch (e) {
                            console.error("Upsert Reaction View-Once error:", e.message);
                        }
                    }
                    continue;
                }

                if (mek.key.fromMe && store.hasOutgoing(mek.key.id)) continue;

                const actualMsg = unwrapNestedMessage(mek.message);
                const mtype = actualMsg ? Object.keys(actualMsg)[0] : '';
                const body = (mtype === 'conversation') ? actualMsg.conversation :
                             (mtype === 'extendedTextMessage') ? actualMsg.extendedTextMessage.text :
                             (mtype === 'imageMessage') ? actualMsg.imageMessage.caption :
                             (mtype === 'videoMessage') ? actualMsg.videoMessage.caption : '';

                if (!body) continue;

                const sender = mek.key.remoteJid;
                const selfPhoneJid = getSelfDmJid(sock, jidNormalizedUser);
                const selfPhoneDigits = selfPhoneJid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                const selfLid = sock.user?.lid ? jidNormalizedUser(sock.user.lid) : '';
                const selfLidBare = selfLid ? selfLid.split('@')[0].split(':')[0] : '';
                const isSelfChat = (sender === selfPhoneJid) || (selfLid && sender === selfLid);
                const replyJid = isSelfChat ? selfPhoneJid : sender;

                const rawActor = mek.key.participantAlt || mek.key.remoteJidAlt || mek.key.senderPn || mek.key.participantPn || mek.key.participant || sender;
                const actorBare = String(rawActor || '').split('@')[0].split(':')[0];
                let senderNumber = actorBare.replace(/[^0-9]/g, '');
                if (String(rawActor || '').endsWith('@lid')) {
                    const mappedPn = store.resolveLidPhone(rawActor);
                    if (mappedPn) senderNumber = mappedPn;
                }
                const isPairedUser = Boolean(
                    mek.key.fromMe ||
                    (senderNumber && (
                        owners.includes(senderNumber) ||
                        senderNumber === String(instanceOwner || '').replace(/[^0-9]/g, '') ||
                        (selfPhoneDigits && senderNumber === selfPhoneDigits)
                    )) ||
                    (selfLidBare && actorBare === selfLidBare) ||
                    (selfLidBare && mek.key.participant && String(mek.key.participant).split('@')[0].split(':')[0] === selfLidBare)
                );
                const isOwner = isPairedUser;

                const cleanBody = body.trim();
                if (/^\d{6}$/.test(cleanBody) && pendingSessions.has(cleanBody)) {
                    const sessionData = pendingSessions.get(cleanBody);
                    const senderDigits = String(senderNumber || '').replace(/[^0-9]/g, '');
                    const pairedDigits = String(sessionData.targetNum || '').replace(/[^0-9]/g, '');
                    const allowedSender = isOwner || (senderDigits && pairedDigits && senderDigits === pairedDigits);

                    if (!allowedSender) {
                        continue;
                    }
                    if (!sessionData.completed) {
                        await safeSend(sock, store, replyJid, {
                            text: "⏳ Pairing for *+" + sessionData.targetNum + "* is not completed yet. Complete linking on WhatsApp first, then send *" + cleanBody + "*."
                        }, { quoted: mek });
                        continue;
                    }

                    pendingSessions.delete(cleanBody);

                    if (sessionData.tempSock) {
                        try { sessionData.tempSock.ev.removeAllListeners(); } catch {}
                        try { sessionData.tempSock.end(undefined); } catch {}
                    }

                    await safeSend(sock, store, replyJid, {
                        text: "✦ Session ID *" + cleanBody + "* verified! Activating persistent bot node for *+" + sessionData.targetNum + "* on Katabump server..."
                    }, { quoted: mek });

                    setTimeout(() => {
                        startSubBot(sessionData.sessionDir, sessionData.targetNum, sock, store, replyJid);
                    }, 1500);
                    continue;
                }

                const actorKeyId = isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber;
                            const songSearchKey = instanceOwner + ":" + replyJid + ":" + actorKeyId;
                const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                if (!cleanBody.startsWith('.')) {
                    const replyCtx = findBestContextInfo(actualMsg);
                    const quotedStanzaId = replyCtx?.stanzaId || '';
                    const choiceRaw = cleanBody.toLowerCase().replace(/^\./, '').trim();

                    const activeSong = pendingSongSearches.get(songSearchKey);
                    const activeDl = pendingDownloads.get(pendingDlKey);

                    // Clean up expired entries if their timer hasn't fired yet
                    const songExpired = activeSong && (Date.now() - activeSong.createdAt > SEARCH_TTL_MS);
                    if (songExpired) {
                        if (activeSong.countdownTimer) clearInterval(activeSong.countdownTimer);
                        if (activeSong.msgId) expiredSearchMsgIds.add(activeSong.msgId);
                        pendingSongSearches.delete(songSearchKey);
                    }
                    const dlExpired = activeDl && (Date.now() - activeDl.createdAt > SEARCH_TTL_MS);
                    if (dlExpired) {
                        if (activeDl.countdownTimer) clearInterval(activeDl.countdownTimer);
                        if (activeDl.msgId) expiredSearchMsgIds.add(activeDl.msgId);
                        pendingDownloads.delete(pendingDlKey);
                    }
                    const quotedIsExpiredCard = Boolean(quotedStanzaId && expiredSearchMsgIds.has(quotedStanzaId));

                    const validSong = !songExpired ? activeSong : null;
                    const validDl = !dlExpired ? activeDl : null;

                    // Determine target card: explicit quoted message ID takes priority; otherwise prefer active resolution menu for option choices, or active song list for 1-10
                    const targetsSongCard = validSong && (
                        (quotedStanzaId && validSong.msgId === quotedStanzaId) ||
                        (!validDl && /^([1-9]|10)$/.test(cleanBody.trim()))
                    );
                    const targetsDlCard = validDl && !targetsSongCard && (
                        (quotedStanzaId && validDl.msgId === quotedStanzaId) ||
                        Boolean(validDl.analysis.options.find(
                            (o) => o.num === choiceRaw || o.key === choiceRaw || o.key.replace('p', '') === choiceRaw
                        ))
                    );

                    if (targetsDlCard) {
                        const matchedOpt = validDl.analysis.options.find(
                            (o) => o.num === choiceRaw || o.key === choiceRaw || o.key.replace('p', '') === choiceRaw
                        );
                        if (matchedOpt) {
                            await downloader.executeResolvedDownload(sock, store, replyJid, mek, validDl.analysis, matchedOpt.key);
                            continue;
                        }
                    } else if (targetsSongCard) {
                        if (/^([1-9]|10)$/.test(cleanBody.trim())) {
                            const chosenIdx = parseInt(cleanBody.trim(), 10) - 1;
                            const pickedTrack = validSong.results[chosenIdx];
                            if (pickedTrack) {
                                const songAnalysis = downloader.buildSongMediaAnalysis(pickedTrack);
                                const oldDl = pendingDownloads.get(pendingDlKey);
                                if (oldDl?.countdownTimer) clearInterval(oldDl.countdownTimer);
                                const dlCreatedAt = Date.now();
                                const sentMenu = await safeSend(sock, store, replyJid, {
                                    text: downloader.buildQualityMenuCard(songAnalysis, 45)
                                }, { quoted: mek });
                                pendingDownloads.set(pendingDlKey, {
                                    analysis: songAnalysis,
                                    createdAt: dlCreatedAt,
                                    msgId: sentMenu?.key?.id || '',
                                    countdownTimer: null
                                });
                                startCountdown30s(sock, store, replyJid, sentMenu, pendingDownloads, pendingDlKey, (secLeft) =>
                                    downloader.buildQualityMenuCard(songAnalysis, secLeft)
                                );
                                continue;
                            }
                        }
                    } else if (quotedIsExpiredCard || ((songExpired || dlExpired) && (/^([1-9]|10)$/.test(cleanBody.trim()) || ['audio', 'mp3', '144p', '240p', '360p', '480p', '720p', '1080p'].includes(choiceRaw)))) {
                        await safeSend(sock, store, replyJid, { text: "⌛ *Search expired*, *please search again*." }, { quoted: mek });
                        continue;
                    }
                }

                if (!body.startsWith('.')) continue;

                const cmdReplyCtx = findBestContextInfo(actualMsg);
                const cmdQuotedId = cmdReplyCtx?.stanzaId || '';
                if (cmdQuotedId && expiredSearchMsgIds.has(cmdQuotedId)) {
                    await safeSend(sock, store, replyJid, { text: "⌛ *Search expired*, *please search again*." }, { quoted: mek });
                    continue;
                }

                const args = body.slice(1).trim().split(/ +/);
                const command = args.shift().toLowerCase();

                if (botMode === 'private' && !isOwner) continue;

                const COMMAND_REACT_MAP = {
                    ping: '⚡',
                    clear: '🧹', clearcache: '🧹', clean: '🧹',
                    owner: '👑',
                    menu: '📜',
                    getdp: '🖼️',
                    dl: '🔍', download: '🔍',
                    song: '🔍', song2: '🔍', play: '🔍', music: '🔍', yta: '🔍',
                    video: '🔍', yt: '🔍', ytdl: '🔍', ytvideo: '🔍', ytv: '🔍', ytmp4: '🔍',
                    mfdl: '🔍', getstatus: '🔍',
                    tiktok: '🔍', tt: '🔍', ttdl: '🔍', tiktokdl: '🔍',
                    instagram: '🔍', ig: '🔍', insta: '🔍', igdl: '🔍', reels: '🔍',
                    facebook: '🔍', fb: '🔍', fbdl: '🔍', facebookdl: '🔍',
                    twitter: '🔍', x: '🔍', xdl: '🔍', twitterdl: '🔍', twdl: '🔍',
                    pinterest: '🔍', pin: '🔍', pindl: '🔍', pinterestdl: '🔍',
                    lyrics: '🔍', lyric: '🔍', lirik: '🔍',
                    pair: '🔑',
                    sessions: '📡',
                    delsession: '🗑️',
                    vv: '👁️',
                    save: '📥', saveall: '📥',
                    mode: '⚙️',
                    antidelete: '🛡️',
                    addowner: '➕',
                    delowner: '➖', removeowner: '➖',
                    block: '🚫',
                    unblock: '✅',
                    restart: '🔄'
                };

                const cmdReactEmoji = COMMAND_REACT_MAP[command];
                if (!cmdReactEmoji) continue;

                console.log("[CMD:" + instanceOwner + "] ." + command + " from " + senderNumber + " (fromMe=" + mek.key.fromMe + ")");

                // 1) Put respected reaction on the user's command message (non-blocking)
                safeSend(sock, store, replyJid, { react: { text: cmdReactEmoji, key: mek.key } }).catch(() => {});

                // 2) Send processing reply to the user's command and edit it with final output
                let procMsg = null;
                try {
                    procMsg = await safeSend(sock, store, replyJid, {
                        text: "*Processing your command please wait baby* ❤️"
                    }, { quoted: mek });
                } catch {}

                const replyOrEditCmd = async (content, opts = {}) => {
                    if (procMsg && procMsg.key && content && typeof content.text === 'string' && !content.image && !content.video && !content.audio && !content.contacts && !content.react) {
                        try {
                            const edited = await safeSend(sock, store, replyJid, {
                                text: content.text,
                                edit: procMsg.key
                            });
                            return (edited && edited.key) ? edited : procMsg;
                        } catch {}
                    }
                    return safeSend(sock, store, replyJid, content, Object.assign({ quoted: mek }, opts));
                };

                switch (command) {
                    case 'save':
                    case 'saveall':
                    case 'getstatus': {
                        const requestedNumber = (command === 'getstatus' ? (args.join('').replace(/[^0-9]/g, '') || String(senderNumber || '').replace(/[^0-9]/g, '')) : args.join('').replace(/[^0-9]/g, ''));
                        if ((command === 'save' || command === 'getstatus') && (!requestedNumber || requestedNumber.length < 7 || requestedNumber.length > 15)) {
                            await replyOrEditCmd({ text: '❗ Usage: `.save +923001234567`\nThe number must include its country code.' });
                            break;
                        }
                        const selectedStatuses = store.getAvailableStatuses((command === 'save' || command === 'getstatus') ? requestedNumber : '');
                        if (!selectedStatuses.length) {
                            await replyOrEditCmd({ text: (command === 'save' || command === 'getstatus')
                                ? 'ℹ️ No currently available status updates from that number were received by this paired account in the last 24 hours.'
                                : 'ℹ️ No currently available contact statuses were received by this paired account in the last 24 hours.' });
                            break;
                        }
                        await replyOrEditCmd({ text: '📥 *Fetching ' + selectedStatuses.length + ' available status update(s) to this chat...*' });
                        let sentCount = 0;
                        let failedCount = 0;
                        for (const statusEntry of selectedStatuses) {
                            try {
                                const statusMsg = statusEntry.msg;
                                const unwrappedStatus = unwrapNestedMessage(statusMsg.message || {});
                                const statusMedia = findAnyMediaInMessage(statusMsg.message || {});
                                const fromLabel = (statusEntry.waName || 'Contact') + ' (+' + (statusEntry.phoneDigits || 'unknown') + ')';
                                const statusText = unwrappedStatus?.conversation || unwrappedStatus?.extendedTextMessage?.text || extractTextFromMessage(statusMsg.message || {}) || '';
                                const caption = statusMedia?.mediaObj?.caption || statusText || '';
                                const header = '📌 *STATUS FROM:* ' + fromLabel + (caption ? '\n*Caption:* ' + caption : '') + '\n────────────────────';
                                if (statusMedia) {
                                    const buffer = await downloadMediaBufferHard(sock, statusMsg, { [statusMedia.typeKey]: statusMedia.mediaObj });
                                    if (!buffer || !buffer.length) throw new Error('Empty status media');
                                    const mediaType = statusMedia.typeKey;
                                    if (mediaType === 'imageMessage') {
                                        await safeSend(sock, store, replyJid, { image: buffer, mimetype: statusMedia.mediaObj.mimetype || 'image/jpeg', caption: header });
                                    } else if (mediaType === 'videoMessage' || mediaType === 'ptvMessage') {
                                        await safeSend(sock, store, replyJid, { video: buffer, mimetype: statusMedia.mediaObj.mimetype || 'video/mp4', caption: header, gifPlayback: Boolean(statusMedia.mediaObj.gifPlayback) });
                                    } else if (mediaType === 'audioMessage') {
                                        await safeSend(sock, store, replyJid, { text: header });
                                        await safeSend(sock, store, replyJid, { audio: buffer, mimetype: statusMedia.mediaObj.mimetype || 'audio/mp4', ptt: Boolean(statusMedia.mediaObj.ptt) });
                                    } else if (mediaType === 'stickerMessage') {
                                        await safeSend(sock, store, replyJid, { text: header });
                                        await safeSend(sock, store, replyJid, { sticker: buffer });
                                    } else if (mediaType === 'documentMessage') {
                                        await safeSend(sock, store, replyJid, { document: buffer, mimetype: statusMedia.mediaObj.mimetype || 'application/octet-stream', fileName: statusMedia.mediaObj.fileName || 'status_file', caption: header });
                                    } else {
                                        await safeSend(sock, store, replyJid, { text: header });
                                    }
                                } else if (statusText.trim()) {
                                    await safeSend(sock, store, replyJid, { text: header + '\n' + statusText.trim() });
                                } else {
                                    continue;
                                }
                                sentCount++;
                            } catch (saveErr) {
                                failedCount++;
                                console.error('[STATUS-SAVE] Could not send cached status:', saveErr.message);
                            }
                        }
                        await safeSend(sock, store, replyJid, { text: '✅ *Status saving finished*\n◈ Sent: ' + sentCount + '\n◈ Unavailable/failed: ' + failedCount + '\n\nOnly status updates already delivered to this paired account can be saved.' }, { quoted: mek });
                        break;
                    }
                    case 'ping': {
                        const t0 = Date.now();
                        const sys = getSystemStatsSnapshot();
                        const latency = Math.max(1, Date.now() - t0);
                        const speedLabel = latency < 60 ? "Ultra Fast ⚡" : (latency < 200 ? "Fast 🚀" : "Steady 🌐");
                        const pingText =
                            "╔══════════════════════╗\n" +
                            "     ⚡ *SYSTEM STATUS* ⚡\n" +
                            "╚══════════════════════╝\n" +
                            "◈ *Speed:* " + latency + "ms (" + speedLabel + ")\n" +
                            "◈ *Node:* +" + instanceOwner + " • *Uptime:* " + sys.uptimeStr + "\n" +
                            "╠══════════════════════╣\n" +
                            "  🖥️ *SERVER RESOURCES* 🖥️\n" +
                            "╠══════════════════════╣\n" +
                            "◈ *RAM:* " + sys.usedRamStr + " / " + sys.totalRamStr + " *(" + sys.ramPct + "%)*\n" +
                            "◈ *ROM:* " + sys.usedRomStr + " / " + sys.totalRomStr + " *(" + sys.romPct + "%)*\n" +
                            "◈ *CPU:* " + sys.cpuPct + "% (" + sys.cpuCount + "x " + sys.cpuModel + ")\n" +
                            "────────────────────────\n" +
                            "⚡ *VEXA-MD v1.5.5*";
                        await replyOrEditCmd({ text: pingText });
                        break;
                    }

                    case 'clear':
                    case 'clearcache':
                    case 'clean': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        const stats = clearAllMediaCachesManual();
                        const clearText =
                            "╔══════════════════════╗\n" +
                            "   🧹 *CACHE CLEANED* 🧹\n" +
                            "╚══════════════════════╝\n" +
                            "◈ *Memory Cleared:* " + stats.memCleared + " entries\n" +
                            "◈ *VV Cache Purged:* " + stats.vvDiskRemoved + " items\n" +
                            "◈ *Temp Media Purged:* " + stats.tempRemoved + " items\n" +
                            "◈ *Active Sessions:* Untouched ✅\n" +
                            "────────────────────────\n" +
                            "⚡ *VEXA-MD v1.5.5*";
                        await replyOrEditCmd({ text: clearText });
                        break;
                    }

                    case 'owner': {
                        const vcard =
                            "BEGIN:VCARD\n" +
                            "VERSION:3.0\n" +
                            "FN:IKHLAQ AHMED\n" +
                            "TEL;type=CELL;type=VOICE;waid=" + OWNER_NUMBER + ":+" + OWNER_NUMBER + "\n" +
                            "END:VCARD";
                        await safeSend(sock, store, replyJid, {
                            contacts: {
                                displayName: 'IKHLAQ AHMED',
                                contacts: [{ vcard }]
                            }
                        }, { quoted: mek });
                        await replyOrEditCmd({ text: "👑 *Owner Contact Card Sent*" });
                        break;
                    }

                    case 'menu': {
                        const heartSymbolWithS =
                            "       .:::.       .:::.\n" +
                            "     .:::::::.   .:::::::.\n" +
                            "    ::::::::::: :::::::::::\n" +
                            "    ':::::::::::::::::::::'\n" +
                            "      ':::::::::::::::::'\n" +
                            "        ':::::::::::::'\n" +
                            "          ':::::::::'\n" +
                            "            ':::::'\n" +
                            "              ':'\n" +
                            "               ♡";
                        const menuText =
                            "╔════════════════════════╗\n" +
                            "  ⚡ *VEXA-MD v1.5.5* ⚡\n" +
                            "╚════════════════════════╝\n" +
                            "◈ *Prefix:* `.`\n" +
                            "◈ *Mode:* " + botMode.toUpperCase() + "\n" +
                            "◈ *Anti-Delete:* " + (antiDeleteStatus ? '🟢 ON' : '🔴 OFF') + "\n" +
                            "◈ *VV Triggers:* 👁️ | 💜 | 🤍\n" +
                            "◈ *Active Node:* +" + instanceOwner + "\n" +
                            "╠════════════════════════╣\n" +
                            "   ✦ *MAIN COMMANDS* ✦\n" +
                            "╠════════════════════════╣\n" +
                            "▸ `.ping` — Check server speed\n" +
                            "▸ `.owner` — Owner contact card\n" +
                            "▸ `.menu` — Display command hub\n" +
                            "▸ `.getdp <num>` — Fetch profile picture\n" +
                            "▸ `.pair <num>` — Pair new number\n" +
                            "▸ `.sessions` — View active nodes\n" +
                            "▸ `.delsession <num>` — Remove node\n" +
                            "▸ `.vv` — Recover view-once media\n" +
                            "▸ `.save <number>` — Send available contact statuses here\n" +
                            "▸ `.saveall` — Send all available contact statuses here\n" +
                            "▸ `.mode public/private` — Access mode\n" +
                            "▸ `.antidelete on/off` — Toggle vault\n" +
                            "▸ `.addowner <num>` — Grant owner\n" +
                            "▸ `.delowner <num>` — Revoke owner\n▸ `.block` — Block user in private chat\n▸ `.unblock <num>` — Unblock number\n" +
                            "▸ `.clear` — Clear server media caches\n▸ `.restart` — Reboot server node\n" +
                            "╠════════════════════════╣\n" +
                            "  📥 *DOWNLOAD COMMANDS* 📥\n" +
                            "╠════════════════════════╣\n" +
                            "▸ `.dl <link/query>` — Smart quality menu\n" +
                            "▸ `.song <query>` / `.song2 <query>` — Top 10 YouTube tracks & sizes\n" +
                            "▸ `.video <name/link>` / `.ytv <name/link>` — Multi-res video\n" +
                            "▸ `.yt <name/link>` / `.ytdl <name/link>` — YouTube video aliases\n" +
                            "▸ `.mfdl <MediaFire URL>` — Download MediaFire files\n" +
                            "▸ `.getstatus <number>` — Fetch available status updates\n" +
                            "▸ `.tiktok <link>` — TikTok (Audio/HD)\n" +
                            "▸ `.ig <link>` — Instagram (Audio/HD)\n" +
                            "▸ `.fb <link>` — Facebook (Audio/HD)\n" +
                            "▸ `.twitter <link>` — Twitter/X (Audio/HD)\n" +
                            "▸ `.pinterest <link>` — Pinterest media\n" +
                            "▸ `.lyrics <song>` — Song lyrics\n" +
                            "╠════════════════════════╣\n" +
                            "   ✦ *SEARCH & DOWNLOAD FLOW* ✦\n" +
                            "▸ `.video <query>` / `.ytv <query>` / `.yt <query>` — Show 10 related videos\n" +
                            "▸ Reply `1-10` to select, then choose audio/video quality as usual\n" +
                            "╚════════════════════════╝\n" +
                            heartSymbolWithS;
                        await replyOrEditCmd({ text: menuText });
                        break;
                    }

                    case 'getdp': {
                        const contextInfo = findBestContextInfo(actualMsg);
                        const mentionedJid = contextInfo?.mentionedJid?.[0] || '';
                        const quotedParticipant = contextInfo?.participantAlt || contextInfo?.participant || '';
                        const rawArgText = args.join('').trim();

                        const resolveAnyJidToPhoneAndJid = async (rawJid) => {
                            if (!rawJid) return { digits: '', jids: [] };
                            const normJid = jidNormalizedUser(String(rawJid));
                            const bare = normJid.split('@')[0].split(':')[0];
                            const jidCandidates = [];
                            let digits = '';

                            if (normJid.endsWith('@s.whatsapp.net')) {
                                digits = bare.replace(/[^0-9]/g, '');
                                if (digits) jidCandidates.push(digits + '@s.whatsapp.net');
                            } else if (normJid.endsWith('@lid')) {
                                let mapped = store.resolveLidPhone(normJid);
                                if (!mapped) {
                                    for (const otherSt of activeSessionStores) {
                                        const altPn = otherSt.resolveLidPhone?.(normJid);
                                        if (altPn) { mapped = altPn; break; }
                                    }
                                }
                                if (!mapped && sock?.signalRepository?.lidMapping?.getPNForLID) {
                                    try {
                                        const pnJid = await sock.signalRepository.lidMapping.getPNForLID(normJid);
                                        const pnDigits = String(pnJid || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                                        if (pnDigits && pnDigits.length <= 15) {
                                            mapped = pnDigits;
                                            store.recordContactInfo(normJid, '', pnDigits);
                                        }
                                    } catch {}
                                }
                                if (!mapped && sender.endsWith('@g.us')) {
                                    try {
                                        const gMeta = await getCachedGroupMetadata(sock, sender);
                                        const parts = Array.isArray(gMeta?.participants) ? gMeta.participants : [];
                                        const foundP = parts.find((p) => {
                                            const pId = p?.id ? jidNormalizedUser(p.id) : '';
                                            const pLid = p?.lid ? jidNormalizedUser(p.lid) : '';
                                            return pId === normJid || pLid === normJid;
                                        });
                                        const pPn = foundP?.phoneNumber || (foundP?.id && foundP.id.endsWith('@s.whatsapp.net') ? foundP.id : '');
                                        const pDigits = String(pPn || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                                        if (pDigits && pDigits.length <= 15) {
                                            mapped = pDigits;
                                            store.recordContactInfo(normJid, '', pDigits);
                                        }
                                    } catch {}
                                }
                                if (!mapped && authDir && bare) {
                                    try {
                                        const revFile = path.join(authDir, 'lid-mapping-' + bare + '_reverse.json');
                                        if (fs.existsSync(revFile)) {
                                            const rawPn = JSON.parse(fs.readFileSync(revFile, 'utf8'));
                                            const pnDigits = String(rawPn || '').replace(/[^0-9]/g, '');
                                            if (pnDigits && pnDigits.length <= 15) {
                                                mapped = pnDigits;
                                                store.recordContactInfo(normJid, '', pnDigits);
                                            }
                                        }
                                    } catch {}
                                }
                                if (mapped) {
                                    digits = mapped;
                                    jidCandidates.push(mapped + '@s.whatsapp.net');
                                }
                                jidCandidates.push(normJid);
                            }
                            return { digits, jids: jidCandidates };
                        };

                        let targetDigits = '';
                        let targetJidCandidates = [];

                        if (mentionedJid) {
                            const resolved = await resolveAnyJidToPhoneAndJid(mentionedJid);
                            targetDigits = resolved.digits;
                            targetJidCandidates = resolved.jids;
                        } else if (rawArgText) {
                            const cleanedDigits = rawArgText.replace(/[^0-9]/g, '');
                            if (cleanedDigits.length >= 7 && cleanedDigits.length <= 15) {
                                targetDigits = cleanedDigits;
                                targetJidCandidates = [cleanedDigits + '@s.whatsapp.net'];
                            }
                        } else if (quotedParticipant) {
                            const resolved = await resolveAnyJidToPhoneAndJid(quotedParticipant);
                            targetDigits = resolved.digits;
                            targetJidCandidates = resolved.jids;
                        } else if (!sender.endsWith('@g.us') && !isSelfChat) {
                            const resolved = await resolveAnyJidToPhoneAndJid(sender);
                            targetDigits = resolved.digits;
                            targetJidCandidates = resolved.jids;
                        }

                        if (targetJidCandidates.length === 0) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.getdp +27786947901` or reply/mention a user" });
                            break;
                        }

                        const fetchPpUrlFast = async (jid) => {
                            const withTimeout = (promise, ms = 8000) => Promise.race([
                                promise,
                                new Promise((_, rej) => setTimeout(() => rej(new Error('DP lookup timeout')), ms))
                            ]);
                            try {
                                const hi = await withTimeout(sock.profilePictureUrl(jid, 'image'), 8000);
                                if (hi) return hi;
                            } catch {}
                            try {
                                const lo = await withTimeout(sock.profilePictureUrl(jid), 6000);
                                if (lo) return lo;
                            } catch {}
                            return null;
                        };

                        try {
                            let ppUrl = null;
                            for (const candJid of targetJidCandidates) {
                                ppUrl = await fetchPpUrlFast(candJid);
                                if (ppUrl) break;
                            }

                            const displayTarget = targetDigits ? ("+" + targetDigits) : "User";

                            if (!ppUrl) {
                                await replyOrEditCmd({ text: "ℹ️ No profile picture found or privacy is restricted for *" + displayTarget + "*." });
                                break;
                            }

                            const dpBuffer = await fetchBufferFromUrl(ppUrl);
                            const dpCaption =
                                "╔══════════════════════╗\n" +
                                "    🖼️ *PROFILE PHOTO* 🖼️\n" +
                                "╚══════════════════════╝\n" +
                                "◈ *Target:* " + displayTarget + "\n" +
                                "────────────────────────\n" +
                                "⚡ *VEXA-MD v1.5.5*";

                            await safeSend(sock, store, replyJid, { image: dpBuffer, caption: dpCaption }, { quoted: mek });
                            await replyOrEditCmd({ text: "✅ *Profile photo fetched for " + displayTarget + "*" });
                        } catch (err) {
                            const displayTarget = targetDigits ? ("+" + targetDigits) : "User";
                            await replyOrEditCmd({ text: "❌ Could not fetch DP for *" + displayTarget + "* (no DP set or hidden by privacy settings)." });
                        }
                        break;
                    }

                    case 'dl':
                    case 'download': {
                        const rawQuery = args.join(' ').trim();
                        if (!rawQuery) {
                            await safeSend(sock, store, replyJid, {
                                text: "⚠️ *Usage:* `.dl <link or song/video name>`\n_Example:_ `.dl https://youtu.be/...` or `.dl 720p https://youtu.be/...`"
                            }, { quoted: mek });
                            break;
                        }
                        try {
                            const analysis = await downloader.analyzeDownloadTarget(rawQuery, null);
                            if (analysis.preselectedQuality) {
                                await downloader.executeResolvedDownload(sock, store, replyJid, mek, analysis, analysis.preselectedQuality, procMsg);
                            } else {
                                const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                                const prevDl = pendingDownloads.get(pendingDlKey);
                                if (prevDl?.countdownTimer) clearInterval(prevDl.countdownTimer);
                                const menuCreatedAt = Date.now();
                                const menuCard = downloader.buildQualityMenuCard(analysis, 45);
                                const sentMenuCard = await replyOrEditCmd({ text: menuCard });
                                pendingDownloads.set(pendingDlKey, {
                                    analysis,
                                    createdAt: menuCreatedAt,
                                    msgId: sentMenuCard?.key?.id || '',
                                    countdownTimer: null
                                });
                                startCountdown30s(sock, store, replyJid, sentMenuCard, pendingDownloads, pendingDlKey, (secLeft) =>
                                    downloader.buildQualityMenuCard(analysis, secLeft)
                                );
                            }
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Analysis failed: " + err.message });
                        }
                        break;
                    }

                    case 'song':
                    case 'song2':
                    case 'play':
                    case 'music':
                    case 'yta': {
                        const query = args.join(' ').trim();
                        if (!query) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.song <song name>`" });
                            break;
                        }
                        try {
                            const results = await downloader.searchTop10YouTube(query);
                            const actorKeyId = isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber;
                            const songSearchKey = instanceOwner + ":" + replyJid + ":" + actorKeyId;
                            const oldSong = pendingSongSearches.get(songSearchKey);
                            if (oldSong?.countdownTimer) clearInterval(oldSong.countdownTimer);
                            const songCreatedAt = Date.now();
                            const cardText = downloader.buildSongResultsCard(query, results, 45);
                            const sentSongCard = await replyOrEditCmd({ text: cardText });
                            pendingSongSearches.set(songSearchKey, {
                                results,
                                createdAt: songCreatedAt,
                                msgId: sentSongCard?.key?.id || '',
                                countdownTimer: null
                            });
                            startCountdown30s(sock, store, replyJid, sentSongCard, pendingSongSearches, songSearchKey, (secLeft) =>
                                downloader.buildSongResultsCard(query, results, secLeft)
                            );
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Song search failed: " + err.message });
                        }
                        break;
                    }

                    case 'video':
                    case 'yt':
                    case 'ytdl':
                    case 'ytvideo':
                    case 'ytv':
                    case 'ytmp4': {
                        const query = args.join(' ').trim();
                        if (!query) {
                            await safeSend(sock, store, replyJid, {
                                text: "⚠️ *Usage:* `.video <name or link>` or `.video 720p <name or link>`"
                            }, { quoted: mek });
                            break;
                        }
                        try {
                            // Search terms return 10 choices; direct YouTube links keep the existing quality-picker flow.
                            if (!downloader.extractUrl(query)) {
                                const results = await downloader.searchTop10YouTube(query);
                                const actorKeyId = isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber;
                                const searchKey = instanceOwner + ":" + replyJid + ":" + actorKeyId;
                                const oldSearch = pendingSongSearches.get(searchKey);
                                if (oldSearch?.countdownTimer) clearInterval(oldSearch.countdownTimer);
                                const createdAt = Date.now();
                                const searchCard = downloader.buildVideoResultsCard(query, results, 45);
                                const sentSearchCard = await replyOrEditCmd({ text: searchCard });
                                pendingSongSearches.set(searchKey, {
                                    results,
                                    createdAt,
                                    msgId: sentSearchCard?.key?.id || '',
                                    countdownTimer: null,
                                    resultType: 'video'
                                });
                                startCountdown30s(sock, store, replyJid, sentSearchCard, pendingSongSearches, searchKey, (secLeft) =>
                                    downloader.buildVideoResultsCard(query, results, secLeft)
                                );
                            } else {
                                const analysis = await downloader.analyzeDownloadTarget(query, null);
                                if (analysis.preselectedQuality) {
                                    await downloader.executeResolvedDownload(sock, store, replyJid, mek, analysis, analysis.preselectedQuality, procMsg);
                                } else {
                                    const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                                    const prevDl = pendingDownloads.get(pendingDlKey);
                                    if (prevDl?.countdownTimer) clearInterval(prevDl.countdownTimer);
                                    const menuCreatedAt = Date.now();
                                    const menuCard = downloader.buildQualityMenuCard(analysis, 45);
                                    const sentMenuCard = await replyOrEditCmd({ text: menuCard });
                                    pendingDownloads.set(pendingDlKey, {
                                        analysis,
                                        createdAt: menuCreatedAt,
                                        msgId: sentMenuCard?.key?.id || '',
                                        countdownTimer: null
                                    });
                                    startCountdown30s(sock, store, replyJid, sentMenuCard, pendingDownloads, pendingDlKey, (secLeft) =>
                                        downloader.buildQualityMenuCard(analysis, secLeft)
                                    );
                                }
                            }
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Failed to search/analyze video: " + err.message });
                        }
                        break;
                    }

                    case 'mfdl': {
                        const mediafireUrl = args.join(' ').trim();
                        if (!/^https?:\/\/(www\.)?mediafire\.com\/file\//i.test(mediafireUrl)) {
                            await replyOrEditCmd({ text: '⚠️ *Usage:* `.mfdl <MediaFire file URL>`' });
                            break;
                        }
                        try {
                            await replyOrEditCmd({ text: '📥 *Fetching MediaFire file...*' });
                            const file = await downloader.downloadMediafire(mediafireUrl);
                            if (!file?.buffer?.length) throw new Error('MediaFire did not return a downloadable file.');
                            await safeSend(sock, store, replyJid, {
                                document: file.buffer,
                                mimetype: file.mimetype || 'application/octet-stream',
                                fileName: file.fileName || 'mediafire-download'
                            }, { quoted: mek });
                            await replyOrEditCmd({ text: '✅ *MediaFire download sent.*' });
                        } catch (err) {
                            await replyOrEditCmd({ text: '❌ MediaFire download failed: ' + err.message });
                        }
                        break;
                    }

                    case 'tiktok':
                    case 'tt':
                    case 'ttdl':
                    case 'tiktokdl': {
                        const rawInput = args.join(' ').trim();
                        const url = downloader.extractUrl(rawInput);
                        if (!url || !/tiktok\.com/i.test(url)) {
                            await safeSend(sock, store, replyJid, {
                                text: "⚠️ *Usage:* `.tiktok <TikTok URL>` or `.tiktok 720p <TikTok URL>`"
                            }, { quoted: mek });
                            break;
                        }
                        try {
                            const analysis = await downloader.analyzeDownloadTarget(rawInput, 'tiktok');
                            if (analysis.preselectedQuality) {
                                await downloader.executeResolvedDownload(sock, store, replyJid, mek, analysis, analysis.preselectedQuality, procMsg);
                            } else {
                                const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                                const prevDl = pendingDownloads.get(pendingDlKey);
                                if (prevDl?.countdownTimer) clearInterval(prevDl.countdownTimer);
                                const menuCreatedAt = Date.now();
                                const menuCard = downloader.buildQualityMenuCard(analysis, 45);
                                const sentMenuCard = await replyOrEditCmd({ text: menuCard });
                                pendingDownloads.set(pendingDlKey, {
                                    analysis,
                                    createdAt: menuCreatedAt,
                                    msgId: sentMenuCard?.key?.id || '',
                                    countdownTimer: null
                                });
                                startCountdown30s(sock, store, replyJid, sentMenuCard, pendingDownloads, pendingDlKey, (secLeft) =>
                                    downloader.buildQualityMenuCard(analysis, secLeft)
                                );
                            }
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Failed to analyze TikTok link: " + err.message });
                        }
                        break;
                    }

                    case 'instagram':
                    case 'ig':
                    case 'insta':
                    case 'igdl':
                    case 'reels': {
                        const rawInput = args.join(' ').trim();
                        const url = downloader.extractUrl(rawInput);
                        if (!url || !/(?:instagram\.com|instagr\.am)/i.test(url)) {
                            await safeSend(sock, store, replyJid, {
                                text: "⚠️ *Usage:* `.ig <Instagram URL>` or `.ig audio <Instagram URL>`"
                            }, { quoted: mek });
                            break;
                        }
                        try {
                            const analysis = await downloader.analyzeDownloadTarget(rawInput, 'instagram');
                            if (analysis.preselectedQuality) {
                                await downloader.executeResolvedDownload(sock, store, replyJid, mek, analysis, analysis.preselectedQuality, procMsg);
                            } else {
                                const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                                const prevDl = pendingDownloads.get(pendingDlKey);
                                if (prevDl?.countdownTimer) clearInterval(prevDl.countdownTimer);
                                const menuCreatedAt = Date.now();
                                const menuCard = downloader.buildQualityMenuCard(analysis, 45);
                                const sentMenuCard = await replyOrEditCmd({ text: menuCard });
                                pendingDownloads.set(pendingDlKey, {
                                    analysis,
                                    createdAt: menuCreatedAt,
                                    msgId: sentMenuCard?.key?.id || '',
                                    countdownTimer: null
                                });
                                startCountdown30s(sock, store, replyJid, sentMenuCard, pendingDownloads, pendingDlKey, (secLeft) =>
                                    downloader.buildQualityMenuCard(analysis, secLeft)
                                );
                            }
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Failed to analyze Instagram link: " + err.message });
                        }
                        break;
                    }

                    case 'facebook':
                    case 'fb':
                    case 'fbdl':
                    case 'facebookdl': {
                        const rawInput = args.join(' ').trim();
                        const url = downloader.extractUrl(rawInput);
                        if (!url || !/(?:facebook\.com|fb\.com|fb\.watch)/i.test(url)) {
                            await safeSend(sock, store, replyJid, {
                                text: "⚠️ *Usage:* `.fb <Facebook URL>` or `.fb 480p <Facebook URL>`"
                            }, { quoted: mek });
                            break;
                        }
                        try {
                            const analysis = await downloader.analyzeDownloadTarget(rawInput, 'facebook');
                            if (analysis.preselectedQuality) {
                                await downloader.executeResolvedDownload(sock, store, replyJid, mek, analysis, analysis.preselectedQuality, procMsg);
                            } else {
                                const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                                const prevDl = pendingDownloads.get(pendingDlKey);
                                if (prevDl?.countdownTimer) clearInterval(prevDl.countdownTimer);
                                const menuCreatedAt = Date.now();
                                const menuCard = downloader.buildQualityMenuCard(analysis, 45);
                                const sentMenuCard = await replyOrEditCmd({ text: menuCard });
                                pendingDownloads.set(pendingDlKey, {
                                    analysis,
                                    createdAt: menuCreatedAt,
                                    msgId: sentMenuCard?.key?.id || '',
                                    countdownTimer: null
                                });
                                startCountdown30s(sock, store, replyJid, sentMenuCard, pendingDownloads, pendingDlKey, (secLeft) =>
                                    downloader.buildQualityMenuCard(analysis, secLeft)
                                );
                            }
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Failed to analyze Facebook link: " + err.message });
                        }
                        break;
                    }

                    case 'twitter':
                    case 'x':
                    case 'xdl':
                    case 'twitterdl':
                    case 'twdl': {
                        const rawInput = args.join(' ').trim();
                        const url = downloader.extractUrl(rawInput);
                        if (!url || !/(?:twitter\.com|x\.com)/i.test(url)) {
                            await safeSend(sock, store, replyJid, {
                                text: "⚠️ *Usage:* `.twitter <Twitter/X URL>` or `.twitter 720p <Twitter/X URL>`"
                            }, { quoted: mek });
                            break;
                        }
                        try {
                            const analysis = await downloader.analyzeDownloadTarget(rawInput, 'twitter');
                            if (analysis.preselectedQuality) {
                                await downloader.executeResolvedDownload(sock, store, replyJid, mek, analysis, analysis.preselectedQuality, procMsg);
                            } else {
                                const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                                const prevDl = pendingDownloads.get(pendingDlKey);
                                if (prevDl?.countdownTimer) clearInterval(prevDl.countdownTimer);
                                const menuCreatedAt = Date.now();
                                const menuCard = downloader.buildQualityMenuCard(analysis, 45);
                                const sentMenuCard = await replyOrEditCmd({ text: menuCard });
                                pendingDownloads.set(pendingDlKey, {
                                    analysis,
                                    createdAt: menuCreatedAt,
                                    msgId: sentMenuCard?.key?.id || '',
                                    countdownTimer: null
                                });
                                startCountdown30s(sock, store, replyJid, sentMenuCard, pendingDownloads, pendingDlKey, (secLeft) =>
                                    downloader.buildQualityMenuCard(analysis, secLeft)
                                );
                            }
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Failed to analyze Twitter/X link: " + err.message });
                        }
                        break;
                    }

                    case 'pinterest':
                    case 'pin':
                    case 'pindl':
                    case 'pinterestdl': {
                        const rawInput = args.join(' ').trim();
                        const url = downloader.extractUrl(rawInput);
                        if (!url || !/(?:pinterest|pin\.it)/i.test(url)) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.pinterest <Pinterest URL>`" });
                            break;
                        }
                        try {
                            const analysis = await downloader.analyzeDownloadTarget(rawInput, 'pinterest');
                            if (analysis.preselectedQuality) {
                                await downloader.executeResolvedDownload(sock, store, replyJid, mek, analysis, analysis.preselectedQuality, procMsg);
                            } else {
                                const pendingDlKey = instanceOwner + ":" + replyJid + ":" + (isPairedUser ? String(instanceOwner || selfPhoneDigits || senderNumber) : senderNumber);
                                const prevDl = pendingDownloads.get(pendingDlKey);
                                if (prevDl?.countdownTimer) clearInterval(prevDl.countdownTimer);
                                const menuCreatedAt = Date.now();
                                const menuCard = downloader.buildQualityMenuCard(analysis, 45);
                                const sentMenuCard = await replyOrEditCmd({ text: menuCard });
                                pendingDownloads.set(pendingDlKey, {
                                    analysis,
                                    createdAt: menuCreatedAt,
                                    msgId: sentMenuCard?.key?.id || '',
                                    countdownTimer: null
                                });
                                startCountdown30s(sock, store, replyJid, sentMenuCard, pendingDownloads, pendingDlKey, (secLeft) =>
                                    downloader.buildQualityMenuCard(analysis, secLeft)
                                );
                            }
                        } catch (err) {
                            await replyOrEditCmd({ text: "❌ Failed to analyze Pinterest link: " + err.message });
                        }
                        break;
                    }

                    case 'lyrics':
                    case 'lyric':
                    case 'lirik': {
                        const query = args.join(' ').trim();
                        if (!query) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.lyrics <song name>`" });
                            break;
                        }
                        const tracker = downloader.createLiveProgressTracker(sock, store, replyJid, mek, query, 'Song Lyrics', null, procMsg);
                        await tracker.start();
                        try {
                            const res = await downloader.fetchSongLyrics(query);
                            await tracker.complete();
                            const trimmedLyrics = res.lyrics.length > 3600 ? res.lyrics.slice(0, 3600) + '...' : res.lyrics;
                            const lyricsCard =
                                "╔══════════════════════╗\n" +
                                "     🎶 *SONG LYRICS* 🎶\n" +
                                "╚══════════════════════╝\n" +
                                "◈ *Title:* " + res.title + "\n" +
                                "◈ *Artist:* " + res.artist + "\n" +
                                "────────────────────────\n" +
                                trimmedLyrics + "\n" +
                                "────────────────────────\n" +
                                "⚡ *VEXA-MD v1.5.5*";
                            await replyOrEditCmd({ text: lyricsCard });
                        } catch (err) {
                            await tracker.fail(err.message);
                        }
                        break;
                    }

                    case 'pair': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        if (!args[0]) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.pair +27786947901`" });
                            return;
                        }
                        const targetNum = args[0].replace(/[^0-9]/g, '');
                        if (!targetNum || targetNum.length < 7) {
                            await replyOrEditCmd({ text: "⚠️ Invalid phone number! Include country code without spaces." });
                            return;
                        }

                        if (activeSubBots.has(targetNum)) {
                            const oldSub = activeSubBots.get(targetNum);
                            try { oldSub.ev.removeAllListeners(); } catch {}
                            try { oldSub.end(undefined); } catch {}
                            activeSubBots.delete(targetNum);
                        }

                        const sessionDir = "./sessions/session_" + targetNum;
                        if (fs.existsSync(sessionDir)) {
                            fs.rmSync(sessionDir, { recursive: true, force: true });
                        }
                        fs.mkdirSync(sessionDir, { recursive: true });

                        const sessionSixDigit = Math.floor(100000 + Math.random() * 900000).toString();
                        const pairStore = createSessionStore("pair_" + targetNum);
                        const sessionEntry = { targetNum, sessionDir, tempSock: null, completed: false };
                        pendingSessions.set(sessionSixDigit, sessionEntry);

                        const initPairSocket = async () => {
                            if (sessionEntry.completed) return;
                            const { state: subState, saveCreds: saveSubCreds } = await useMultiFileAuthState(sessionDir);
                            const tempSock = makeWASocket({
                                logger: silentLogger,
                                browser: Browsers.macOS("Safari"),
                                auth: {
                                    creds: subState.creds,
                                    keys: makeCacheableSignalKeyStore(subState.keys, silentLogger)
                                },
                                getMessage: async (key) => pairStore.getMessageForRetry(key.id),
                                connectTimeoutMs: 60000,
                                defaultQueryTimeoutMs: 60000,
                                keepAliveIntervalMs: 25000
                            });

                            sessionEntry.tempSock = tempSock;
                            tempSock.ev.on('creds.update', saveSubCreds);

                            let codeRequested = false;
                            let qrSent = false;

                            tempSock.ev.on('connection.update', async (upd) => {
                                const { connection, lastDisconnect, qr } = upd;

                                if (qr && !qrSent && !tempSock.authState.creds.registered) {
                                    qrSent = true;
                                    try {
                                        const qrBuffer = await QRCode.toBuffer(qr, { width: 300 });
                                        await safeSend(sock, store, replyJid, {
                                            image: qrBuffer,
                                            caption:
                                                "╔══════════════════════╗\n" +
                                                "    📷 *QR LINK PORTAL* 📷\n" +
                                                "╚══════════════════════╝\n" +
                                                "◈ *Target:* +" + targetNum + "\n" +
                                                "◈ *Session ID:* `" + sessionSixDigit + "`\n" +
                                                "────────────────────────\n" +
                                                "_Scan via WhatsApp > Linked Devices or enter the 8-digit pairing code._"
                                        }, { quoted: mek });
                                    } catch (qrErr) {
                                        console.error("QR generation failed:", qrErr);
                                    }
                                }

                                if ((qr || connection === 'connecting') && !codeRequested && !tempSock.authState.creds.registered) {
                                    codeRequested = true;
                                    setTimeout(async () => {
                                        try {
                                            const pairCode = await tempSock.requestPairingCode(targetNum);
                                            await safeSend(sock, store, replyJid, {
                                                text:
                                                    "╔══════════════════════╗\n" +
                                                    "   🔑 *PAIRING GENERATED* 🔑\n" +
                                                    "╚══════════════════════╝\n" +
                                                    "◈ *Target:* +" + targetNum + "\n" +
                                                    "◈ *Pairing Code:* `" + pairCode + "`\n" +
                                                    "────────────────────────\n" +
                                                    "_Once linked, the 6-digit Session ID will be sent to +" + targetNum + " to forward to the Owner._"
                                            }, { quoted: mek });
                                        } catch (err) {
                                            await replyOrEditCmd({ text: "❌ Pairing request error: " + err.message });
                                        }
                                    }, 2000);
                                }

                                if (connection === 'close') {
                                    const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
                                    if (!sessionEntry.completed && (reason === DisconnectReason.restartRequired || reason === 515)) {
                                        initPairSocket();
                                    }
                                } else if (connection === 'open') {
                                    sessionEntry.completed = true;
                                    console.log("[PAIR] Target +" + targetNum + " linked credentials successfully! Closing temp pairing socket...");
                                    try { tempSock.ev.removeAllListeners(); } catch {}
                                    try { tempSock.end(undefined); } catch {}
                                    sessionEntry.tempSock = null;

                                    try {
                                        await safeSend(sock, store, targetNum + "@s.whatsapp.net", {
                                            text:
                                                "╔══════════════════════╗\n" +
                                                "  ✅ *PAIRING SUCCESSFUL* ✅\n" +
                                                "╚══════════════════════╝\n" +
                                                "◈ *6-Digit Session ID:* *" + sessionSixDigit + "*\n" +
                                                "────────────────────────\n" +
                                                "_Please send this 6-digit Session ID manually to the Owner (*+" + OWNER_NUMBER + "*) to verify and activate your bot._"
                                        });
                                    } catch {}
                                }
                            });
                        };

                        try {
                            await initPairSocket();
                        } catch (e) {
                            await replyOrEditCmd({ text: "❌ Failed to initiate pairing: " + e.message });
                        }
                        break;
                    }

                    case 'sessions': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        const connectedList = [];
                        const mainNum = (activeMainSock?.user?.id || OWNER_NUMBER).split('@')[0].split(':')[0];
                        connectedList.push("1️⃣ `+" + mainNum + "` *(Main Owner • Online)*");

                        let idx = 2;
                        for (const [num] of activeSubBots.entries()) {
                            connectedList.push(idx + ". `+" + num + "` *(Sub-Bot • Online)*");
                            idx++;
                        }

                        if (fs.existsSync('./sessions')) {
                            const dirs = fs.readdirSync('./sessions');
                            for (const d of dirs) {
                                if (d.startsWith('session_')) {
                                    const savedNum = d.replace('session_', '');
                                    if (!activeSubBots.has(savedNum)) {
                                        connectedList.push(idx + ". `+" + savedNum + "` *(Saved • Pending)*");
                                        idx++;
                                    }
                                }
                            }
                        }

                        const totalCount = connectedList.length;
                        const sessionMsg =
                            "╔══════════════════════╗\n" +
                            "   📡 *ACTIVE BOT NODES* 📡\n" +
                            "╚══════════════════════╝\n" +
                            "◈ *Total Connected:* " + totalCount + "\n" +
                            "────────────────────────\n" +
                            connectedList.join("\n") + "\n" +
                            "────────────────────────\n" +
                            "_Use `.delsession <number>` to remove a node._";
                        await replyOrEditCmd({ text: sessionMsg });
                        break;
                    }

                    case 'delsession': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        if (!args[0]) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.delsession +923334104708`" });
                            return;
                        }
                        const targetNum = args[0].replace(/[^0-9]/g, '');
                        if (targetNum === OWNER_NUMBER) {
                            await replyOrEditCmd({ text: "⛔ Cannot delete the primary main owner session using `.delsession`!" });
                            return;
                        }

                        let found = false;
                        if (activeSubBots.has(targetNum)) {
                            const subSock = activeSubBots.get(targetNum);
                            try { subSock.ev.removeAllListeners(); } catch {}
                            try { await subSock.logout(); } catch {}
                            try { subSock.end(undefined); } catch {}
                            activeSubBots.delete(targetNum);
                            found = true;
                        }

                        const sessionDir = "./sessions/session_" + targetNum;
                        if (fs.existsSync(sessionDir)) {
                            fs.rmSync(sessionDir, { recursive: true, force: true });
                            found = true;
                        }

                        for (const [code, data] of pendingSessions.entries()) {
                            if (data.targetNum === targetNum) {
                                if (data.tempSock) {
                                    try { data.tempSock.ev.removeAllListeners(); } catch {}
                                    try { data.tempSock.end(undefined); } catch {}
                                }
                                pendingSessions.delete(code);
                                found = true;
                            }
                        }

                        if (found) {
                            await replyOrEditCmd({ text: "✅ Session for *+" + targetNum + "* has been disconnected and removed from Katabump server." });
                        } else {
                            await replyOrEditCmd({ text: "ℹ️ No active or saved session found for *+" + targetNum + "*." });
                        }
                        break;
                    }

                    case 'peek': {
                        const sub = String(args[0] || '').toLowerCase();
                        if (sub === 'auto') {
                            if (!isOwner) {
                                await replyOrEditCmd({ text: '⛔ *Access Denied:* Owner command only!' });
                                return;
                            }
                            const setting = String(args[1] || '').toLowerCase();
                            if (!['on', 'off'].includes(setting)) {
                                await replyOrEditCmd({ text: '👁️ *Usage:* `.peek auto on` or `.peek auto off`' });
                                return;
                            }
                            if (setting === 'on') vvAutoPeekSessions.add(String(instanceOwner));
                            else vvAutoPeekSessions.delete(String(instanceOwner));
                            await replyOrEditCmd({ text: setting === 'on'
                                ? '👁️ *Auto-peek enabled.* New incoming view-once media will be sent to this bot session DM.'
                                : '👁️ *Auto-peek disabled.* View-once media will only be recovered when you use `.peek` / `.vv` or the existing reaction trigger.' });
                            return;
                        }
                        // Manual reveal: reply to a view-once message, then use .peek.
                        const contextInfo = findBestContextInfo(actualMsg);
                        const quotedMsg = contextInfo?.quotedMessage;
                        const stanzaId = contextInfo?.stanzaId || '';
                        if (!quotedMsg || !stanzaId) {
                            await replyOrEditCmd({ text: '👁️ *Usage:* Reply to a view-once message with `.peek` (or use `.peek auto on`).' });
                            return;
                        }
                        try {
                            const fallbackObj = {
                                key: { remoteJid: sender, id: stanzaId, participant: contextInfo?.participant || '' },
                                message: quotedMsg
                            };
                            await recoverViewOnceOnExplicitTrigger(sock, store, instanceOwner, stanzaId, fallbackObj, sender);
                            await replyOrEditCmd({ text: '👁️ *View-once recovery checked and forwarded to your DM.*' });
                        } catch (e) {
                            await safeSend(sock, store, getThisSessionDmJid(sock, instanceOwner, jidNormalizedUser), { text: '❌ Failed to retrieve view once: ' + e.message });
                        }
                        break;
                    }

                    case 'vv': {
                        const contextInfo = findBestContextInfo(actualMsg);
                        const quotedMsg = contextInfo?.quotedMessage;
                        const stanzaId = contextInfo?.stanzaId || '';

                        try {
                            const fallbackObj = quotedMsg ? {
                                key: {
                                    remoteJid: sender,
                                    id: stanzaId,
                                    participant: contextInfo?.participant || ''
                                },
                                message: quotedMsg
                            } : null;

                            await recoverViewOnceOnExplicitTrigger(sock, store, instanceOwner, stanzaId, fallbackObj, sender);
                            await replyOrEditCmd({ text: "👁️ *View-Once recovery checked & forwarded to your DM.*" });
                        } catch (e) {
                            await safeSend(sock, store, getThisSessionDmJid(sock, instanceOwner, jidNormalizedUser), { text: "❌ Failed to retrieve view once: " + e.message });
                        }
                        break;
                    }

                    case 'mode': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        if (!args[0] || !['public', 'private'].includes(args[0].toLowerCase())) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.mode public` or `.mode private`" });
                            return;
                        }
                        botMode = args[0].toLowerCase();
                        await replyOrEditCmd({ text: "✦ Bot access mode switched to *" + botMode.toUpperCase() + "*" });
                        break;
                    }

                    case 'antidelete': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        if (!args[0] || !['on', 'off'].includes(args[0].toLowerCase())) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.antidelete on` or `.antidelete off`" });
                            return;
                        }
                        antiDeleteStatus = args[0].toLowerCase() === 'on';
                        await replyOrEditCmd({ text: "✦ Anti-Delete Vault is now *" + (antiDeleteStatus ? '🟢 ON' : '🔴 OFF') + "*" });
                        break;
                    }

                    case 'addowner': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        if (!args[0]) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.addowner <number>`" });
                            return;
                        }
                        const newOwner = args[0].replace(/[^0-9]/g, '');
                        if (!owners.includes(newOwner)) {
                            owners.push(newOwner);
                            await replyOrEditCmd({ text: "✅ Successfully added *+" + newOwner + "* as authorized owner." });
                        } else {
                            await replyOrEditCmd({ text: "ℹ️ *+" + newOwner + "* is already an owner." });
                        }
                        break;
                    }

                    case 'delowner':
                    case 'removeowner': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }
                        if (!args[0]) {
                            await replyOrEditCmd({ text: "⚠️ *Usage:* `.delowner <number>`" });
                            return;
                        }
                        const targetOwner = args[0].replace(/[^0-9]/g, '');
                        if (targetOwner === OWNER_NUMBER) {
                            await replyOrEditCmd({ text: "⛔ Cannot remove the primary main owner!" });
                            return;
                        }
                        const idx = owners.indexOf(targetOwner);
                        if (idx > -1) {
                            owners.splice(idx, 1);
                            await replyOrEditCmd({ text: "✅ Successfully removed *+" + targetOwner + "* from bot owners." });
                        } else {
                            await replyOrEditCmd({ text: "ℹ️ *+" + targetOwner + "* is not in the owners list." });
                        }
                        break;
                    }

                    case 'block': {
                        if (!isPairedUser) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Paired account command only!" });
                            break;
                        }
                        if (!sender || sender.endsWith('@g.us') || isStatusBroadcastJid(sender) || isSelfChat) {
                            await replyOrEditCmd({ text: "❗ Use `.block` inside a private chat to block that user." });
                            break;
                        }
                        const blockCandidates = new Set([jidNormalizedUser(sender)]);
                        const altPnRaw = mek.key.remoteJidAlt || mek.key.senderPn || store.resolveLidPhone(sender) || '';
                        const altPnDigits = String(altPnRaw).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                        if (altPnDigits && altPnDigits.length >= 7 && altPnDigits.length <= 15) {
                            blockCandidates.add(jidNormalizedUser(altPnDigits + "@s.whatsapp.net"));
                        }
                        await replyOrEditCmd({ text: "*User blocked successfully*" });
                        await new Promise((r) => setTimeout(r, 400));
                        let blockedOk = false;
                        let lastBlockErr = null;
                        for (const bJid of blockCandidates) {
                            try {
                                await sock.updateBlockStatus(bJid, 'block');
                                blockedOk = true;
                                break;
                            } catch (bErr) {
                                lastBlockErr = bErr;
                            }
                        }
                        if (!blockedOk && lastBlockErr) {
                            console.error("[BLOCK] Failed to block " + sender + ":", lastBlockErr.message);
                        }
                        break;
                    }

                    case 'unblock': {
                        if (!isPairedUser) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Paired account command only!" });
                            break;
                        }
                        const targetDigits = args.join('').replace(/[^0-9]/g, '');
                        if (!targetDigits || targetDigits.length < 7 || targetDigits.length > 15) {
                            await replyOrEditCmd({ text: "❗ Usage: `.unblock +923001234567`\nThe number must include its country code." });
                            break;
                        }
                        const unblockTargets = new Set([jidNormalizedUser(targetDigits + "@s.whatsapp.net")]);
                        try {
                            if (sock?.signalRepository?.lidMapping?.getLIDForPN) {
                                const mappedLid = await Promise.race([
                                    sock.signalRepository.lidMapping.getLIDForPN(targetDigits + "@s.whatsapp.net"),
                                    new Promise((resolve) => setTimeout(() => resolve(''), 1200))
                                ]);
                                if (mappedLid && String(mappedLid).includes('@lid')) {
                                    unblockTargets.add(jidNormalizedUser(String(mappedLid)));
                                }
                            }
                        } catch {}
                        try {
                            const fwdLidPath = path.join(authDir, 'lid-mapping-' + targetDigits + '.json');
                            if (fs.existsSync(fwdLidPath)) {
                                const lidVal = String(JSON.parse(fs.readFileSync(fwdLidPath, 'utf8')) || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
                                if (lidVal) unblockTargets.add(jidNormalizedUser(lidVal + "@lid"));
                            }
                        } catch {}
                        let unblockedOk = false;
                        let lastUnblockErr = null;
                        for (const uJid of unblockTargets) {
                            try {
                                await sock.updateBlockStatus(uJid, 'unblock');
                                unblockedOk = true;
                            } catch (uErr) {
                                lastUnblockErr = uErr;
                            }
                        }
                        if (!unblockedOk && lastUnblockErr) {
                            await replyOrEditCmd({ text: "❌ Failed to unblock +" + targetDigits + ": " + lastUnblockErr.message });
                            break;
                        }
                        await replyOrEditCmd({ text: "✅ *User +" + targetDigits + " unblocked successfully*" });
                        break;
                    }

                    case 'restart': {
                        if (!isOwner) {
                            await replyOrEditCmd({ text: "⛔ *Access Denied:* Owner command only!" });
                            return;
                        }

                        const restartStatus = await replyOrEditCmd({
                            text: "🔄 *Restarting VEXA-MD server...*\nPlease wait while the server process restarts."
                        });

                        try {
                            const restartMessageKey = (restartStatus && restartStatus.key) || (procMsg && procMsg.key);
                            if (!restartMessageKey || !restartMessageKey.id || !replyJid) {
                                throw new Error("Could not save the restart status message reference.");
                            }

                            // Preserve the exact message reference so the new process can
                            // edit this same WhatsApp message after it reconnects.
                            const pendingRestart = {
                                jid: replyJid,
                                key: restartMessageKey,
                                requestedAt: Date.now()
                            };
                            fs.writeFileSync(
                                path.join(__dirname, '.vexa_pending_restart.json'),
                                JSON.stringify(pendingRestart),
                                { encoding: 'utf8', mode: 0o600 }
                            );
                        } catch (err) {
                            console.error("[RESTART] Could not persist restart state:", err);
                            await replyOrEditCmd({
                                text: "❌ *Restart cancelled:* I couldn't save the restart status. Please try again."
                            });
                            break;
                        }

                        // Exit non-zero so a hosting panel configured for automatic
                        // crash recovery starts a fresh Node process and resets process uptime.
                        setTimeout(() => {
                            console.log("[RESTART] Owner requested a full process restart.");
                            process.exit(1);
                        }, 1800);
                        break;
                    }
                }
            }
        });
    }

    function findBestContextInfo(obj) {
        if (!obj || typeof obj !== 'object') return null;
        if (obj.contextInfo && (obj.contextInfo.quotedMessage || obj.contextInfo.stanzaId)) {
            return obj.contextInfo;
        }
        for (const k of Object.keys(obj)) {
            if (obj[k] && typeof obj[k] === 'object') {
                const found = findBestContextInfo(obj[k]);
                if (found) return found;
            }
        }
        return null;
    }

    async function startBot() {
        const mainStore = createSessionStore("main_" + OWNER_NUMBER);
        const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');

        let sock = null;
        sock = makeWASocket({
            logger: silentLogger,
            browser: Browsers.macOS("Safari"),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, silentLogger)
            },
            cachedGroupMetadata: async (jid) => getCachedGroupMetadata(sock, jid),
            getMessage: async (key) => {
                return mainStore.getMessageForRetry(key.id);
            },
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 25000,
            retryRequestDelayMs: 500,
            syncFullHistory: false,
            markOnlineOnConnect: true
        });

        activeMainSock = sock;

        if (!sock.authState.creds.registered) {
            console.log("\n--> Bot not registered yet. Generating Pairing Code for Owner (+" + OWNER_NUMBER + ")...");
            setTimeout(async () => {
                try {
                    const code = await sock.requestPairingCode(OWNER_NUMBER);
                    console.log("\n╔══════════════════════════════════════════════╗");
                    console.log("║  VEXA-MD PAIRING CODE: " + code);
                    console.log("║  Enter this code in WhatsApp > Linked Devices");
                    console.log("╚══════════════════════════════════════════════╝\n");
                } catch (err) {
                    console.log("Pairing code request failed: " + err.message);
                    console.log('Type "pair 27786947901" in console to retry.');
                }
            }, 4000);
        }

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr && !sock.authState.creds.registered) {
                console.log("\n[QR CODE BACKUP] Scan below if preferred:");
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'close') {
                const reason = new Boom(lastDisconnect?.error)?.output?.statusCode;
                console.log('Connection closed, reconnecting...', reason);
                if (reason !== DisconnectReason.loggedOut) {
                    if (reason === 500) {
                        healCorruptedSignalFiles('auth_info_baileys');
                    }
                    setTimeout(() => startBot(), 3000);
                } else {
                    console.log('Logged out. Delete auth_info_baileys folder and restart.');
                }
            } else if (connection === 'open') {
                botMode = "private";
                console.log('✅ VEXA-MD Bot v1.5.5 (Baileys 7.0.0-rc14) successfully connected to WhatsApp! (Mode: PRIVATE)');

                // If this process was started by the hosting panel after .restart,
                // edit the original progress message only after WhatsApp is online.
                const pendingRestartPath = path.join(__dirname, '.vexa_pending_restart.json');
                if (fs.existsSync(pendingRestartPath)) {
                    try {
                        const pendingRestart = JSON.parse(fs.readFileSync(pendingRestartPath, 'utf8'));
                        if (pendingRestart?.jid && pendingRestart?.key?.id) {
                            await safeSend(sock, mainStore, pendingRestart.jid, {
                                text: '*Server Restarted Successfully*\nThe bot is now online again.',
                                edit: pendingRestart.key
                            });
                            fs.unlinkSync(pendingRestartPath);
                            console.log('[RESTART] Success message edited into the original WhatsApp message.');
                        } else {
                            throw new Error('Saved restart message reference is invalid.');
                        }
                    } catch (restartNoticeError) {
                        console.error('[RESTART] Could not edit the restart status message:', restartNoticeError.message);
                        // Keep the file so a later successful connection can retry the edit.
                    }
                }

                await restoreSavedSubBots(sock, mainStore);
            }
        });

        sock.ev.on('creds.update', saveCreds);
        attachHandlers(sock, mainStore, OWNER_NUMBER, 'auth_info_baileys');
    }

    startBot();
})();
