// client.mjs — 3D 专辑墙（Folium homeTab 整页）
//
// 用官方 folium.registries.homeTabs 在首页导航末尾加一个整页；
// 页面里用 Three.js 把「播放队列里的真实专辑」排成带厚度的 3D 唱片盒。
//
// 数据：仅使用公开的 folium.playback.getQueue() / getState() 接口。
//       公开歌曲 DTO 的 album 是字符串（不是内部对象），且不包含封面/时长；
//       因此按专辑名分组，在线歌曲通过公开的 folium.omni.describeSong/getAlbum 取封面。
//       本地歌曲的公开 DTO 不含封面，按用户明确授权，使用只读桥接从宿主已有歌曲对象
//       读取 localCoverAssetId（host 源码 local.resolveCoverUrl = Uh(localCoverAssetId, 512)），
//       再拼成 folia-cover://asset/sha256%3A…?size=512；不修改该对象、队列、设置或文件。
//       本地生成封面仅作兜底。
//
// 全部写在自己的 container 里，不查询/改动宿主 DOM。
// 专辑详情页只调用官方播放接口切歌，不改动播放队列顺序、不改软件系统设置。
//
// 注意：Three.js 必须按需动态 import，不能顶层静态 import——
// 静态 import 一旦失败，整个 client.mjs 都加载不了，activate 不会执行，
// 首页标签根本不会出现，而且用户看不到任何提示。改成动态加载后，
// 即使 Three.js 出问题，标签也在、页面里会显示具体错误。

// ---- 内置示例封面（仅当队列里的真实专辑缺封面时兜底）----
const SAMPLE = [
  ['Aurora', 'Luna Fields'], ['Neon Nights', 'KAI'], ['Ocean Eyes', 'The Tides'],
  ['Forest Floor', 'Mira'], ['Sunset Blvd', 'Coastline'], ['Nebula', 'Starlight'],
  ['Desert Rose', 'Sahara'], ['Flower Boy', 'J. Reyes'], ['Mountain High', 'North'],
  ['Violet Hour', 'A. Moon'], ['Crimson', 'Red Velvet'], ['Azure', 'Blue June'],
  ['Golden Age', 'Sol'], ['Midnight', 'Nocturne'], ['Rose Garden', 'Elena'],
  ['Ember', 'Firelight'], ['Frost', 'Ivory'], ['Jade', 'Green Room'], ['Amber', 'Autumn'],
].map(([title, artist], i) => ({
  title, artist,
  cover: `https://picsum.photos/seed/albumwall-${i}/480/480`,
}));

// 把 Folium 里的文本字段统一归一成可读字符串。
// 宿主可能给字符串，也可能给 {name} / {title} / 对象数组；直接塞进
// textContent / 模板串会得到 "[object Object]"，这里一次性剥平。
function textOf(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    for (const k of ['name', 'title', 'artist', 'text', 'value']) {
      if (v[k] != null) { const s = textOf(v[k]); if (s) return s; }
    }
  }
  return '';
}

const label = (zh, en) => ({ 'zh-CN': zh, en });

// 页面上可见的版本标记：用于确认 Folia 实际运行的是哪一份代码
const MOD_VERSION = 'v34';

// 资源时间线默认只留 250 条，宿主 chunk 很容易被几百张封面图挤掉，
// 之后再也找不到它就取不到本地封面。所以模块一加载就扩容，并立刻抓一次。
const MOUNT_HOST_RE = /(FoliumMountHost-[A-Za-z0-9_-]+\.js)/;
const EARLY_MOUNT_HOST_URL = (() => {
  try {
    if (typeof performance === 'undefined') return '';
    if (typeof performance.setResourceTimingBufferSize === 'function') {
      performance.setResourceTimingBufferSize(8000);
    }
    const entries = performance.getEntriesByType ? (performance.getEntriesByType('resource') || []) : [];
    const hit = entries.find(e => typeof e.name === 'string' && MOUNT_HOST_RE.test(e.name));
    return hit ? hit.name : '';
  } catch (_) { return ''; }
})();

// Three.js 动态加载（只加载一次）
let threePromise = null;
function loadThree() {
  if (!threePromise) threePromise = import('./vendor/three.module.js');
  return threePromise;
}

// 读取当前播放队列（每次调用都通过公开 API 拿最新状态，并分页读全）。
// 不使用 folium.internals：它是宿主私有实现，Folium 2 已移除该入口。
function readQueue(folium) {
  return readPublicDtos(folium) || [];
}

// 兼容公开 DTO 的 album 字符串，以及未来可能提供的 {id,name/title} 对象。
function albumNameOf(song) {
  const al = song && song.album;
  return textOf(typeof al === 'string' ? al : (al && (al.name || al.title)));
}

// 专辑分组 key：公开 DTO 没有专辑 ID，因此以专辑名分组。
function albumKeyOf(song) {
  const name = albumNameOf(song);
  return name ? `name:${name}` : null;
}

// 公开播放接口不返回封面；按专辑名/艺人生成稳定的本地专辑封面（仅兜底）。
function generatedAlbumCover(title, artist) {
  try {
    let hash = 0;
    const seed = `${title}|${artist}`;
    for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
    const hue = hash % 360;
    const c = document.createElement('canvas');
    c.width = c.height = 480;
    const x = c.getContext('2d');
    const grad = x.createLinearGradient(0, 0, 480, 480);
    grad.addColorStop(0, `hsl(${hue},52%,48%)`);
    grad.addColorStop(1, `hsl(${(hue + 55) % 360},46%,24%)`);
    x.fillStyle = grad; x.fillRect(0, 0, 480, 480);
    x.fillStyle = 'rgba(255,255,255,.14)';
    x.beginPath(); x.arc(380, 90, 180, 0, Math.PI * 2); x.fill();
    x.fillStyle = 'rgba(255,255,255,.92)';
    x.textAlign = 'center';
    x.font = '700 34px sans-serif';
    const chars = Array.from(title || '未知专辑');
    const lines = chars.length > 12 ? [chars.slice(0, 12).join(''), chars.slice(12, 24).join('')] : [chars.join('')];
    lines.forEach((line, i) => x.fillText(line, 240, 250 + i * 46, 410));
    x.font = '500 20px sans-serif'; x.fillStyle = 'rgba(255,255,255,.72)';
    x.fillText((artist || '').slice(0, 28), 240, 330, 410);
    return c.toDataURL('image/png');
  } catch (_) { return ''; }
}

// 取真实专辑：播放队列按专辑名分组，并保留一首代表歌曲用于公开接口补全封面。
function readAlbums(folium) {
  const groups = [];
  const seen = new Map();
  try {
    for (const s of readQueue(folium)) {
      const key = albumKeyOf(s);
      if (!key || seen.has(key)) continue;
      const name = albumNameOf(s);
      const artist = textOf(s.artist || (Array.isArray(s.artists) ? s.artists[0] : ''));
      const directCover = coverUrlOf(s.album) || coverUrlOf(s);
      const fallbackCover = generatedAlbumCover(name, artist);
      seen.set(key, groups.length);
      groups.push({
        key, title: name, artist, song: s,
        cover: directCover || fallbackCover,
        fallbackCover,
        originalCoverResolved: !!directCover,
      });
    }
  } catch { /* 公开队列不可用时按空队列处理 */ }
  // 没有播放列表就不显示任何专辑（不再回退内置示例假专辑）。
  if (groups.length === 0) return [];
  // 极旧宿主连本地封面也生成失败时，才使用占位图。
  return groups.map((g, i) => (g.cover ? g : { ...g, cover: SAMPLE[i % SAMPLE.length].cover, fallbackCover: SAMPLE[i % SAMPLE.length].cover }));
}

// 公开接口可能返回 coverUrl / cover / artwork / picture，统一取第一个可用 URL。
// 本地歌曲的封面是宿主自定义协议 `folia-cover://asset/sha256%3A…?size=512`
// （宿主源码：local.resolveCoverUrl = e => Uh(e.localCoverAssetId, 512)），
// 所以除 http/data/blob/file 外，也接受 *-cover 这类专用协议；普通文本
// （如 "Album: Live"）不会被误判成 URL。
const COVER_URL_RE = /^(https?|data|blob|file|[a-z][a-z0-9+.-]*-cover):/i;
const isCoverUrl = (s) => COVER_URL_RE.test(s);

// 宿主本地封面资源 id：形如 sha256:<64 hex>（localCoverAssets.cjs 里就是这个格式）。
// 个别版本可能只存 64 位十六进制，这里一并接受，拼协议时按原样 encode。
const COVER_ASSET_ID_RE = /^(sha256:)?[0-9a-f]{64}$/i;
const localCoverProtocolUrl = (id, size = 512) =>
  `folia-cover://asset/${encodeURIComponent(id)}?size=${size}`;

// 只读诊断：v30 起在原封面取不到时，把「桥接 / ref / 字段 / 来源 / 加载」四段状态
// 直接写进副标题，这样下一次复现就能一眼看出卡在哪一步，不用再猜。
const coverDiag = {
  bridge: 'pending',   // pending | ok | fail
  bridgeError: '',
  bridgeVia: '',       // perf | dom | bundle —— 从哪找到的宿主模块
  refHit: 0,
  refMiss: 0,
  fields: '',
  source: '',
  url: '',
  blobError: '',
  imgError: '',
  textureError: '',
  logged: false,
};

function coverDiagText() {
  let env = '';
  try {
    const n = (performance.getEntriesByType('resource') || []).length;
    env = `page=${location.protocol}//${n}`;
  } catch (_) {}
  const bridge = coverDiag.bridge === 'ok'
    ? `桥接OK${coverDiag.bridgeVia ? `(${coverDiag.bridgeVia})` : ''}`
    : coverDiag.bridge === 'pending'
      ? '桥接待命'
      : `桥接失败:${coverDiag.bridgeError || 'unknown'}`;
  const ref = coverDiag.refHit || coverDiag.refMiss
    ? `ref ${coverDiag.refHit}中/${coverDiag.refMiss}空`
    : 'ref 未调用';
  const src = coverDiag.source || '无来源';
  const url = coverDiag.url ? coverDiag.url.replace(/^([a-z][a-z0-9+.-]*:).*$/i, '$1…') : '无URL';
  const bad = [
    coverDiag.blobError ? `blob:${coverDiag.blobError}` : '',
    coverDiag.imgError ? `img:${coverDiag.imgError}` : '',
    coverDiag.textureError ? `tex:${coverDiag.textureError}` : '',
  ].filter(Boolean).join(' ');
  return `${env} · ${bridge} · ${ref} · 字段=${coverDiag.fields || '—'} · 来源=${src} ${url}${bad ? ` · ${bad}` : ''}`;
}

function coverUrlOf(v) {
  if (!v) return '';
  if (typeof v === 'string') {
    const s = v.trim();
    return isCoverUrl(s) ? s : '';
  }
  if (Array.isArray(v)) {
    for (const x of v) { const s = coverUrlOf(x); if (s) return s; }
    return '';
  }
  for (const k of ['coverUrl', 'cover', 'artwork', 'artworkUrl', 'picture', 'image', 'url']) {
    const s = coverUrlOf(v[k]);
    if (s) return s;
  }
  return '';
}

// 同一首歌的原封面只向宿主查询一次；describeSong 是同步公开接口，getAlbum 作为兜底。
const originalCoverCache = new Map();
let localCoverBridgePromise = null;

// 宿主 chunk 名字带 hash，不能写死。按可靠性依次找它的真实地址：
//   0) 模块加载那一刻抓到的（最可靠，早于封面图挤爆时间线缓冲）
//   1) resource timing 现场再扫一次
//   2) 文档里的 modulepreload / script 标签
//   3) 取入口 bundle 源码，从 Vite 的依赖表里正则出 `FoliumMountHost-xxxx.js`
function mountHostFromDom() {
  const nodes = document.querySelectorAll('link[rel="modulepreload"], link[rel="preload"], script[src]');
  for (const n of nodes) {
    const url = n.href || n.src || '';
    if (typeof url === 'string' && MOUNT_HOST_RE.test(url)) return url;
  }
  return '';
}

function entryBundleUrl() {
  const scripts = [...document.querySelectorAll('script[type="module"][src]')].map(s => s.src);
  if (!scripts.length) return '';
  const boot = scripts.find(u => /(bootstrap|main|index)-[^/]+\.js/.test(u));
  return boot || scripts[0] || '';
}

async function mountHostFromBundle() {
  const entry = entryBundleUrl();
  if (!entry || typeof fetch !== 'function') return '';
  try {
    const res = await fetch(entry, { credentials: 'omit' });
    if (!res || !res.ok) return '';
    const text = await res.text();
    const m = MOUNT_HOST_RE.exec(text);
    return m ? new URL('./' + m[1], entry).href : '';
  } catch (_) { return ''; }
}

