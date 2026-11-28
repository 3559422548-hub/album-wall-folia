// client.mjs — 3D 专辑墙（Folium homeTab 整页）
//
// 用官方 folium.registries.homeTabs 在首页导航末尾加一个整页；
// 页面里用 Three.js 把「播放队列里的真实专辑」排成带厚度的 3D 唱片盒。
//
// 数据：folium.internals.stores.playback.getState().playQueue（宿主自己也在用的同一份），
//       每首歌的 album = { id, name, coverUrl, ... }；按 album 名/ID 去重分组。
//       播放列表为空时不显示任何专辑；单张专辑缺封面时用内置示例图兜底。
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

const label = (zh, en) => ({ 'zh-CN': zh, en });

// 页面上可见的版本标记：用于确认 Folia 实际运行的是哪一份代码
const MOD_VERSION = 'v23';

// Three.js 动态加载（只加载一次）
let threePromise = null;
function loadThree() {
  if (!threePromise) threePromise = import('./vendor/three.module.js');
  return threePromise;
}

// 读取当前播放队列（每次调用都拿最新状态）
function readQueue(folium) {
  try {
    const snap = folium.internals && folium.internals.stores &&
      folium.internals.stores.playback && folium.internals.stores.playback.getState &&
      folium.internals.stores.playback.getState();
    const q = snap && snap.playQueue;
    if (Array.isArray(q)) return q;
  } catch (_) {}
  return [];
}

// 专辑分组 key（与队列歌曲的 album 字段对应）
function albumKeyOf(song) {
  const al = song && song.album;
  if (!al) return null;
  const name = typeof al.name === 'string' ? al.name.trim() : '';
  if (!name) return null;
  return (al.id || al.entityId) ? `id:${al.id || al.entityId}` : `name:${name}`;
}

// 取真实专辑：播放队列按专辑分组（优先 album.id，其次 name）
function readAlbums(folium) {
  const groups = [];
  const seen = new Map();
  try {
    for (const s of readQueue(folium)) {
      const key = albumKeyOf(s);
      if (!key || seen.has(key)) continue;
      const al = s.album;
      const name = al.name;
      const coverUrl = (al && (al.coverUrl || al.cover)) || s.coverUrl || '';
      seen.set(key, groups.length);
      groups.push({ key, title: name, artist: (s.artist || (Array.isArray(s.artists) ? s.artists[0] : '')) || '', cover: coverUrl });
    }
  } catch { /* 内部 store 不可用时按空队列处理 */ }
  // 没有播放列表就不显示任何专辑（不再回退内置示例假专辑）。
  if (groups.length === 0) return [];
  // 真实专辑若缺封面，用同序号占位图兜底；专辑本身仍是队列里的真数据
  return groups.map((g, i) => (g.cover ? g : { ...g, cover: SAMPLE[i % SAMPLE.length].cover }));
}