async function findMountHostUrl() {
  if (EARLY_MOUNT_HOST_URL) return { url: new URL(EARLY_MOUNT_HOST_URL, location.href).href, via: 'early' };
  try {
    if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
      const hit = (performance.getEntriesByType('resource') || [])
        .find(e => typeof e.name === 'string' && MOUNT_HOST_RE.test(e.name));
      if (hit) return { url: new URL(hit.name, location.href).href, via: 'perf' };
    }
  } catch (_) {}
  const dom = mountHostFromDom();
  if (dom) return { url: dom, via: 'dom' };
  const bundle = await mountHostFromBundle();
  if (bundle) return { url: bundle, via: 'bundle' };
  return null;
}

// Folia 的公开歌曲 DTO 不包含本地封面。经用户明确同意，只导入宿主已经加载的
// FoliumMountHost 模块，调用它导出的 ref 解析函数（宿主自己的 hu = ref → 内部歌曲对象），
// 读取现有歌曲对象上的封面信息。不访问 folium.internals、不扫描/修改全局 DOM，
// 也不改写任何宿主状态。
function getLocalCoverBridge() {
  if (localCoverBridgePromise) return localCoverBridgePromise;
  localCoverBridgePromise = (async () => {
    try {
      const found = await findMountHostUrl();
      if (!found) {
        coverDiag.bridge = 'fail'; coverDiag.bridgeError = 'chunk-not-loaded';
        localCoverBridgePromise = null;
        return null;
      }
      const url = new URL(found.url, location.href);
      const bridge = await import(url.href);
      if (typeof bridge.c !== 'function') {
        coverDiag.bridge = 'fail'; coverDiag.bridgeError = 'no-export-c';
        return null;
      }
      coverDiag.bridge = 'ok';
      coverDiag.bridgeError = '';
      coverDiag.bridgeVia = found.via;
      return bridge.c;
    } catch (err) {
      coverDiag.bridge = 'fail';
      coverDiag.bridgeError = String((err && (err.message || err.name)) || 'import-failed').slice(0, 60);
      localCoverBridgePromise = null;
      return null;
    }
  })();
  return localCoverBridgePromise;
}

// 宿主把本地封面放在 album.coverUrl（folia-cover://…）；元数据解析插件也可能把它
// 放在 metadata/tags 里，这里做一次浅层兜底搜索。
function deepCoverUrl(v, depth) {
  if (!v || depth > 3) return '';
  if (typeof v === 'string') return isCoverUrl(v.trim()) ? v.trim() : '';
  if (typeof v !== 'object') return '';
  for (const k of ['coverUrl', 'cover', 'artwork', 'artworkUrl', 'picture', 'image', 'album', 'metadata', 'tags']) {
    const r = deepCoverUrl(v[k], depth + 1);
    if (r) return r;
  }
  return '';
}

// 宿主内部歌曲对象上所有可能给出封面的字段，按可靠性排序。
// 关键一条：本地歌曲的 album.coverUrl 常常是空的（或只在“用在线封面”时才有），
// 真正的资源 id 在 localCoverAssetId 上，必须自己拼协议地址。
function hostSongCoverCandidates(song) {
  const out = [];
  const seen = new Set();
  const add = (value, source) => {
    const url = typeof value === 'string' ? value.trim() : '';
    if (!url || !isCoverUrl(url) || seen.has(url)) return;
    seen.add(url);
    out.push({ url, source });
  };
  if (!song) return out;
  // 本地资源 id 最可靠：它一定对应磁盘上已经存好的封面文件，且走的是宿主自己的
  // 协议（corsEnabled + supportFetchAPI），取色/贴图都不会被污染。所以排最前。
  const ids = [
    ['localCoverAssetId', song.localCoverAssetId],
    ['coverAssetId', song.coverAssetId],
    ['localCover.assetId', song.localCover && song.localCover.assetId],
    ['album.localCoverAssetId', song.album && song.album.localCoverAssetId],
  ];
  for (const [source, id] of ids) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!COVER_ASSET_ID_RE.test(trimmed)) continue;
    add(localCoverProtocolUrl(trimmed, 512), source);
  }
  add(coverUrlOf(song.album && song.album.coverUrl), 'album.coverUrl');
  add(coverUrlOf(song.onlineMetadata && song.onlineMetadata.coverUrl), 'onlineMetadata.coverUrl');
  add(coverUrlOf(song.cover), 'song.cover');
  add(deepCoverUrl(song, 0), 'deep');
  return out;
}

// 返回宿主歌曲对象上的**全部**候选封面（按可靠性排序），而不是只取第一个：
// 第一个可能是在线元数据里的 https 地址，取不到时还要能退回本地资源 id。
async function readLocalCoverCandidates(ref) {
  try {
    const resolveRef = await getLocalCoverBridge();
    if (!resolveRef) return [];
    const song = resolveRef(ref);
    if (!song) { coverDiag.refMiss++; return []; }
    coverDiag.refHit++;
    if (!coverDiag.fields) {
      try {
        const keys = Object.keys(song).filter(k => /cover|art/i.test(k));
        coverDiag.fields = (keys.length ? keys.join(',') : '(无 cover 字段)').slice(0, 60);
      } catch (_) {}
    }
    return hostSongCoverCandidates(song);
  } catch (_) {
    return [];
  }
}

// 候选清单按「先公开接口、再只读桥接、最后 getAlbum」排列，去重后交给调用方逐个试。
// 只要有一个能真正解码成功就用它，全部失败才回退本地生成封面。
async function resolveCoverCandidates(folium, album) {
  const ref = album && album.song && album.song.ref;
  const out = [];
  const seen = new Set();
  const push = (url, source) => {
    const s = typeof url === 'string' ? url.trim() : '';
    if (!s || !isCoverUrl(s) || seen.has(s)) return;
    seen.add(s);
    out.push({ url: s, source });
  };
  if (!ref) return out;
  if (originalCoverCache.has(ref)) {
    const hit = originalCoverCache.get(ref);
    if (hit && hit.length) return hit;
  }
  // 本地歌曲优先用桥接到的本地资源（`folia-cover://`，一定有图、同源可取色）；
  // describeSong 对本地歌曲有时会给一个在线 https 地址，那种图经常被 CSP/跨源挡住，
  // 所以排在本地资源之后。在线歌曲没有本地资源，自然落到 describeSong。
  for (const c of await readLocalCoverCandidates(ref)) push(c.url, c.source);
  try {
    if (folium.omni && typeof folium.omni.describeSong === 'function') {
      const dto = folium.omni.describeSong(album.song);
      push(coverUrlOf(dto), 'describeSong');
    }
  } catch (_) {}
  if (out.length === 0) {
    try {
      if (folium.omni && typeof folium.omni.getAlbum === 'function') {
        const result = await Promise.race([
          folium.omni.getAlbum(album.song),
          new Promise(resolve => setTimeout(() => resolve(null), 4000)),
        ]);
        push(coverUrlOf(result), 'getAlbum');
      }
    } catch (_) {}
  }
  if (out.length) {
    coverDiag.source = out.map(c => c.source).join('→').slice(0, 60);
    coverDiag.url = out[0].url.slice(0, 80);
  }
  originalCoverCache.set(ref, out);
  return out;
}

// ---------- 播放：内部队列下标 → 官方播放接口 ----------
// 队列与播放统一使用公开 DTO：优先调用 playQueueItem(队列下标)，
// 没有该接口时用 getQueue 返回的、带 ref 的歌曲 DTO 调用 playSong。
// 读取公开队列 DTO（带 ref，供 playSong / enqueue 兜底用）。
// 真实 getQueue 单次 limit 上限 500，这里分页读全，避免大播放列表被截断。
function readPublicDtos(folium) {
  try {
    if (!folium.playback || typeof folium.playback.getQueue !== 'function') return null;
    const PAGE = 500;
    // 少数版本把歌曲放在 item.song 上，把 ref / index 挂在 item 外层。
    // 这里只在需要时做浅拷贝合并，绝不修改宿主对象。
    const norm = (x) => {
      if (!x || typeof x !== 'object') return null;
      const inner = x.song && typeof x.song === 'object' ? x.song : x;
      if (inner === x) return x;
      const extra = {};
      for (const k of ['ref', 'id', 'entityId', 'songId', 'index']) {
        if (x[k] != null && inner[k] == null) extra[k] = x[k];
      }
      return Object.keys(extra).length ? Object.assign({}, inner, extra) : inner;
    };
    const first = folium.playback.getQueue({ offset: 0, limit: PAGE });
    if (!first) return null;
    const all = (first.items || []).map(norm).filter(Boolean);
    // 总数在不同版本上分别叫 length / total / count；取不小于本页条数的那个。
    const rawTotal = [first.total, first.count, first.length]
      .map(Number).find(n => Number.isFinite(n) && n >= all.length);
    const total = Number.isFinite(rawTotal) ? rawTotal : all.length;
    let offset = all.length;
    while (offset < total) {
      const page = folium.playback.getQueue({ offset, limit: PAGE });
      const its = (page && page.items) || [];
      if (!its.length) break;
      for (const x of its) { const d = norm(x); if (d) all.push(d); }
      offset += its.length;
    }
    return all;
  } catch (_) { return null; }
}

// 歌曲身份归一：个别版本每次刷新队列都会重新生成 ref，所以定位一首歌不能只比 ref，
// 要逐级退化到 id → 标题+艺人+专辑。只读，不改任何宿主对象。
const normText = v => textOf(v).replace(/\s+/g, ' ').trim().toLowerCase();

function songSig(s) {
  if (!s || typeof s !== 'object') return '';
  const sig = [
    normText(s.title != null ? s.title : s.name),
    normText(s.artist != null ? s.artist : s.artists),
    normText(typeof s.album === 'string' ? s.album : (s.album && (s.album.name || s.album.title))),
  ].join('\u0001');
  return sig.replace(/\u0001/g, '') ? sig : '';
}

// 在给定队列里定位 entry（{s, qi}）对应的下标；找不到返回 -1。
function locateSong(q, entry) {
  const target = entry && entry.s;
  if (!target || !Array.isArray(q) || !q.length) return -1;
  if (target.ref) {
    const i = q.findIndex(x => x && x.ref === target.ref);
    if (i >= 0) return i;
  }
  const ids = [target.id, target.entityId, target.songId].filter(Boolean);
  if (ids.length) {
    const i = q.findIndex(x => x && ids.includes(x.id || x.entityId || x.songId));
    if (i >= 0) return i;
  }
  const sig = songSig(target);
  if (sig) {
    const hits = [];
    for (let i = 0; i < q.length; i++) if (songSig(q[i]) === sig) hits.push(i);
    if (hits.length) {
      const want = Number(entry.qi);
      if (Number.isFinite(want) && hits.includes(want)) return want;   // 同名多份：优先原位
      if (Number.isFinite(want)) {
        return hits.reduce((b, i) => (Math.abs(i - want) < Math.abs(b - want) ? i : b), hits[0]);
      }
      return hits[0];
    }
  }
  return -1;
}

// 点击播放时的定位：队列读不到就等一拍重读；仍读不到才退回打开页面时记录的下标。
// 返回 { qi, how }，how 用于把「真没了」和「宿主暂时没响应」区分开。
async function locateForPlay(folium, entry) {
  let q = readQueue(folium);
  let qi = locateSong(q, entry);
  if (qi >= 0) return { qi, how: 'match' };
  if (!q.length) {
    await new Promise(r => setTimeout(r, 220));
    q = readQueue(folium);
    qi = locateSong(q, entry);
    if (qi >= 0) return { qi, how: 'match-retry' };
  }
  const want = Number(entry && entry.qi);
  if (!q.length && Number.isFinite(want) && want >= 0) return { qi: want, how: 'index-fallback' };
  return { qi: -1, how: q.length ? 'not-in-queue' : 'queue-unreadable', queueLen: q.length };
}

async function playQueueIndex(folium, qi, song) {
  const pb = folium && folium.playback;
  if (!pb) throw new Error('宿主没有开放播放接口');

  if (typeof pb.playQueueItem === 'function') {
    const r = await pb.playQueueItem(qi);
    if (r !== false) return;
  }
  const dtos = readPublicDtos(folium);
  const dto = (dtos && dtos[qi]) || (song && typeof song.ref === 'string' ? song : null);
  if (dto && typeof pb.playSong === 'function') {
    await pb.playSong(dto);
    return;
  }
  throw new Error('这首歌没有可用的播放标识（请更新 Folia）');
}