// ---------- 播放：内部队列下标 → 官方播放接口 ----------
// 关键点：folium.internals 里拿到的 playQueue 是宿主内部歌曲对象，通常**没有**
// `ref` 字段；而 folium.playback.playSong 要求传入带 `ref` 的公开歌曲 DTO。
// 直接把内部对象传给 playSong 会抛 "song-ref-required"，且 playSong 是 async，
// 外层 try/catch 抓不到 → 表现为"点击歌曲没反应"。
// 因此优先用官方的 playQueueItem(队列下标) 播放；没有该接口时退到 getQueue 的 DTO。
// 读取公开队列 DTO（带 ref，供 playSong / enqueue 兜底用）。
// 真实 getQueue 单次 limit 上限 500，这里分页读全，避免大播放列表被截断。
function readPublicDtos(folium) {
  try {
    if (!folium.playback || typeof folium.playback.getQueue !== 'function') return null;
    const PAGE = 500;
    const first = folium.playback.getQueue({ offset: 0, limit: PAGE });
    if (!first) return null;
    const all = (first.items || []).map(x => (x && x.song) || x).filter(Boolean);
    const total = Number.isFinite(first.length) ? first.length : all.length;
    let offset = all.length;
    while (offset < total) {
      const page = folium.playback.getQueue({ offset, limit: PAGE });
      const its = (page && page.items) || [];
      if (!its.length) break;
      for (const x of its) { const d = (x && x.song) || x; if (d) all.push(d); }
      offset += its.length;
    }
    return all;
  } catch (_) { return null; }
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

// 跨 mount 保留墙的状态：宿主切页会重新 mount，而进专辑会把队列替换成单专辑。
// 墙的专辑列表用快照，避免返回时只剩一张；位置也记住，供「从专辑返回」还原。
const wallState = {
  albums: null,       // 墙的专辑快照（首次 / 队列变多时更新）
  position: null,     // 上次停留的连续位置
  fromAlbum: false,   // 下一次 mount 是否刚从专辑详情页返回
  returnedAt: 0,
  lastRandom: -1,
};
const modIdx = (v, n) => ((v % n) + n) % n;
function albumsForWall(folium) {
  // 墙完全以当前播放列表为准：有歌就按专辑分组显示，没歌就显示空状态。
  // 不再用历史快照补专辑——用户明确要求「没有播放列表时不用显示专辑」。
  const now = readAlbums(folium);
  wallState.albums = now;
  return now;
}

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
      document.querySelectorAll('[data-album-wall-root="1"]').forEach(n => n.remove());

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
          const ownRoot = document.querySelector('[data-album-wall-root="1"]');
          const ownLoad = ownRoot && ownRoot.querySelector('.aw-load');
          if (ownLoad) {
            ownLoad.textContent = `3D 专辑墙挂载失败\n${msg}`;
          } else if (!session.cancelled) {
            const fatal = document.createElement('div');
            fatal.setAttribute('data-album-wall-root', '1');
            fatal.style.cssText = 'position:fixed;left:24px;right:24px;top:120px;z-index:2147483000;padding:18px;background:#181014;color:#ffd7df;border:1px solid #7d3344;white-space:pre-wrap;font:13px/1.7 sans-serif';
            fatal.textContent = `3D 专辑墙挂载失败\n${msg}`;
            document.body.appendChild(fatal);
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
    .aw-page-back{margin-top:auto;padding-top:14px;font-size:11px;opacity:.46;letter-spacing:1px;cursor:pointer;}
    .aw-page-back:hover{opacity:.85;}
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
    .aw-stage-bg,.aw-stage-veil{display:none;}
    /* 封面与黑胶放在同一个居中组合里：任何窗口宽度下遮掩比例都固定 */
    .aw-combo{position:relative;flex:none;width:min(100%,1080px);height:min(100%,680px);}
    /* 后面的实体专辑封面 */
    .aw-stage-cover{position:absolute;left:0;top:50%;width:58%;aspect-ratio:1/1;
      transform:translateY(-50%) rotate(-4deg);object-fit:cover;
      border:7px solid color-mix(in srgb, var(--text-primary,#f7f4ee) 88%, var(--bg-color,#070707));
      border-radius:3px;z-index:2;box-shadow:0 26px 62px rgba(0,0,0,.62),0 2px 8px rgba(0,0,0,.4);}
    /* 前面的半透明磨砂黑胶：颜色取封面主色（提高不透明度，让颜色明确可辨） */
    .aw-vinyl{position:absolute;left:44%;top:50%;width:60%;aspect-ratio:1/1;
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
    /* 唱臂：点一下抬起/落下；落下时唱片转动，抬起时暂停 */
    .aw-tonearm{position:absolute;right:1%;top:4%;width:150px;height:300px;z-index:6;cursor:pointer;}
    .aw-arm-pivot{position:absolute;right:10px;top:10px;width:56px;height:56px;border-radius:50%;
      background:radial-gradient(circle at 34% 28%,#59606a,#1a1d21 72%);
      box-shadow:0 8px 20px rgba(0,0,0,.5),inset 0 1px 2px rgba(255,255,255,.4);}
    .aw-arm-pivot::after{content:'';position:absolute;left:50%;top:50%;width:18px;height:18px;
      transform:translate(-50%,-50%);border-radius:50%;background:#0e1012;box-shadow:inset 0 1px 3px rgba(0,0,0,.8);}
    .aw-arm-swing{position:absolute;left:112px;top:38px;width:0;height:0;transform-origin:0 0;
      transform:rotate(8deg);transition:transform .6s cubic-bezier(.22,.75,.25,1);}
    .aw-page.arm-up .aw-arm-swing{transform:rotate(-18deg);}
    .aw-page.arm-up .aw-vinyl{animation-play-state:paused;}
    .aw-arm{position:absolute;left:-3.5px;top:0;width:7px;height:180px;border-radius:5px;
      background:linear-gradient(90deg,#777e86,#eef1f3 46%,#798087);
      box-shadow:0 3px 10px rgba(0,0,0,.5);}
    .aw-head{position:absolute;left:-19px;top:176px;width:38px;height:16px;border-radius:3px;
      background:linear-gradient(#33373c,#0c0e10);
      box-shadow:0 5px 12px rgba(0,0,0,.55);}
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
  // 挂进宿主页签容器（可能是 ShadowRoot）：用原生控制栏/进度条/小组件，
  // 不再自己造一个盖在 body 顶层的假播放栏。
  const styleHost = (() => {
    try { const r = container && typeof container.getRootNode === 'function' ? container.getRootNode() : null; if (r && r !== document) return r; } catch (_) {}
    return document.head;
  })();
  styleHost.appendChild(style);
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

  // ---------- 几何参数（与 demo 最后一版一致）----------
  const W = 2.00, H = 2.00, T = 0.10, GAP = 0.015;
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

  const albums = albumsForWall(folium);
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
  let loading = 0, okCount = 0, failCount = 0, lastPump = 0;

  function fetchCover(url) {
    return new Promise((resolve) => {
      let done = false;
      const img = new Image();
      const finish = (ok) => {
        if (done) return; done = true;
        clearTimeout(timer);
        resolve(ok ? img : null);
      };
      const timer = setTimeout(() => finish(false), 8000);
      img.crossOrigin = 'anonymous';
      img.onload = () => finish(img.naturalWidth > 2);
      img.onerror = () => finish(false);
      img.src = url;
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
    const url = albums[i] && albums[i].cover;
    if (!url) { it.tried = true; return; }
    it.tried = true;
    loading++;
    refreshSub();
    fetchCover(url).then((img) => {
      loading--;
      if (disposed) return;
      if (!img) { failCount++; refreshSub(); return; }
      try { applyCover(i, img); okCount++; } catch (_) { failCount++; }
      refreshSub();
    });
  }

  function refreshSub() {
    const sub = root.querySelector('.aw-sub');
    if (!sub) return;
    if (loading > 0) sub.textContent = `${MOD_VERSION} · 播放队列里的专辑 · ${N} 张 · 封面载入中 ${okCount}`;
    else if (failCount > 0 && okCount === 0) sub.textContent = `${MOD_VERSION} · 播放队列里的专辑 · ${N} 张 · 封面被应用拦截，显示为色块`;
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
        <div class="aw-page-back">← 返回专辑墙（Esc）</div>
      </section>
      <section class="aw-page-stage">
        <img class="aw-stage-bg" alt="">
        <div class="aw-stage-veil"></div>
        <div class="aw-combo">
          <img class="aw-stage-cover" alt="">
          <div class="aw-vinyl">
            <div class="aw-vinyl-label"><div class="aw-label-text"><span class="aw-label-title"></span><span class="aw-label-artist"></span></div></div>
            <div class="aw-vinyl-spindle"></div>
          </div>
          <div class="aw-tonearm"><i class="aw-arm-pivot"></i><div class="aw-arm-swing"><i class="aw-arm"></i><i class="aw-head"></i></div></div>
        </div>
      </section>
    </div>
  `;
  root.appendChild(page);
  const stageBg = page.querySelector('.aw-stage-bg');
  const stageCover = page.querySelector('.aw-stage-cover');
  const labelTitle = page.querySelector('.aw-label-title');
  const labelArtist = page.querySelector('.aw-label-artist');
  const pageName = page.querySelector('.aw-page-name');
  const pageArtist = page.querySelector('.aw-page-artist');
  const pageTracks = page.querySelector('.aw-page-tracks');
  const pageStatus = page.querySelector('.aw-page-status');
  const tonearm = page.querySelector('.aw-tonearm');
  let pageAlbumIdx = -1;
  let tracksForHighlight = [];   // 当前详情页曲目（供原生切歌时同步高亮）
  let armDown = true;

  function setStatus(msg, isErr) {
    pageStatus.textContent = msg || '';
    pageStatus.className = 'aw-page-status' + (isErr ? ' err' : '');
  }

  function closeAlbumPage() {
    pageAlbumIdx = -1;
    tracksForHighlight = [];
    chain = null; chainLastKey = ''; chainLastState = ''; chainCooldown = 0;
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
    if (!state || state === lastPlayState) return;
    lastPlayState = state;
    setArm(state === 'playing' || state === 'buffering', true);
  }

  tonearm.title = '点击抬起 / 落下唱臂（同步播放 / 暂停）';
  tonearm.addEventListener('click', async e => {
    e.stopPropagation();
    const before = readPlayState();
    const wantDown = !armDown;
    setArm(wantDown, true);
    lastPlayState = wantDown ? 'playing' : 'paused';
    const pb = folium.playback;
    try {
      if (wantDown) { if (pb && typeof pb.play === 'function') await pb.play(); }
      else { if (pb && typeof pb.pause === 'function') await pb.pause(); }
    } catch (err) {
      // 失败则回到真实播放状态，避免唱臂与实际播放不一致
      lastPlayState = before;
      setArm(before === 'playing' || before === 'buffering', false);
      setStatus(`唱臂切换失败：${friendlyError(err)}`, true);
    }
  });

  const ident = s => s
    ? String(s.ref || s.id || s.entityId || `${s.title || s.name || ''}|${s.artist || ''}`)
    : '';
  // 点击时按歌曲身份找当前下标（队列可能变化，不用打开页面时的旧下标）
  const findQueueIndex = s => readQueue(folium).findIndex(x => ident(x) === ident(s));

  async function openAlbumPage(i) {
    const a = albums[i];
    const it = items[i];
    if (!a) return;
    pageAlbumIdx = i;
    chain = null; chainLastKey = ''; chainLastState = ''; chainCooldown = 0;
    setArm(false, false);   // 进专辑先停转，点歌 / 开始播放后才落臂
    lastPlayState = readPlayState();   // 以打开瞬间为基准，避免替换队列时误判为手动暂停

    // 封面：优先用已加载的原图；失败则退到程序生成的占位图
    const src = (it && it.img && it.img.src) || a.cover || '';
    const fallback = placeholderDataURL(i);
    const useFallback = () => {
      stageCover.onerror = null; stageBg.onerror = null;
      stageCover.src = fallback; stageBg.src = fallback;
    };
    stageCover.onerror = useFallback;
    stageBg.onerror = useFallback;
    stageCover.src = src || fallback;
    stageBg.src = src || fallback;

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
    const queueNow = readQueue(folium);
    const tracks = a.key
      ? queueNow.map((s, qi) => ({ s, qi })).filter(e => albumKeyOf(e.s) === a.key)
      : [];
    tracksForHighlight = tracks.slice();
    let curIdent = '';
    try {
      const snap = folium.internals && folium.internals.stores.playback.getState();
      curIdent = ident(snap && snap.currentSong);
    } catch (_) {}
    setStatus(`《${a.title}》共 ${tracks.length} 首 · 点击播放，播完自动下一首`);

    if (!tracks.length) {
      pageTracks.innerHTML = '<div class="aw-empty">当前队列里已经没有这张专辑的歌曲了（队列可能已变化）。<br>重新把专辑加入队列后再试。</div>';
    } else {
      pageTracks.innerHTML = tracks.map((e, si) => {
        const s = e.s;
        return `
        <div class="aw-track${curIdent && ident(s) === curIdent ? ' cur' : ''}" data-si="${si}">
          <span class="n">${si + 1}</span>
          <span class="t">${esc(s.title || s.name || '未知曲目')}</span>
          <span class="a">${esc((s.artist || (Array.isArray(s.artists) ? s.artists.map(x => x && x.name).filter(Boolean).join(', ') : '')) || '')}</span>
          <span class="d">${fmtDur(s.durationMs)}</span>
        </div>`;
      }).join('');
      pageTracks.querySelectorAll('.aw-track').forEach(row => {
        row.addEventListener('click', async () => {
          const entry = tracks[Number(row.dataset.si)];
          if (!entry) return;
          const title = entry.s.title || entry.s.name || '未知曲目';
          setStatus(`正在播放：${title}`);
          try {
            // 队列顺序可能变化，按身份重新定位当前下标；不改动队列本身
            const qi = findQueueIndex(entry.s);
            if (qi < 0) throw new Error('队列里已经没有这首歌，请返回后重新打开这张专辑');
            await playQueueIndex(folium, qi, entry.s);
            // 建立专辑连播链：从这一首开始，播完自动下一首，最后一首回第一首
            chain = { tracks: tracks.slice(), idx: Number(row.dataset.si) };
            chainLastKey = ident(entry.s);
            chainLastState = readPlayState();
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
        const qi = findQueueIndex(tracks[0].s);
        if (qi < 0) throw new Error('队列里已经没有这首歌，请返回后重新打开这张专辑');
        await playQueueIndex(folium, qi, tracks[0].s);
        // 建立专辑连播链：从第一首开始，播完自动下一首，最后一首回第一首
        chain = { tracks: tracks.slice(), idx: 0 };
        chainLastKey = ident(tracks[0].s);
        chainLastState = readPlayState();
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

  function currentKeyAndState() {
    let key = '', state = '';
    try {
      const st = folium.playback && typeof folium.playback.getState === 'function'
        ? folium.playback.getState() : null;
      const s = st && (st.song || st.currentSong);
      if (s) key = String(s.id ?? s.entityId ?? s.ref ?? `${s.title || s.name || ''}|${s.artist || ''}`);
      state = String((st && st.state) || '');
    } catch (_) {}
    if (!key) {
      try {
        const snap = folium.internals.stores.playback.getState();
        const s = snap && snap.currentSong;
        if (s) key = String(s.id ?? s.entityId ?? s.ref ?? `${s.title || s.name || ''}|${s.artist || ''}`);
        state = String((snap && snap.state) || state);
      } catch (_) {}
    }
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
      const qi = findQueueIndex(entry.s);
      if (qi < 0) { chain = null; return; }
      await playQueueIndex(folium, qi, entry.s);
      chain.idx = nextIdx;
      chainLastKey = ident(entry.s);
      const cs = currentKeyAndState();
      chainLastState = cs.state || 'playing';
      lastPlayState = readPlayState();
      setArm(true, false);
      setCurTrack(nextIdx);
      const title = entry.s.title || entry.s.name || '未知曲目';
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
      chain.idx = inChain;
      chainLastKey = key;
      chainLastState = state || 'playing';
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
    if (chain && !chainBusy && Date.now() >= chainCooldown) void onChainSongChanged();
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
  const onResize = () => { fitRoot(); fitCamera(); };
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
  let raf = 0;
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

  // ---------- 卸载 ----------
  // 注意顺序：baseDispose 负责置 disposed=true 并移除根节点/样式，
  // 这里不能先置 disposed，否则守卫会让 baseDispose 直接返回、根节点残留。
  return () => {
    cancelAnimationFrame(raf);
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