function enqueueQueueIndexes(folium, indexes, songs) {
  const pb = folium && folium.playback;
  if (!pb || typeof pb.enqueue !== 'function') return { ok: 0, fail: indexes.length };
  const dtos = readPublicDtos(folium);
  let ok = 0, fail = 0;
  indexes.forEach((qi, n) => {
    const dto = (dtos && dtos[qi]) || (songs && songs[n] && typeof songs[n].ref === 'string' ? songs[n] : null);
    try {
      if (!dto) throw new Error('no-ref');
      pb.enqueue(dto);
      ok++;
    } catch (_) { fail++; }
  });
  return { ok, fail };
}

let activeSession = null;

// 跨 mount 保留墙的状态：宿主切页会重新 mount，返回时还原离开前的位置。
// 墙的专辑列表始终以当前播放列表为准（无快照），空队列就显示空状态。
const wallState = {
  position: null,     // 上次停留的连续位置
  fromAlbum: false,   // 下一次 mount 是否刚从专辑详情页返回
  returnedAt: 0,
  lastRandom: -1,
};
const modIdx = (v, n) => ((v % n) + n) % n;

export default function activate(folium) {
  folium.registries.homeTabs.register({
    id: 'wall',
    label: label('3D 专辑墙', '3D Album Wall'),
    order: 900,
    // 宿主要求 mount 同步返回清理函数，所以这里不能直接把 async 函数交出去：
    // 先同步建好 DOM，Three.js 在内部异步加载。
    mount: (container) => {
      // 上一个实例还活着（例如宿主没有调清理函数就重新 mount）→ 先彻底清掉
      if (activeSession) {
        activeSession.cancelled = true;
        try { (activeSession.dispose || activeSession.abort || (() => {}))(); } catch (_) {}
        activeSession = null;
      }
      // 只清理宿主交给我们的容器内的旧节点，不再全局扫 document——
      // 既符合 homeTabs 的容器边界，也能覆盖容器在 ShadowRoot 内的情况。
      try {
        container.querySelectorAll('[data-album-wall-root="1"]').forEach(n => n.remove());
      } catch (_) {}

      const session = { cancelled: false, dispose: null, abort: null };
      activeSession = session;
      mountWall(folium, container, session).then(
        (d) => {
          session.dispose = d;
          if (session.cancelled) d();
        },
        (e) => {
          const msg = String((e && e.stack) || (e && e.message) || e);
          folium.log.error('3D 专辑墙挂载失败', msg);
          // 查找和挂载都限定在容器内：不碰 document.body，不遮挡宿主组件。
          let ownLoad = null;
          try { ownLoad = container.querySelector('[data-album-wall-root="1"] .aw-load'); } catch (_) {}
          if (ownLoad) {
            ownLoad.textContent = `3D 专辑墙挂载失败\n${msg}`;
          } else if (!session.cancelled) {
            const fatal = document.createElement('div');
            fatal.setAttribute('data-album-wall-root', '1');
            fatal.style.cssText = 'position:absolute;inset:0;z-index:40;padding:18px;min-height:240px;box-sizing:border-box;background:var(--bg-color,#181014);color:#ffd7df;border:1px solid #7d3344;white-space:pre-wrap;font:13px/1.7 sans-serif';
            fatal.textContent = `3D 专辑墙挂载失败\n${msg}`;
            try { container.appendChild(fatal); } catch (_) { folium.log.error('无法在容器内显示错误提示'); }
            session.abort = () => fatal.remove();
          }
        }
      );
      return () => {
        session.cancelled = true;
        if (activeSession === session) activeSession = null;
        try { if (session.dispose) session.dispose(); else if (session.abort) session.abort(); } catch (_) {}
      };
    },
  });

  // 备用入口：命令面板里也能打开（万一首页顶部胶囊没显示）
  try {
    folium.registries.commands.register({
      id: 'open-album-wall',
      label: label('打开 3D 专辑墙', 'Open the 3D album wall'),
      keywords: ['album', 'wall', '专辑', '专辑墙', '3d', '唱片'],
      run() {
        try {
          folium.ui.openHomeTab('wall');
          return '正在打开 3D 专辑墙';
        } catch (e) {
          return `打开失败：${String((e && e.message) || e)}`;
        }
      },
    });
  } catch (e) {
    folium.log.warn('命令入口注册失败（不影响首页标签）', String(e));
  }

  folium.log.info('album-wall-folia ready');
}

async function mountWall(folium, container, session) {
  // 不依赖宿主容器的尺寸/overflow/transform：首页某些容器在切页动画中会是 0 高，
  // absolute inset:0 会让标题和画布一起不可见。固定层只覆盖内容区，避开顶部导航与底部播放条。
  // ---------- 先建好容器和提示，再加载 Three.js ----------
  // 这样即使引擎加载失败，页面上也能看到具体错误，而不是一片空白。
  const style = document.createElement('style');
  style.textContent = `
    /* 作为宿主页签的内容层挂在 container 内，不再 fixed 盖住整个窗口：
       Folia 原生的底部控制栏 / 进度条 / 小组件保持在最上层可见可点。
       背景与文字色直接取宿主页面的主题变量，明/暗主题切换时自动跟随 */
    .aw-root{position:relative;width:100%;height:100%;
      min-width:320px;min-height:240px;overflow:hidden;
      background:var(--bg-color,#070707);
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
      -webkit-user-select:none;user-select:none;color:var(--text-primary,#f7f4ee);isolation:isolate;}
    .aw-root canvas{display:block;position:absolute;inset:0;}
    .aw-title{position:absolute;left:26px;top:22px;z-index:4;font-size:15px;font-weight:600;letter-spacing:1px;
      text-shadow:0 2px 10px color-mix(in srgb, var(--bg-color,#070707) 70%, transparent);pointer-events:none;}
    .aw-sub{position:absolute;left:26px;top:46px;z-index:4;font-size:11px;opacity:.5;letter-spacing:.5px;pointer-events:none;}
    .aw-hint{position:absolute;left:0;right:0;bottom:24px;text-align:center;z-index:4;
      font-size:11px;color:color-mix(in srgb, var(--text-primary,#f7f4ee) 40%, transparent);letter-spacing:1px;pointer-events:none;}
    .aw-cap{position:absolute;left:0;right:0;bottom:12%;text-align:center;z-index:4;pointer-events:none;
      text-shadow:0 2px 12px color-mix(in srgb, var(--bg-color,#070707) 90%, transparent);opacity:0;}
    .aw-cap .t{font-size:14px;font-weight:600;letter-spacing:.5px;}
    .aw-cap .a{font-size:11px;opacity:.7;margin-top:4px;}
    .aw-count{position:absolute;right:26px;top:24px;z-index:4;font-size:11px;opacity:.45;
      letter-spacing:2px;font-variant-numeric:tabular-nums;pointer-events:none;}
    .aw-load{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
      z-index:5;font-size:12px;letter-spacing:1px;
      color:color-mix(in srgb, var(--text-primary,#f7f4ee) 60%, transparent);text-align:center;
      padding:24px;line-height:1.9;white-space:pre-wrap;}
    .aw-page{position:absolute;inset:0;z-index:20;
      background:color-mix(in srgb, var(--bg-color,#070707) 88%, transparent);
      -webkit-backdrop-filter:blur(18px);backdrop-filter:blur(18px);
      display:none;align-items:stretch;justify-content:center;
      color:var(--text-primary,#f7f4ee);}
    .aw-page-inner{display:flex;gap:28px;padding:34px 40px 34px;width:100%;
      min-height:0;box-sizing:border-box;}
    /* 左半：较小的曲目列表 */
    .aw-page-list{width:min(33%,380px);flex:none;display:flex;flex-direction:column;min-height:0;
      padding-right:22px;border-right:1px solid color-mix(in srgb, var(--text-primary,#f7f4ee) 9%, transparent);}
    .aw-page-name{font-size:30px;font-weight:750;line-height:1.3;letter-spacing:.2px;
      overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;}
    .aw-page-artist{margin-top:7px;font-size:14px;opacity:.58;letter-spacing:.5px;}
    .aw-page-actions{display:flex;gap:9px;flex-wrap:wrap;margin-top:18px;}
    .aw-page-status{min-height:32px;margin-top:12px;font-size:12px;line-height:1.6;
      opacity:.72;word-break:break-word;}
    .aw-page-status.err{color:#ff9aa9;opacity:1;}
    .aw-btn{appearance:none;border:1px solid color-mix(in srgb, var(--text-primary,#f7f4ee) 22%, transparent);
      background:color-mix(in srgb, var(--text-primary,#f7f4ee) 7%, transparent);
      color:inherit;font-size:12px;padding:8px 14px;border-radius:999px;cursor:pointer;letter-spacing:.5px;}
    .aw-btn:hover{background:color-mix(in srgb, var(--text-primary,#f7f4ee) 16%, transparent);}
    /* 返回入口：低调贴在详情页左上角、标题上方的空白里，无底色无边框，和背景融为一体；
       绝对定位 + 只占 26px 高，不参与文档流，因此完全不改变专辑标题的位置 */
    .aw-page-back{position:absolute;left:22px;top:3px;z-index:30;
      display:inline-flex;align-items:center;gap:7px;
      margin:0;padding:6px 9px;border:0;border-radius:6px;background:transparent;
      appearance:none;cursor:pointer;color:inherit;
      font-family:inherit;font-size:11.5px;font-weight:500;letter-spacing:.8px;line-height:1.2;
      opacity:.42;transition:opacity .18s ease,background .18s ease;}
    .aw-page-back:hover{opacity:.95;background:color-mix(in srgb, var(--text-primary,#f7f4ee) 7%, transparent);}
    .aw-page-back:active{opacity:1;}
    .aw-page-back:focus-visible{outline:1px solid color-mix(in srgb, var(--text-primary,#f7f4ee) 45%, transparent);outline-offset:2px;}
    .aw-back-icon{display:flex;flex:none;transition:transform .18s ease;}
    .aw-page-back:hover .aw-back-icon{transform:translateX(-2px);}
    .aw-back-icon svg{width:12px;height:12px;display:block;}
    .aw-back-key{font-size:9.5px;font-weight:500;opacity:.6;letter-spacing:1px;}
    .aw-page.narrow .aw-back-key{display:none;}
    .aw-page-tracks{flex:1;min-height:0;overflow-y:auto;padding-right:6px;margin-top:14px;}
    .aw-track{display:flex;align-items:center;gap:13px;padding:16px 14px;border-radius:9px;cursor:pointer;
      font-size:17px;line-height:1.5;margin:2px 0;}
    .aw-track:hover{background:color-mix(in srgb, var(--text-primary,#f7f4ee) 8%, transparent);}
    .aw-track .n{width:28px;flex:none;text-align:right;opacity:.4;font-variant-numeric:tabular-nums;font-size:14px;}
    .aw-track .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
    .aw-track .a{flex:none;max-width:32%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.5;font-size:14px;}
    .aw-track .d{flex:none;opacity:.38;font-size:13px;font-variant-numeric:tabular-nums;}
    .aw-track.cur{color:var(--text-accent,#a8dfbb);background:color-mix(in srgb, var(--text-primary,#f7f4ee) 5%, transparent);}
    .aw-track.cur .n{opacity:.9;}
    .aw-empty{padding:20px 8px;font-size:12px;opacity:.55;line-height:1.9;}
    .aw-page::-webkit-scrollbar,.aw-page-tracks::-webkit-scrollbar{width:7px;}
    .aw-page-tracks::-webkit-scrollbar-thumb{background:color-mix(in srgb, var(--text-primary,#f7f4ee) 14%, transparent);border-radius:4px;}

    /* 右半：大片唱片舞台（参考图构图） */
    /* 右侧舞台不再画任何方框/底板：封面与黑胶直接浮在页面上 */
    .aw-page-stage{position:relative;flex:1;min-width:0;min-height:0;
      display:flex;align-items:center;justify-content:center;}
    /* 封面与黑胶放在同一个居中组合里：任何窗口宽度下遮掩比例都固定 */
    .aw-combo{position:relative;flex:none;width:min(100%,1080px);height:min(100%,680px);transform:scale(1.18);}
    /* 后面的实体专辑封面 */
    .aw-stage-cover{position:absolute;left:7%;top:50%;width:49%;aspect-ratio:1/1;
      transform:translateY(-50%) rotate(-4deg);object-fit:cover;
      border:7px solid color-mix(in srgb, var(--text-primary,#f7f4ee) 88%, var(--bg-color,#070707));
      border-radius:3px;z-index:2;box-shadow:0 26px 62px rgba(0,0,0,.62),0 2px 8px rgba(0,0,0,.4);}
    /* 前面的半透明磨砂黑胶：颜色取封面主色（提高不透明度，让颜色明确可辨） */
    .aw-vinyl{position:absolute;left:47%;top:50%;width:46%;aspect-ratio:1/1;
      border-radius:50%;z-index:3;will-change:transform;
      animation:aw-spin 26s linear infinite;
      background:radial-gradient(circle at 50% 50%,
        rgba(var(--vr,150),var(--vg,150),var(--vb,150),.92) 0%,
        rgba(var(--vr,150),var(--vg,150),var(--vb,150),.84) 58%,
        rgba(var(--vr,150),var(--vg,150),var(--vb,150),.66) 100%);
      -webkit-backdrop-filter:blur(6px) saturate(1.6);backdrop-filter:blur(6px) saturate(1.6);
      border:1px solid color-mix(in srgb, var(--text-primary,#f7f4ee) 34%, transparent);
      box-shadow:0 34px 76px rgba(0,0,0,.58),inset 0 0 44px rgba(255,255,255,.13),inset 0 0 3px rgba(255,255,255,.6);}
    .aw-vinyl::before{content:'';position:absolute;inset:0;border-radius:50%;
      background:repeating-radial-gradient(circle at center,
        rgba(255,255,255,.075) 0 1px,rgba(0,0,0,.055) 1px 3px,transparent 3px 6px);
      opacity:.85;}
    .aw-vinyl::after{content:'';position:absolute;inset:0;border-radius:50%;
      background:conic-gradient(from 205deg,transparent 0 10%,rgba(255,255,255,.34) 17%,
        transparent 25% 55%,rgba(255,255,255,.20) 63%,transparent 72%);
      mix-blend-mode:screen;opacity:.62;}
    @keyframes aw-spin{from{transform:translateY(-50%) rotate(0deg)}to{transform:translateY(-50%) rotate(360deg)}}
    /* 中心圆：封面占比最大的纯色 + 黑色多行专辑名/作者 */
    .aw-vinyl-label{position:absolute;left:50%;top:50%;width:36%;aspect-ratio:1/1;border-radius:50%;
      transform:translate(-50%,-50%);overflow:hidden;z-index:4;box-sizing:border-box;
      display:flex;align-items:center;justify-content:center;padding:11%;
      background:rgb(var(--vr,150),var(--vg,150),var(--vb,150));
      border:2px solid color-mix(in srgb, var(--text-primary,#f7f4ee) 88%, transparent);
      box-shadow:0 0 0 7px rgba(0,0,0,.16),0 8px 24px rgba(0,0,0,.45);}
    .aw-label-text{width:100%;color:#000;text-align:center;font-weight:750;line-height:1.25;
      text-shadow:0 1px 0 rgba(255,255,255,.2);}
    .aw-label-title{display:block;font-size:clamp(9px,1.1vw,13px);
      overflow-wrap:anywhere;word-break:break-word;max-height:5.2em;overflow:hidden;}
    .aw-label-artist{display:block;margin-top:4px;font-size:clamp(7px,.82vw,10px);font-weight:650;opacity:.82;
      overflow-wrap:anywhere;word-break:break-word;max-height:2.6em;overflow:hidden;}
    .aw-vinyl-spindle{position:absolute;left:50%;top:50%;width:10px;height:10px;border-radius:50%;
      transform:translate(-50%,-50%);z-index:5;background:var(--bg-color,#070707);
      box-shadow:0 0 0 2px color-mix(in srgb, var(--text-primary,#f7f4ee) 52%, transparent),0 1px 4px rgba(0,0,0,.6);}
    /* 3D 唱臂：独立透明画布，叠加在黑胶之上；落下时唱片转，抬起时暂停 */
    .aw-arm-canvas{position:absolute;left:0;top:0;width:400px;height:760px;z-index:7;
      cursor:pointer;transform-origin:200px 252px;}
    .aw-page.arm-up .aw-vinyl{animation-play-state:paused;}
    @media (max-width:900px){
      .aw-page-inner{flex-direction:column;padding:20px;gap:16px;}
      .aw-page-list{width:100%;max-height:38%;padding-right:0;padding-bottom:12px;
        border-right:0;border-bottom:1px solid rgba(255,255,255,.09);}
      .aw-page-stage{min-height:0;}
    }
  `;

  const root = document.createElement('div');
  root.className = 'aw-root';
  root.setAttribute('data-album-wall-root', '1');
  root.innerHTML = `
    <div class="aw-title">3D 专辑墙</div>
    <div class="aw-sub">${MOD_VERSION} · 播放队列里的专辑</div>
    <div class="aw-count" id="aw-count"></div>
    <div class="aw-cap" id="aw-cap"><div class="t" id="aw-t"></div><div class="a" id="aw-a"></div></div>
    <div class="aw-hint">拖拽 · 滚轮 · ← → 切换　点击专辑翻出正面</div>
    <div class="aw-load" id="aw-load">载入 3D 引擎…</div>
  `;
  // 所有节点（包括 style）都只挂进宿主交给我们的 container：
  // 不写 document.head / document.body，也不向 ShadowRoot 注入全局样式。
  root.prepend(style);
  container.appendChild(root);
  const countEl = root.querySelector('#aw-count');
  const capEl = root.querySelector('#aw-cap');
  const tEl = root.querySelector('#aw-t');
  const aEl = root.querySelector('#aw-a');
  const loadEl = root.querySelector('#aw-load');

  let disposed = false;
  const cleanup = { fns: [] };
  const baseDispose = () => {
    if (disposed) return;
    disposed = true;
    for (const fn of cleanup.fns) { try { fn(); } catch (_) {} }
    root.remove();
    style.remove();
  };
  session.abort = baseDispose;
  if (session.cancelled) { baseDispose(); return baseDispose; }

  // 加载 Three.js；失败时把原因写在页面上
  let THREE;
  try {
    THREE = await loadThree();
  } catch (e) {
    const msg = String((e && e.message) || e);
    loadEl.textContent = `3D 引擎加载失败\n${msg}\n\n` +
      `请确认模组目录下存在 vendor/three.module.js`;
    folium.log.error('three.js 加载失败', msg);
    return baseDispose;
  }
  if (disposed) return baseDispose;

  // ---------- 几何参数 ----------
  // W/H：实体专辑盒的宽高；T：书脊厚度；间距由 halfExt() 按 W 自动计算，放大不会重叠。
  // 相对原始 2.00 放大约 30%，相机距离保持不变，所以盒子在页面上看起来更大。
  const W = 2.60, H = 2.60, T = 0.10, GAP = 0.015;
  const ARC_R = 24;
  const SIDE_BASE = Math.PI / 2;
  const FACE_TILT = 0.30;
  const SPACE_ANGLE = 1.34;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch (e) {
    loadEl.textContent = `WebGL 画布创建失败：${String((e && e.message) || e)}`;
    return baseDispose;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.25;
  root.insertBefore(renderer.domElement, root.firstChild);

  // root 已经作为 container 的子节点（position:relative;width/height:100%），
  // 自然铺满宿主页签内容区；不再用 fixed + 视口坐标覆盖整个窗口。
  // 这样 Folia 原生的底部控制栏 / 进度条 / 小组件始终显示在最上层且可点击。
  // container 在切页动画中可能暂时 0 尺寸，fitCamera 会随 ResizeObserver 重算。
  function fitRoot() {
    // 保留空实现，供 onResize 统一调用；尺寸完全交给宿主 container 决定。
  }
  fitRoot();

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 100);
  function fitCamera() {
    const w = root.clientWidth || 1, h = root.clientHeight || 1;
    camera.aspect = w / h;
    camera.position.set(0, 0.05, THREE.MathUtils.clamp(7.0 * (2.0 / camera.aspect), 6.5, 14));
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  fitCamera();

  scene.add(new THREE.AmbientLight(0xffffff, 1.2));
  const key = new THREE.DirectionalLight(0xffffff, 2.05);
  key.position.set(-3, 5, 8); scene.add(key);
  const fill = new THREE.DirectionalLight(0xa9bed8, 0.95);
  fill.position.set(5, -1, 4); scene.add(fill);
  const tintLight = new THREE.PointLight(0x88aa99, 1.7, 30);
  tintLight.position.set(0, 1.6, 5); scene.add(tintLight);

  const albums = readAlbums(folium);
  const N = albums.length;   // 0 表示播放列表为空，后面会显示空状态，不建任何盒子
  const boxGeo = new THREE.BoxGeometry(W, H, T);
  const items = new Array(N);

  // ---------- 贴图工具 ----------
  function seedOf(s) { let h = 0; for (let k = 0; k < s.length; k++) h = (h * 31 + s.charCodeAt(k)) | 0; return Math.abs(h); }
  function hueOf(i) { return (seedOf((albums[i] && albums[i].title) || '') + i * 47) % 360; }
  // 由色相直接算出 RGB 主色（无封面时的占位色，保证每张都不一样且稳定）
  function domFromHue(hue, sat, lig) {
    const a = sat * Math.min(lig, 1 - lig);
    const ch = (n) => {
      const k = (n + hue / 30) % 12;
      return Math.round((lig - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255);
    };
    const r = ch(0), g = ch(8), b = ch(4);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    return { r, g, b, hex: '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join(''),
      lum: (r * .299 + g * .587 + b * .114) / 255, sat: mx ? (mx - mn) / mx : 0 };
  }
  function dominant(img) {
    const c = document.createElement('canvas'); c.width = c.height = 40;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0, 40, 40);
    const d = x.getImageData(0, 0, 40, 40).data;
    const bins = {};
    for (let i = 0; i < d.length; i += 4) {
      const k = ((d[i] >> 5) << 6) | ((d[i + 1] >> 5) << 3) | (d[i + 2] >> 5);
      const b = bins[k] || (bins[k] = [0, 0, 0, 0]);
      b[0]++; b[1] += d[i]; b[2] += d[i + 1]; b[3] += d[i + 2];
    }
    let best = null;
    for (const k in bins) if (!best || bins[k][0] > best[0]) best = bins[k];
    const r = Math.round(best[1] / best[0]), g = Math.round(best[2] / best[0]), b = Math.round(best[3] / best[0]);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    return { r, g, b, hex: '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join(''),
      lum: (r * .299 + g * .587 + b * .114) / 255, sat: mx ? (mx - mn) / mx : 0 };
  }
  function spineTexture(artist, title, dom) {
    const Wd = 64, Hd = 512;
    const c = document.createElement('canvas'); c.width = Wd; c.height = Hd;
    const x = c.getContext('2d');
    x.fillStyle = `rgb(${dom.r},${dom.g},${dom.b})`; x.fillRect(0, 0, Wd, Hd);
    const g = x.createLinearGradient(0, 0, Wd, 0);
    g.addColorStop(0, 'rgba(0,0,0,.34)'); g.addColorStop(.18, 'rgba(0,0,0,0)');
    g.addColorStop(.82, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,.3)');
    x.fillStyle = g; x.fillRect(0, 0, Wd, Hd);
    x.save(); x.translate(Wd / 2, Hd / 2); x.rotate(-Math.PI / 2);
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillStyle = dom.lum > .55 ? 'rgba(16,16,16,.88)' : 'rgba(255,255,255,.92)';
    x.font = '600 22px sans-serif';
    x.fillText(`${artist}  ·  ${title}`.slice(0, 40), 0, 0);
    x.restore();
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
    return t;
  }

  // 先用纯色占位立刻建出所有盒子（不产生任何画布/贴图），保证页面秒开
  const EDGE_MAT = new THREE.MeshStandardMaterial({ color: 0x141517, roughness: .72, metalness: .1 });
  for (let i = 0; i < N; i++) {
    const hue = hueOf(i);
    const base = domFromHue(hue, .40, .38);
    const spine = new THREE.MeshStandardMaterial({ color: new THREE.Color(base.hex), roughness: .6, metalness: .02 });
    const front = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(domFromHue(hue, .34, .46).hex),
      roughness: .34, metalness: .02, clearcoat: .42, clearcoatRoughness: .25,
    });
    const back = new THREE.MeshStandardMaterial({ color: new THREE.Color(domFromHue(hue, .30, .22).hex), roughness: .55, metalness: .04 });
    const mesh = new THREE.Mesh(boxGeo, [spine, spine, EDGE_MAT, EDGE_MAT, front, back]);
    mesh.userData.index = i;
    const group = new THREE.Group(); group.add(mesh); scene.add(group);
    items[i] = { group, mesh, dom: base, cover: null, tried: false, a: albums[i] };
  }

  // ---------- 封面按需加载（只加载视野附近的，最多 4 路并发）----------
  const MAX_PARALLEL = 4;
  let loading = 0, okCount = 0, failCount = 0, origCount = 0, genCount = 0, lastPump = 0;

  // 本地封面走宿主自定义协议 folia-cover://，直接塞给 <img> 会把画布当跨源图污染，
  // 后面取主色 / 建纹理都会失败。这里先 fetch 成 blob，再用同源 blob: URL 解码。
  // https 封面同理：不带 CORS 头的图虽然 <img> 能显示，但贴图会被安全策略拒绝，
  // 所以也走 fetch→blob，拿不到就换下一个候选地址。
  function coverBlobUrl(url, timeoutMs) {
    if (typeof fetch !== 'function') return Promise.resolve('');
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { try { ctrl && ctrl.abort(); } catch (_) {} }, timeoutMs || 8000);
    return fetch(url, { mode: 'cors', credentials: 'omit', signal: ctrl ? ctrl.signal : undefined })
      .then((res) => { if (!res || !res.ok) throw new Error('cover-http-' + (res ? res.status : 'x')); return res.blob(); })
      .then((blob) => (blob && blob.size > 0 ? URL.createObjectURL(blob) : ''))
      .catch((err) => {
        const msg = String((err && (err.message || err.name)) || 'fail').slice(0, 40);
        if (!coverDiag.blobError) coverDiag.blobError = msg;
        return '';
      })
      .finally(() => clearTimeout(timer));
  }

  function fetchCover(url) {
    const loadSrc = (src) => new Promise((resolve) => {
      let done = false;
      const img = new Image();
      const finish = (ok) => {
        if (done) return; done = true;
        clearTimeout(timer);
        resolve(ok ? img : null);
      };
      const timer = setTimeout(() => finish(false), 8000);
      img.onload = () => finish(img.naturalWidth > 2);
      img.onerror = () => finish(false);
      img.src = src;
    });

    if (!url) return Promise.resolve(null);
    if (/^(data:|blob:)/i.test(url)) return loadSrc(url);
    // http(s) 与自定义协议都先转 blob：这样贴图和取主色都不会被跨源污染。
    return coverBlobUrl(url).then((blobUrl) => {
      if (blobUrl) return loadSrc(blobUrl);
      const direct = loadSrc(url);
      return direct.then((img) => {
        if (!img && !coverDiag.imgError) coverDiag.imgError = url.replace(/^([a-z][a-z0-9+.-]*:).*$/i, '$1…');
        return img;
      });
    });
  }

  function applyCover(i, img) {
    const it = items[i]; if (!it) return;
    let dom;
    try { dom = dominant(img); } catch (_) { dom = null; }
    if (!dom) throw new Error('dominant failed');
    const tex = new THREE.Texture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    const old = it.mesh.material.slice();
    it.mesh.material[4] = new THREE.MeshPhysicalMaterial({ map: tex, roughness: .3, metalness: .02, clearcoat: .5, clearcoatRoughness: .22 });
    it.mesh.material[5] = new THREE.MeshStandardMaterial({ map: tex, color: 0x929292, roughness: .5, metalness: .04 });
    const spineMap = spineTexture(it.a.artist, it.a.title, dom);
    it.mesh.material[0] = new THREE.MeshStandardMaterial({ map: spineMap, roughness: .6, metalness: .02 });
    it.mesh.material[1] = it.mesh.material[0];
    it.dom = dom;
    it.cover = tex;
    it.img = img;
    // 若详情页已在展示这张专辑，原封面后到时同步更新大图和背景。
    try {
      if (pageAlbumIdx === i && stageCover) {
        stageCover.src = img.src;
        page.style.setProperty('--vr', dom.r);
        page.style.setProperty('--vg', dom.g);
        page.style.setProperty('--vb', dom.b);
      }
    } catch (_) {}
    for (const m of old) { if (m && m !== EDGE_MAT && m.dispose) { try { m.dispose(); } catch (_) {} } }
  }

  // 书脊先上色+竖排文字（只在被请求到时才做，避免 293 张一次性建画布）
  function ensureSpine(i) {
    const it = items[i];
    if (!it || it.spineDone) return;
    it.spineDone = true;
    try {
      const map = spineTexture(it.a.artist, it.a.title, it.dom);
      const old = it.mesh.material[0];
      const m = new THREE.MeshStandardMaterial({ map, roughness: .6, metalness: .02 });
      it.mesh.material[0] = m;
      it.mesh.material[1] = m;
      if (old && old !== EDGE_MAT) old.dispose();
    } catch (_) {}
  }

  function requestCover(i) {
    const it = items[i];
    if (!it) return;
    ensureSpine(i);
    if (it.cover || it.tried) return;
    const album = albums[i];
    const fallback = album && (album.fallbackCover || album.cover);
    if (!album || !fallback) { it.tried = true; return; }
    it.tried = true;
    loading++;
    refreshSub();
    (async () => {
      // 候选按可靠性排列：只读桥接（本地 localCoverAssetId）→ 公开 omni → getAlbum。
      // 逐个试：能解码成功、且取色不报错的才算数；全部失败才回退本地生成封面。
      const candidates = await resolveCoverCandidates(folium, album);
      let applied = false;
      for (const c of candidates) {
        const img = await fetchCover(c.url);
        if (!img) continue;
        try {
          applyCover(i, img);
          applied = true;
          album.cover = c.url;
          break;
        } catch (_) {
          // 跨源污染等原因取不了主色：换下一个候选，别把这张专辑直接判死。
          if (!coverDiag.textureError) coverDiag.textureError = String((_.message || _.name) || 'apply-failed').slice(0, 40);
        }
      }
      if (!applied) {
        const img = await fetchCover(fallback);
        loading--;
        if (disposed) return;
        if (!img) { failCount++; refreshSub(); return; }
        try { applyCover(i, img); okCount++; genCount++; } catch (_) { failCount++; }
        refreshSub();
        return;
      }
      loading--;
      if (disposed) return;
      okCount++;
      origCount++;
      refreshSub();
    })().catch(() => {
      loading--;
      if (!disposed) { failCount++; refreshSub(); }
    });
  }

  function refreshSub() {
    const sub = root.querySelector('.aw-sub');
    if (!sub) return;
    if (loading > 0) sub.textContent = `${MOD_VERSION} · 播放队列里的专辑 · ${N} 张 · 封面载入中 ${okCount}`;
    else if (genCount > 0 && origCount === 0) {
      // 一张原封面都没成功（画面上全是本地生成封面）：把每一环的状态写进副标题，
      // 这样下一次复现就能直接看出卡在桥接、字段还是加载。
      sub.textContent = `${MOD_VERSION} · ${N} 张 · 原封面 0/${N} · ${coverDiagText()}`;
      if (!coverDiag.logged) {
        coverDiag.logged = true;
        try { console.info('[album-wall] cover diag', JSON.stringify(coverDiag)); } catch (_) {}
      }
    }
    else if (genCount > 0) {
      // 部分回退到生成封面：只报数量，不刷诊断细节。
      sub.textContent = `${MOD_VERSION} · 播放队列里的专辑 · ${N} 张 · 原封面 ${origCount}/${okCount}，${genCount} 张用生成封面`;
    }
    else sub.textContent = `${MOD_VERSION} · 播放队列里的专辑 · ${N} 张${N === 0 ? ' · 播放列表为空' : ''}`;
  }
  refreshSub();

  // 视野中心向外按距离挑最近的若干张加载
  const RANGE = 14;
  function pumpCovers(center) {
    if (loading >= MAX_PARALLEL) return;
    for (let d = 0; d <= RANGE && loading < MAX_PARALLEL; d++) {
      const a = center + d, b = center - d;
      if (a < N) requestCover(a);
      if (b >= 0 && b !== a) requestCover(b);
    }
  }

  // ---------- 专辑详情页（封面展开后再点同一张进入）----------
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtDur(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    const t = Math.round(n / 1000);
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  }
  function placeholderDataURL(i) {
    const hue = hueOf(i);
    const c = document.createElement('canvas'); c.width = c.height = 480;
    const x = c.getContext('2d');
    x.fillStyle = `hsl(${hue},40%,38%)`; x.fillRect(0, 0, 480, 480);
    x.fillStyle = 'rgba(255,255,255,.85)';
    x.font = '600 30px sans-serif'; x.textAlign = 'center';
    x.fillText(((albums[i] && albums[i].title) || '').slice(0, 16), 240, 248, 420);
    return c.toDataURL('image/png');
  }
  function toastMsg(msg) {
    try { if (folium.ui && folium.ui.toast) folium.ui.toast(String(msg)); } catch (_) {}
  }
  function friendlyError(e) {
    const msg = String((e && e.message) || e);
    if (msg.includes('permission-denied')) {
      return `${msg}：请在模组面板里重新授权「播放控制」后重开 Folia`;
    }
    if (msg.includes('song-ref-required')) {
      return `${msg}：当前 Folia 版本太旧，请升级`;
    }
    return msg;
  }

  const page = document.createElement('div');
  page.className = 'aw-page';
  page.innerHTML = `
    <div class="aw-page-inner">
      <section class="aw-page-list">
        <div class="aw-page-name"></div>
        <div class="aw-page-artist"></div>
        <div class="aw-page-status"></div>
        <div class="aw-page-tracks"></div>
        <div class="aw-page-actions">
          <button class="aw-btn" data-act="playall">▶ 播放全部</button>
          <button class="aw-btn" data-act="enqueue">＋ 加入队列</button>
        </div>
      </section>
      <section class="aw-page-stage">
        <div class="aw-combo">
          <img class="aw-stage-cover" alt="">
          <div class="aw-vinyl">
            <div class="aw-vinyl-label"><div class="aw-label-text"><span class="aw-label-title"></span><span class="aw-label-artist"></span></div></div>
            <div class="aw-vinyl-spindle"></div>
          </div>
          <canvas class="aw-arm-canvas" aria-label="唱臂：点击抬起或落下"></canvas>
        </div>
      </section>
    </div>
    <button class="aw-page-back" type="button" aria-label="返回专辑墙">
      <span class="aw-back-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 5 7.5 12l7 7"/></svg>
      </span>
      <span class="aw-back-text">返回专辑墙</span>
      <span class="aw-back-key">Esc</span>
    </button>
  `;
  root.appendChild(page);
  const stageCover = page.querySelector('.aw-stage-cover');
  const labelTitle = page.querySelector('.aw-label-title');
  const labelArtist = page.querySelector('.aw-label-artist');
  const pageName = page.querySelector('.aw-page-name');
  const pageArtist = page.querySelector('.aw-page-artist');
  const pageTracks = page.querySelector('.aw-page-tracks');
  const pageStatus = page.querySelector('.aw-page-status');
  const tonearm = page.querySelector('.aw-arm-canvas');
  const combo = page.querySelector('.aw-combo');
  // 容器很窄时收起 Esc 键帽，避免返回入口变长
  function syncPageChrome() {
    const w = root.clientWidth || 0;
    page.classList.toggle('narrow', w > 0 && w < 480);
  }

  let pageAlbumIdx = -1;
  let tracksForHighlight = [];   // 当前详情页曲目（供原生切歌时同步高亮）
  let armDown = true;

  // ---------- 3D 唱臂（独立透明 WebGL 画布，叠加在黑胶之上）----------
  // 用第二只 renderer + 正交相机单独渲染唱臂，画布透明，不遮黑胶；与专辑墙主场景互不影响。
  const ARM_DOWN = -0.04, ARM_UP = 0.18;
  let armRenderer = null, armScene = null, armCamera = null, armGroup = null;
  let armCur = ARM_DOWN, armTarget = ARM_DOWN;
  const armRes = [];   // 需手动释放的 geometry / material / texture
  try {
    armRenderer = new THREE.WebGLRenderer({ canvas: tonearm, antialias: true, alpha: true });
    armRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    armRenderer.setClearColor(0x000000, 0);
    armRenderer.outputColorSpace = THREE.SRGBColorSpace;
    armRenderer.toneMapping = THREE.ACESFilmicToneMapping;
    armRenderer.toneMappingExposure = 1.05;
    armScene = new THREE.Scene();
    // 棚拍环境：程序化渐变 + 三条高光，让银杆出真实长条反光
    const ec = document.createElement('canvas'); ec.width = 1024; ec.height = 512;
    const ex = ec.getContext('2d');
    const g = ex.createLinearGradient(0, 0, 0, 512);
    g.addColorStop(0, '#6e747d'); g.addColorStop(.5, '#3a3f47'); g.addColorStop(1, '#181b20');
    ex.fillStyle = g; ex.fillRect(0, 0, 1024, 512);
    for (const [bx, bw] of [[170, 90], [500, 55], [820, 80]]) {
      const lg = ex.createLinearGradient(bx - bw, 0, bx + bw, 0);
      lg.addColorStop(0, 'rgba(255,255,255,0)');
      lg.addColorStop(.5, 'rgba(255,255,255,.92)');
      lg.addColorStop(1, 'rgba(255,255,255,0)');
      ex.fillStyle = lg; ex.fillRect(bx - bw, 0, bw * 2, 512);
    }
    const envTex = new THREE.CanvasTexture(ec);
    envTex.mapping = THREE.EquirectangularReflectionMapping;
    envTex.colorSpace = THREE.SRGBColorSpace;
    const pmrem = new THREE.PMREMGenerator(armRenderer);
    armScene.environment = pmrem.fromEquirectangular(envTex).texture;
    pmrem.dispose();
    armScene.add(new THREE.AmbientLight(0xffffff, .6));
    const key = new THREE.DirectionalLight(0xffffff, 2.0); key.position.set(-3, 6, 8); armScene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, .9); fill.position.set(4, -2, 5); armScene.add(fill);
    const silver = new THREE.MeshPhysicalMaterial({ color: 0xf0f2f4, metalness: 1, roughness: .16, clearcoat: .4, clearcoatRoughness: .2, envMapIntensity: 1.9 });
    const black = new THREE.MeshStandardMaterial({ color: 0x141518, roughness: .78, metalness: .08 });
    const blackSoft = new THREE.MeshStandardMaterial({ color: 0x1b1d21, roughness: .62, metalness: .12 });
    armRes.push(silver, black, blackSoft);
    const ORTHO_H = 9.2;
    armCamera = new THREE.OrthographicCamera(-ORTHO_H * 400 / 760 / 2, ORTHO_H * 400 / 760 / 2, ORTHO_H / 2, -ORTHO_H / 2, .1, 100);
    armCamera.position.set(0, 0, 10); armCamera.lookAt(0, 0, 0); armCamera.updateProjectionMatrix();
    armGroup = new THREE.Group(); armGroup.position.set(0, 1.55, 0); armScene.add(armGroup);
    const addArm = (geo, mat, x, y, z, rz) => {
      const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z || 0);
      if (rz) m.rotation.z = rz; armGroup.add(m); armRes.push(geo); return m;
    };
    // 阶梯黑色转轴座（纤细化，位置不变）
    addArm(new THREE.BoxGeometry(.60, .36, .35), black, .05, -.02);
    addArm(new THREE.BoxGeometry(.34, .22, .29), blackSoft, -.19, .27, .02);
    addArm(new THREE.BoxGeometry(.19, .09, .19), black, -.19, .47, .02);
    // 顶端短套管 + 银色细杆 + 末端短套管（半径收细，沿杆方向位置不变以锁定落点）
    addArm(new THREE.CylinderGeometry(.085, .085, .30, 24), black, .16, -.38);
    addArm(new THREE.CylinderGeometry(.095, .095, 4.30, 28), silver, .16, -2.72);
    addArm(new THREE.CylinderGeometry(.078, .078, .26, 24), black, .16, -4.99);
    // 规整梯形唱头（缩小到 0.8 倍、下端平齐位置不变），左倾 -0.13；无外露长针
    const hs = new THREE.Shape();
    hs.moveTo(-.08, .272); hs.lineTo(.112, .272); hs.lineTo(.16, -.272); hs.lineTo(-.16, -.272); hs.closePath();
    const hg = new THREE.ExtrudeGeometry(hs, { depth: .24, bevelEnabled: true, bevelThickness: .02, bevelSize: .02, bevelSegments: 2 });
    hg.translate(0, 0, -.12);
    addArm(hg, black, .16, -5.408, 0, -.13);
    addArm(new THREE.BoxGeometry(.21, .145, .22), blackSoft, .16, -5.14, 0, -.13);
    armRenderer.setSize(400, 760, false);
    armGroup.rotation.z = armCur;
    cleanup.fns.push(() => {
      for (const r of armRes) { try { r.dispose(); } catch (_) {} }
      try { if (armScene && armScene.environment) armScene.environment.dispose(); } catch (_) {}
      try { armRenderer.dispose(); } catch (_) {}
    });
  } catch (e) {
    // 唱臂建模失败不应拖垮整个插件：退化成无唱臂，其余功能照常
    folium.log.error('3D 唱臂初始化失败', String((e && e.message) || e));
    tonearm.style.display = 'none';
    armRenderer = null;
  }

  // 把唱臂画布按黑胶尺寸定位（正交画布内 转轴→唱头底端 向量 (13,469)）
  function fitArm() {
    if (!armRenderer || page.style.display !== 'flex') return;
    const w = combo.clientWidth || 1, h = combo.clientHeight || 1;
    const R = w * 0.23, cx = w * 0.70, cy = h * 0.50;
    const tpX = cx + R * 0.94, tpY = cy - R * 0.95;   // 转轴座：黑胶右上偏上
    const tnX = cx + R * 0.68, tnY = cy + R * 0.70;   // 唱头底端：右下外圈
    const armVX = 213 - 200, armVY = 721 - 252;
    const s = Math.hypot(tnX - tpX, tnY - tpY) / Math.hypot(armVX, armVY);
    const rot = Math.atan2(tnY - tpY, tnX - tpX) - Math.atan2(armVY, armVX);
    tonearm.style.transform = `translate(${tpX - 200}px,${tpY - 252}px) rotate(${rot}rad) scale(${s})`;
  }

  function setStatus(msg, isErr) {
    pageStatus.textContent = msg || '';
    pageStatus.className = 'aw-page-status' + (isErr ? ' err' : '');
  }

  function closeAlbumPage() {
    pageAlbumIdx = -1;
    tracksForHighlight = [];
    chain = null; chainLastKey = ''; chainLastState = ''; chainCooldown = 0; preEnqueuedFor = '';
    page.style.display = 'none';
    // 标记「刚从专辑返回」：下一次 mount 还原离开前的位置（超时则按普通进入随机）
    wallState.fromAlbum = true;
    wallState.returnedAt = Date.now();
    wallState.position = target;
  }
  page.addEventListener('click', e => { if (e.target === page) closeAlbumPage(); });
  page.querySelector('.aw-page-back').addEventListener('click', closeAlbumPage);
  // 唱臂与碟片转停：由 Folia 原生控制栏的播放 / 暂停键驱动（进度条上的开关键）。
  // 播放 → 压杆落下、唱片旋转；暂停 / 停止 → 压杆抬起、唱片停转。
  function setArm(down, note) {
    armDown = down;
    armTarget = down ? ARM_DOWN : ARM_UP;
    page.classList.toggle('arm-up', !down);
    if (note) setStatus(down ? '正在播放 · 唱臂已落下，唱片旋转中' : '已暂停 · 唱臂已抬起，唱片暂停');
  }
  function readPlayState() {
    try {
      const pb = folium.playback;
      const st = pb && typeof pb.getState === 'function' ? pb.getState() : null;
      return (st && st.state) || '';
    } catch (_) { return ''; }
  }
  let lastPlayState = readPlayState();
  function syncArmToPlayback() {
    if (disposed || pageAlbumIdx < 0) return;
    const state = readPlayState();
    if (!state) return;
    // 暂停时同步记录链状态：之后用户主动切到别的专辑，不应被误判为「本专辑播完」。
    chainLastState = state;
    if (state === lastPlayState) return;
    lastPlayState = state;
    setArm(state === 'playing' || state === 'buffering', true);
  }

  // 只从公开 getState() 读取当前歌曲，不再访问宿主私有 store。
  function readCurrentSong() {
    try {
      const st = folium.playback && typeof folium.playback.getState === 'function'
        ? folium.playback.getState() : null;
      return (st && (st.song || st.currentSong)) || null;
    } catch (_) {}
    return null;
  }

  tonearm.title = '点击抬起 / 落下唱臂（同步播放 / 暂停）';
  tonearm.addEventListener('click', async e => {
    e.stopPropagation();
    const before = readPlayState();
    const wantDown = !armDown;
    const pb = folium.playback;
    try {
      if (wantDown) {
        // 落下唱臂：如果刚暂停的歌正是当前专辑里的歌 → 从暂停处续播；
        // 否则（别的歌 / 没有歌）→ 播放当前专辑第一首并建立连播链。
        const cur = readCurrentSong();
        const curKey = cur ? ident(cur) : '';
        // 判定暂停的歌是否属于当前专辑：优先按专辑身份匹配，再按歌曲身份兜底。
        const curAlbumKey = albumKeyOf(cur);
        const thisAlbumKey = albums[pageAlbumIdx] && albums[pageAlbumIdx].key;
        const inThisAlbum = (curAlbumKey && thisAlbumKey && curAlbumKey === thisAlbumKey)
          || (curKey && tracksForHighlight.some(t => ident(t.s) === curKey));
        if (inThisAlbum) {
          if (pb && typeof pb.play === 'function') await pb.play();
          setArm(true, false);
          lastPlayState = readPlayState();
          setStatus('继续播放本专辑曲目');
        } else {
          const first = tracksForHighlight[0];
          if (!first) {
            setStatus('当前队列里没有这张专辑的歌曲', true);
            setArm(false, false);
            return;
          }
          await playEntry(first);
          if (chain) { chain.idx = 0; chainLastKey = ident(first.s); chainLastState = readPlayState(); }
          else { chain = { tracks: tracksForHighlight.slice(), idx: 0 }; chainLastKey = ident(first.s); chainLastState = readPlayState(); }
          preEnqueuedFor = '';   // 新的一首，重置「已提前入队」标记
          setArm(true, false);
          lastPlayState = readPlayState();
          setCurTrack(0);
          const title = textOf(first.s.title || first.s.name) || '未知曲目';
          setStatus(`正在播放：${title}`);
          toastMsg(`正在播放：${title}`);
        }
      } else {
        // 抬起唱臂：暂停（保留进度，落下时可续播）
        if (pb && typeof pb.pause === 'function') await pb.pause();
        setArm(false, true);
        lastPlayState = 'paused';
      }
    } catch (err) {
      // 失败则回到真实播放状态，避免唱臂与实际播放不一致
      lastPlayState = before;
      setArm(before === 'playing' || before === 'buffering', false);
      setStatus(`唱臂切换失败：${friendlyError(err)}`, true);
    }
  });

  // 连播链 / 高亮用的歌曲身份：优先用「标题+艺人+专辑」签名，它不受 ref 重新生成影响；
  // 签名拿不到（缺字段）时才退回 ref / id。只读，不写宿主对象。
  const ident = s => (s ? (songSig(s) || String(s.ref || s.id || s.entityId || '')) : '');
  // 只需要下标的同步场景（提前入队等）：用同一套多级身份匹配。
  const findQueueIndex = s => locateSong(readQueue(folium), { s, qi: NaN });

  // 队列里定位不到时的提示：把「真被移出队列」和「宿主暂时没响应」分开说清楚。
  function playMissMessage(how, entry, queueLen) {
    const title = textOf(entry && entry.s && (entry.s.title != null ? entry.s.title : entry.s.name)) || '这首歌';
    if (how === 'queue-unreadable') {
      return `读不到播放队列（宿主暂时没响应），稍等一下再点《${title}》`;
    }
    return `队列里已没有《${title}》（当前队列 ${queueLen || 0} 首，本专辑 ${tracksForHighlight.length} 首）：`
      + '它可能刚被宿主移出或替换，返回后再进这张专辑会重新读取队列';
  }

  // 播放详情页里的某一首：先按队列下标；队列里定位不到时，最后再试「按 ref 直接播」，
  // 这样即使宿主刚重建过队列（ref 变了、下标变了）也不会变成「放不了」。
  async function playEntry(entry) {
    const located = await locateForPlay(folium, entry);
    if (located.qi >= 0) {
      await playQueueIndex(folium, located.qi, entry.s);
      return located.how;
    }
    const pb = folium && folium.playback;
    if (pb && typeof pb.playSong === 'function' && entry.s && typeof entry.s.ref === 'string') {
      try { await pb.playSong(entry.s); return 'playSong'; } catch (_) {}
    }
    throw new Error(playMissMessage(located.how, entry, located.queueLen));
  }

  async function openAlbumPage(i) {
    const a = albums[i];
    const it = items[i];
    if (!a) return;
    pageAlbumIdx = i;
    chain = null; chainLastKey = ''; chainLastState = ''; chainCooldown = 0; preEnqueuedFor = '';
    setArm(false, false);   // 进专辑先停转，点歌 / 开始播放后才落臂
    lastPlayState = readPlayState();   // 以打开瞬间为基准，避免替换队列时误判为手动暂停

    // 封面：优先用已加载的原图；失败则退到程序生成的占位图
    const src = (it && it.img && it.img.src) || a.cover || '';
    const fallback = placeholderDataURL(i);
    const useFallback = () => {
      stageCover.onerror = null;
      stageCover.src = fallback;
    };
    stageCover.onerror = useFallback;
    stageCover.src = src || fallback;

    // 黑胶与中心圆同取封面占比最大的主色；中心圆上用黑色多行写专辑名与作者
    const dom = (it && it.dom) || domFromHue(hueOf(i), .55, .5);
    page.style.setProperty('--vr', dom.r);
    page.style.setProperty('--vg', dom.g);
    page.style.setProperty('--vb', dom.b);

    pageName.textContent = a.title;
    pageArtist.textContent = a.artist || '未知艺人';
    labelTitle.textContent = a.title || '未知专辑';
    labelArtist.textContent = a.artist || '未知艺人';

    // 不改播放队列、不改系统设置：只在队列里按身份定位本专辑歌曲，
    // 点击哪首就从哪首开始「专辑内连播」，播完自动下一首、最后一首回首。
    // 队列可能刚被宿主整体替换、或读取瞬时失败，所以小组为空时再等一拍重读一次；
    // 分组先按专辑 key，退化到「专辑名忽略大小写/空格」比对，避免同名专辑被拆成两半。
    const wantAlbum = normText(a.title);
    const buildTracks = (list) => {
      const hard = a.key ? list.map((s, qi) => ({ s, qi })).filter(e => albumKeyOf(e.s) === a.key) : [];
      if (hard.length || !wantAlbum) return hard;
      return list.map((s, qi) => ({ s, qi })).filter(e => normText(albumNameOf(e.s)) === wantAlbum);
    };
    let queueNow = readQueue(folium);
    let tracks = buildTracks(queueNow);
    if (!tracks.length) {
      await new Promise(r => setTimeout(r, 260));
      const again = readQueue(folium);
      if (again.length) { queueNow = again; tracks = buildTracks(again); }
    }
    tracksForHighlight = tracks.slice();
    const curIdent = ident(readCurrentSong());
    setStatus(`《${a.title}》共 ${tracks.length} 首 · 点击播放，播完自动下一首`);

    if (!tracks.length) {
      pageTracks.innerHTML = `<div class="aw-empty">当前队列里已经没有这张专辑的歌曲了（读取到队列 ${queueNow.length} 首，专辑名「${esc(a.title)}」）。<br>队列可能刚被宿主替换：返回后重新进入这张专辑会重新读取。</div>`;
    } else {
      pageTracks.innerHTML = tracks.map((e, si) => {
        const s = e.s;
        return `
        <div class="aw-track${curIdent && ident(s) === curIdent ? ' cur' : ''}" data-si="${si}">
          <span class="n">${si + 1}</span>
          <span class="t">${esc(textOf(s.title || s.name) || '未知曲目')}</span>
          <span class="a">${esc(textOf(s.artist || s.artists) || '')}</span>
          <span class="d">${fmtDur(s.durationMs)}</span>
        </div>`;
      }).join('');
      pageTracks.querySelectorAll('.aw-track').forEach(row => {
        row.addEventListener('click', async () => {
          const entry = tracks[Number(row.dataset.si)];
          if (!entry) return;
          const title = textOf(entry.s.title || entry.s.name) || '未知曲目';
          setStatus(`正在播放：${title}`);
          try {
            // 队列顺序可能变化，按身份重新定位当前下标；不改动队列本身
            await playEntry(entry);
            // 建立专辑连播链：从这一首开始，播完自动下一首，最后一首回第一首
            chain = { tracks: tracks.slice(), idx: Number(row.dataset.si) };
            chainLastKey = ident(entry.s);
            chainLastState = readPlayState();
            preEnqueuedFor = '';   // 新的一首，重置「已提前入队」标记
            setArm(true, false);   // 开始播放 → 唱臂落下、唱片旋转
            lastPlayState = readPlayState();
            setCurTrack(Number(row.dataset.si));
            setStatus(`正在播放：${title}`);
            toastMsg(`正在播放：${title}`);
          } catch (e) {
            const msg = `播放失败：${friendlyError(e)}`;
            setStatus(msg, true);
            toastMsg(msg);
          }
        });
      });
    }

    const playAllBtn = page.querySelector('[data-act="playall"]');
    const enqBtn = page.querySelector('[data-act="enqueue"]');
    playAllBtn.style.display = enqBtn.style.display = tracks.length ? '' : 'none';
    playAllBtn.onclick = async () => {
      if (!tracks.length) return;
      setStatus(`正在播放《${a.title}》…`);
      try {
        await playEntry(tracks[0]);
        // 建立专辑连播链：从第一首开始，播完自动下一首，最后一首回第一首
        chain = { tracks: tracks.slice(), idx: 0 };
        chainLastKey = ident(tracks[0].s);
        chainLastState = readPlayState();
        preEnqueuedFor = '';   // 新的一首，重置「已提前入队」标记
        setArm(true, false);   // 开始播放 → 唱臂落下、唱片旋转
        lastPlayState = readPlayState();
        setCurTrack(0);
        const msg = `正在播放《${a.title}》，播完自动下一首，最后一首回到第一首`;
        setStatus(msg);
        toastMsg(msg);
      } catch (e) {
        const msg = `播放失败：${friendlyError(e)}`;
        setStatus(msg, true);
        toastMsg(msg);
      }
    };
    enqBtn.onclick = () => {
      const r = enqueueQueueIndexes(folium, tracks.map(e => findQueueIndex(e.s)), tracks.map(e => e.s));
      const msg = `已再次加入队列 ${r.ok} 首${r.fail ? `，${r.fail} 首失败` : ''}`;
      setStatus(msg, r.fail > 0);
      toastMsg(msg);
    };

    // 队列替换过程中宿主可能发出状态事件，显示前再校准一次：进专辑始终停转
    setArm(false, false);
    lastPlayState = readPlayState();
    page.style.display = 'flex';
    syncPageChrome();
    requestAnimationFrame(fitArm);   // 详情页布局生效后再定位唱臂画布
  }

  // ---------- 当前曲目高亮（只同步 UI，不改播放/队列/系统设置）----------
  function setCurTrack(idx) {
    pageTracks.querySelectorAll('.aw-track').forEach((row, i) => row.classList.toggle('cur', i === idx));
  }

  // ---------- 专辑内连播链（不碰队列顺序、不碰系统循环/随机设置）----------
  // chain = { tracks: [{s,qi}...], idx }：用户点了本专辑某首后建立，从那首开始连播。
  // 检测「播完」：宿主把当前曲目从 chainLastKey 切走（切到别的歌 / 停播）即视为上一首播完，
  // 此时用官方 playQueueItem 播放专辑的下一首；最后一首回到第一首。
  let chain = null;          // 当前专辑连播链
  let chainBusy = false;     // 防止自己触发的 songChanged 造成重入
  let chainLastKey = '';     // 上一次记录的当前曲目身份
  let chainLastState = '';   // 上一次记录的播放状态
  let chainCooldown = 0;     // 播完切歌后的短暂静默，避免连跳
  let preEnqueuedFor = '';   // 已为哪一首提前入队过下一首（避免重复 enqueue）

  // 读取播放进度（秒）。Folia getState() 返回 {song,state,position,duration}，单位秒。
  function readProgress() {
    try {
      const st = folium.playback && typeof folium.playback.getState === 'function'
        ? folium.playback.getState() : null;
      if (!st) return null;
      const pos = Number(st.position), dur = Number(st.duration);
      if (!Number.isFinite(pos) || !Number.isFinite(dur) || dur <= 0) return null;
      return { pos, dur, state: String(st.state || '') };
    } catch (_) { return null; }
  }

  // 提前把「专辑下一首」加入播放列表：当前歌播到剩 PRE_ENQUEUE_SEC 秒时触发一次。
  // Folia 没有「插到当前歌正后方」的可靠 API（replaceQueue 实测被宿主拒绝），
  // 因此用官方 enqueue 追加到列表末尾；播完的衔接仍由原有 chain 检测兜底。
  const PRE_ENQUEUE_SEC = 30;
  function preEnqueueNext() {
    if (!chain || chainBusy || disposed || pageAlbumIdx < 0 || page.style.display !== 'flex') return;
    const key = chainLastKey || (chain.tracks[chain.idx] && ident(chain.tracks[chain.idx].s));
    if (!key || preEnqueuedFor === key) return;      // 本首已入队过
    const nextIdx = (chain.idx + 1) % chain.tracks.length;
    const entry = chain.tracks[nextIdx];
    if (!entry) return;
    preEnqueuedFor = key;                             // 先置标记，避免重复
    const r = enqueueQueueIndexes(folium, [findQueueIndex(entry.s)], [entry.s]);
    if (r.ok > 0) {
      const title = textOf(entry.s.title || entry.s.name) || '下一首';
      setStatus(`已将下一首加入播放列表：${title}`);
    } else {
      preEnqueuedFor = '';                            // 入队失败，允许重试
    }
  }

  function currentKeyAndState() {
    let key = '', state = '';
    try {
      const st = folium.playback && typeof folium.playback.getState === 'function'
        ? folium.playback.getState() : null;
      const s = st && (st.song || st.currentSong);
      if (s) key = ident(s);   // 与连播链 / 高亮用同一套稳定身份，避免 ref 重新生成时误判「换歌」
      state = String((st && st.state) || '');
    } catch (_) {}
    return { key, state };
  }

  // 播放连播链的下一首（最后一首回首）。只调用官方播放接口，不改队列/设置。
  async function playChainNext(reason) {
    if (chainBusy || !chain || !chain.tracks.length) return;
    if (disposed || pageAlbumIdx < 0 || page.style.display !== 'flex') return;
    chainBusy = true;
    chainCooldown = Date.now() + 600;
    try {
      const nextIdx = (chain.idx + 1) % chain.tracks.length;  // 最后一首 → 第一首
      const entry = chain.tracks[nextIdx];
      let qi = findQueueIndex(entry.s);
      if (qi < 0) {
        // 队列刚被改过、身份对不上时按下标兜一次，仍限制在同一张专辑内，避免播错歌
        const want = Number(entry.qi);
        const q = readQueue(folium);
        if (Number.isFinite(want) && q[want] && albumKeyOf(q[want]) === albumKeyOf(entry.s)) qi = want;
      }
      if (qi < 0) { chain = null; setStatus('自动播放中断：队列里已找不到下一首', true); return; }
      await playQueueIndex(folium, qi, entry.s);
      chain.idx = nextIdx;
      chainLastKey = ident(entry.s);
      preEnqueuedFor = '';                       // 新的一首，重置「已提前入队」标记
      const cs = currentKeyAndState();
      chainLastState = cs.state || 'playing';
      lastPlayState = readPlayState();
      setArm(true, false);
      setCurTrack(nextIdx);
      const title = textOf(entry.s.title || entry.s.name) || '未知曲目';
      setStatus(`${reason || '自动播放下一首'}：${title}`);
    } catch (e) {
      setStatus(`自动播放失败：${friendlyError(e)}`, true);
    } finally { chainBusy = false; }
  }

  // 切歌 / 停播检测：当前曲目不再是「连播链里正在播放的那首」→ 视为播完。
  function onChainSongChanged() {
    if (!chain || chainBusy || disposed || pageAlbumIdx < 0 || page.style.display !== 'flex') return;
    if (Date.now() < chainCooldown) return;
    const { key, state } = currentKeyAndState();
    if (!key) {
      // 没有当前曲目且之前在播本专辑 → 视为播完停播
      if (chainLastKey && chainLastState === 'playing') void playChainNext('播放结束');
      return;
    }
    // 宿主恰好切到了专辑内的另一首（例如队列顺序本就相邻）：跟随它，更新高亮与位置
    const inChain = chain.tracks.findIndex(e => ident(e.s) === key);
    if (inChain >= 0) {
      const changed = key !== chainLastKey;
      chain.idx = inChain;
      chainLastKey = key;
      chainLastState = state || 'playing';
      if (changed) preEnqueuedFor = '';          // 宿主切到本专辑另一首，重置入队标记
      setCurTrack(inChain);
      return;
    }
    // 切到不属于本专辑的歌，且之前播的是本专辑的歌 → 上一首播完了，拉回专辑下一首
    if (chainLastKey && (chainLastState === 'playing' || chainLastState === 'buffering')) {
      void playChainNext('专辑连播');
    } else {
      // 用户主动在软件里切到别的歌：静默跟随，不强行拉回，但保留链以便下次点歌继续用
      chainLastKey = key;
      chainLastState = state;
    }
  }

  // 原生控制栏切歌时，把当前曲目高亮同步过去（不播放、不跳转）
  try {
    if (folium.events && typeof folium.events.on === 'function') {
      const off = folium.events.on('playback.songChanged', () => {
        if (!disposed) void onChainSongChanged();
        if (disposed || pageAlbumIdx < 0) return;
        const { key } = currentKeyAndState();
        if (!key) return;
        const idx = tracksForHighlight.findIndex(e => ident(e.s) === key);
        if (idx >= 0) setCurTrack(idx);
      });
      if (typeof off === 'function') cleanup.fns.push(off);
      // 原生进度条上的播放 / 暂停键 → 唱臂落下 / 抬起、碟片转 / 停
      const offState = folium.events.on('playback.stateChanged', () => syncArmToPlayback());
      if (typeof offState === 'function') cleanup.fns.push(offState);
    }
  } catch (_) {}
  // 轮询兜底：某些宿主只改状态不发事件，仍能同步唱臂、检测播完切歌。
  const armTimer = setInterval(() => {
    syncArmToPlayback();
    // 播放中且进入最后 PRE_ENQUEUE_SEC 秒 → 提前把下一首加入播放列表
    if (chain && !chainBusy && Date.now() >= chainCooldown) {
      const pr = readProgress();
      if (pr && (pr.state === 'playing' || pr.state === 'buffering') && (pr.dur - pr.pos) <= PRE_ENQUEUE_SEC) {
        preEnqueueNext();
      }
      void onChainSongChanged();
    }
  }, 350);
  cleanup.fns.push(() => clearInterval(armTimer));

  // ---------- 状态与交互 ----------
  // 刚从专辑详情页返回 → 还原离开前的位置；其他进入方式每次换一个起点。
  let target, current;
  const justReturned = wallState.fromAlbum && Date.now() - wallState.returnedAt < 1500 &&
    Number.isFinite(wallState.position);
  wallState.fromAlbum = false;
  if (justReturned) {
    target = modIdx(wallState.position, N);
  } else {
    let r = Math.floor(Math.random() * N);
    if (N > 1 && r === wallState.lastRandom) r = (r + 1) % N;
    wallState.lastRandom = r;
    target = r;
  }
  current = target;
  wallState.position = target;
  let faceUp = -1;
  const opens = new Array(N).fill(0);
  let hovered = -1;
  let dragging = false, moved = false, startX = 0, startTarget = 0, lastX = 0, lastTime = 0, velocity = 0;
  let flingVel = 0;
  const clampIdx = i => Math.max(0, Math.min(N - 1, i));   // 仅用于数组下标安全
  // 无限环形滑动：target 不再夹在 0..N-1，越过末端会绕回开头
  function setTarget(v) {
    target = v;
    wallState.position = v;   // 记住位置，供从专辑返回时还原
  }
  function nearestTarget(i) {
    const d = modIdx(i - target + N / 2, N) - N / 2;
    return target + d;
  }
  function closeFace() { faceUp = -1; }
  function pxToUnits(px) {
    const h = 2 * camera.position.z * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    return px * (h * camera.aspect / (root.clientWidth || 1));
  }
  const raycaster = new THREE.Raycaster();
  const el = renderer.domElement;
  const listeners = [];
  function on(node, type, fn, opt) {
    node.addEventListener(type, fn, opt);
    listeners.push([node, type, fn, opt]);
  }
  on(el, 'pointerdown', e => {
    dragging = true; moved = false; flingVel = 0;
    startX = lastX = e.clientX; startTarget = target; velocity = 0; lastTime = performance.now();
    try { el.setPointerCapture(e.pointerId); } catch (_) {}
  });
  on(el, 'pointermove', e => {
    const r = el.getBoundingClientRect();
    const nx = ((e.clientX - r.left) / r.width) * 2 - 1;
    const ny = -((e.clientY - r.top) / r.height) * 2 + 1;
    raycaster.setFromCamera({ x: nx, y: ny }, camera);
    const hits = raycaster.intersectObjects(items.filter(Boolean).map(a => a.mesh), false);
    hovered = hits.length ? hits[0].object.userData.index : -1;
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > 4) moved = true;
    if (moved) closeFace();
    setTarget(startTarget - pxToUnits(dx) / .34);
    const now = performance.now(), dt = now - lastTime;
    if (dt > 0) { velocity = (e.clientX - lastX) / dt; lastX = e.clientX; lastTime = now; }
  });
  on(el, 'pointerup', e => {
    if (!dragging) return;
    dragging = false;
    try { el.releasePointerCapture(e.pointerId); } catch (_) {}
    if (!moved) {
      const r = el.getBoundingClientRect();
      const nx = ((e.clientX - r.left) / r.width) * 2 - 1;
      const ny = -((e.clientY - r.top) / r.height) * 2 + 1;
      raycaster.setFromCamera({ x: nx, y: ny }, camera);
      const hits = raycaster.intersectObjects(items.filter(Boolean).map(a => a.mesh), false);
      if (hits.length) {
        const idx = hits[0].object.userData.index;
        if (faceUp === idx) {
          // 封面已展开 → 再次点击同一张进入该专辑详情页
          openAlbumPage(idx).catch(e => setStatus(`打开专辑失败：${String((e && e.message) || e)}`, true));
        } else {
          setTarget(nearestTarget(idx));   // 环形最短路径，不会反向绕一整圈
          faceUp = idx;
        }
      }
    } else {
      const idle = performance.now() - lastTime;
      const v = idle > 90 ? 0 : velocity;
      flingVel = THREE.MathUtils.clamp(-v * pxToUnits(1) / .34 * 16, -1.2, 1.2);
    }
  });
  on(el, 'pointercancel', () => { dragging = false; });
  on(el, 'wheel', e => {
    e.preventDefault(); closeFace();
    setTarget(target + (e.deltaY > 0 ? 1 : -1) * (Math.abs(e.deltaY) > 60 ? 2 : 1));
  }, { passive: false });
  on(window, 'keydown', e => {
    if (e.key === 'Escape') {
      if (page.style.display === 'flex') closeAlbumPage();
      else closeFace();
      return;
    }
    if (page.style.display === 'flex') return;   // 详情页打开时忽略滑动
    if (e.key === 'ArrowRight') { setTarget(Math.round(target) + 1); closeFace(); }
    if (e.key === 'ArrowLeft') { setTarget(Math.round(target) - 1); closeFace(); }
  });
  const onResize = () => { fitRoot(); fitCamera(); syncPageChrome(); if (page.style.display === 'flex') fitArm(); };
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
  if (ro) {
    ro.observe(root);
    if (container) ro.observe(container);
    // 宿主切页动画结束时容器尺寸才稳定，补一帧重算
    requestAnimationFrame(() => { fitRoot(); fitCamera(); });
    setTimeout(onResize, 120);
    setTimeout(onResize, 500);
  } else on(window, 'resize', onResize);

  // ---------- 渲染循环 ----------
  let raf = 0, armRaf = 0;
  // 唱臂独立循环：仅详情页打开时渲染，缓动落下/抬起角度；关闭时跳过以省性能
  function animateArm() {
    armRaf = requestAnimationFrame(animateArm);
    if (disposed || !armRenderer || page.style.display !== 'flex') return;
    armCur += (armTarget - armCur) * .12;
    armGroup.rotation.z = armCur;
    armRenderer.render(armScene, armCamera);
  }
  function halfExt(theta) { return (W * Math.abs(Math.cos(theta)) + T * Math.abs(Math.sin(theta))) / 2; }
  let lastCap = -1;
  let tintCur = new THREE.Color(0x161a1c), tintTarget = new THREE.Color(0x161a1c);

  function animate() {
    if (disposed) return;
    // 根节点被外部移除（切页/清理/残留回收）→ 自动结束渲染循环并完整释放
    if (!root.isConnected) { baseDispose(); return; }
    raf = requestAnimationFrame(animate);

    // 播放列表为空：显示空状态提示，不跑依赖专辑的环形计算（避免 N=0 除零）。
    if (N === 0) {
      loadEl.style.display = 'flex';
      loadEl.textContent = '播放列表为空\n把歌曲加入 Folia 的播放列表后，专辑会自动出现在这里';
      countEl.textContent = '';
      tEl.textContent = ''; aEl.textContent = '';
      capEl.style.opacity = '0';
      root.querySelector('.aw-hint').style.display = 'none';
      renderer.render(scene, camera);
      return;
    }

    if (!dragging && Math.abs(flingVel) > .0015) {
      setTarget(target + flingVel);
      flingVel *= .95;
      if (Math.abs(flingVel) <= .0015) { flingVel = 0; setTarget(Math.round(target)); }
    }
    current += (target - current) * .12;

    const cmod = modIdx(current, N);
    // 每隔一小段时间给视野附近的专辑补封面（环形环绕）
    if (performance.now() - lastPump > 200) {
      lastPump = performance.now();
      pumpCovers(modIdx(Math.round(current), N));
    }

    for (let i = 0; i < N; i++) {
      const want = i === faceUp ? 1 : 0;
      opens[i] += (want - opens[i]) * (want ? .085 : .20);
      if (opens[i] < .001) opens[i] = 0;
    }

    const theta = new Array(N), xs = new Array(N), ds = new Array(N), wid = new Array(N);
    for (let i = 0; i < N; i++) {
      // 环形相对距离：越过末端就接到开头，远处专辑仍然往后退
      let d = i - cmod;
      if (d > N / 2) d -= N;
      if (d < -N / 2) d += N;
      ds[i] = d;
      wid[i] = halfExt(SPACE_ANGLE + (FACE_TILT - SPACE_ANGLE) * opens[i]);
    }
    xs[0] = 0;
    for (let i = 1; i < N; i++) xs[i] = xs[i - 1] + wid[i - 1] + wid[i] + GAP;
    const loop = xs[N - 1] + wid[N - 1] + wid[0] + GAP;   // 绕一整圈的宽度
    const f = Math.floor(cmod), c = (f + 1) % N, t = cmod - f;
    const nextX = f === N - 1 ? xs[0] + loop : xs[c];
    const offset = xs[f] * (1 - t) + nextX * t;

    items.forEach((a, i) => {
      if (!a) return;
      const ad = Math.abs(ds[i]);
      // 取离视野中心最近的一圈副本：跨过末端时从开头无缝接上
      const pos = xs[i] + Math.round((offset - xs[i]) / loop) * loop;
      const worldX = pos - offset;
      const phi = Math.asin(THREE.MathUtils.clamp(worldX / ARC_R, -1, 1));
      const sideTheta = SIDE_BASE + phi;
      theta[i] = sideTheta + (FACE_TILT - sideTheta) * opens[i];
      const arcZ = ARC_R * (Math.cos(phi) - 1);
      a.group.position.set(worldX, 0, arcZ - Math.pow(ad, 1.25) * .02 + opens[i] * .20);
      a.group.rotation.y = theta[i];
      a.group.rotation.z = FACE_TILT * .05 * opens[i];
    });

    const capAmt = faceUp >= 0 ? opens[faceUp] : 0;
    capEl.style.opacity = (capAmt * .96).toFixed(3);
    capEl.style.transform = `translateY(${((1 - capAmt) * 8).toFixed(1)}px)`;

    const shown = faceUp >= 0 ? faceUp : modIdx(Math.round(current), N);
    if (shown !== lastCap) {
      lastCap = shown;
      if (tEl.textContent !== (albums[shown] && albums[shown].title)) {
        tEl.textContent = albums[shown] ? albums[shown].title : '';
        aEl.textContent = albums[shown] ? albums[shown].artist : '';
        countEl.textContent = `${String(shown + 1).padStart(2, '0')} / ${N}`;
      }
      const dom = items[shown] && items[shown].dom;
      if (dom) tintTarget = new THREE.Color('#' + dom.hex).multiplyScalar(.55 + (1 - dom.sat) * .18);
    }
    tintCur.lerp(tintTarget, .035);
    tintLight.color.copy(tintCur).multiplyScalar(1.8);
    // 底色跟随宿主主题；唱片主色只作为一层很淡的光晕叠加
    root.style.background =
      `radial-gradient(120% 90% at 50% 42%, rgba(${Math.round(tintCur.r*255)},${Math.round(tintCur.g*255)},${Math.round(tintCur.b*255)},.28) 0%, rgba(0,0,0,0) 72%), var(--bg-color,#070707)`;

    renderer.render(scene, camera);
    if (loadEl.parentNode) loadEl.remove();   // 第一帧渲染出来立刻撤掉遮罩
  }
  animate();
  if (armRenderer) animateArm();

  // ---------- 卸载 ----------
  // 注意顺序：baseDispose 负责置 disposed=true 并移除根节点/样式，
  // 这里不能先置 disposed，否则守卫会让 baseDispose 直接返回、根节点残留。
  return () => {
    cancelAnimationFrame(raf);
    if (armRaf) cancelAnimationFrame(armRaf);
    if (ro) ro.disconnect();
    for (const [node, type, fn, opt] of listeners) {
      try { node.removeEventListener(type, fn, opt); } catch (_) {}
    }
    boxGeo.dispose();
    for (const a of items) {
      if (!a) continue;
      for (const m of a.mesh.material) {
        if (m.map) m.map.dispose();
        m.dispose();
      }
    }
    try { renderer.dispose(); } catch (_) {}
    if (renderer.domElement.parentNode) renderer.domElement.remove();
    baseDispose();
  };
}
