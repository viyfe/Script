/**
 * 酷狗音乐 VIP 解锁 —— 插件同构版 v3.0.0
 *
 * 目标：把 KuGouCK.dylib 的行为按 1:1 搬到代理层。插件是"App 进程内中间人"，
 * 本脚本是"网络层中间人"，两阶段文件名同一个，靠 $response 是否存在自动分流：
 *
 *   http-request 阶段  → 对应 +[KuGouViPHelper handleRequest:]
 *   http-response 阶段 → 对应 +[KuGouViPHelper handleResponse:data:]
 *
 * ┌────────────────────────────┬──────────────────────────────────────────────┐
 * │ 插件（dylib）               │ 本脚本                                        │
 * ├────────────────────────────┼──────────────────────────────────────────────┤
 * │ %ctor → +install            │ 首次运行写 $persistentStore 开关 + 通知       │
 * │ NSURLProtocol registerClass │ 代理层 MITM（Surge/QuanX 代劳）               │
 * │ swizzle protocolClasses     │ 同上，无需实现                                │
 * │ +handleRequest:             │ handleRequestPhase()                          │
 * │ +handleResponse:data:       │ handleResponsePhase()                         │
 * │ 三次 stringByReplacing...   │ RAW_REPLACE 表（先跑，非 JSON 也生效）         │
 * │ +processKuGouKSong:url:     │ patchSongList()（注入 play_url/is_vip/timeline）│
 * │ +kuwoRidForSong:artist:     │ kuwoSearch()                                  │
 * │ +resolveViaKuwoForSong:     │ kuwoDirect() + isFullTrack()                  │
 * │ +resolveMusicURLForHash:    │ kgMetaByHash() → 酷我链                        │
 * │ HttpIPGet（DoH）             │ 不需要（系统解析即可）                         │
 * │ zx_connectionProxyDictionary│ 不需要（脚本本身就在代理里）                   │
 * │ KuGouCustomAlert            │ $notification.post                            │
 * └────────────────────────────┴──────────────────────────────────────────────┘
 *
 * 配置（Surge 示例，QuanX/Loon 见 config.snippet.conf）：
 *   [Script]
 *   酷狗请求 = type=http-request, pattern=^https?://(wwwapi|gateway|m|login\.user|vip)\.kugou\.com/.*, script-path=kugouapi.js
 *   酷狗响应 = type=http-response, pattern=^https?://.*\.kugou\.com/.*, requires-body=1, max-size=0, script-path=kugouapi.js
 *   [MITM]
 *   hostname = %APPEND% wwwapi.kugou.com, gateway.kugou.com, m.kugou.com, login.user.kugou.com, vip.kugou.com, songsearch.kugou.com, mobilecdn.kugou.com, search.kuwo.cn, antiserver.kuwo.cn
 */

const CFG = {
  version: "3.0.0",
  quality: "mp3",        // mp3（实测可用）| flac（免费出口被拒，自动回退）
  listResolveLimit: 3,   // 列表/详情类响应最多解析几首歌的直链（防超时）
  debug: true,
};

const UA_KG =
  "KuGou/20230 (iPhone; iOS 17.0; Scale/3.00)";
const UA_WEB =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

const $ = new Env("酷狗音乐");

/* ================================================================== */
/* 通用工具                                                            */
/* ================================================================== */

function log(...m) {
  if (CFG.debug) console.log(m.join(" "));
}

function errText(e) {
  if (e instanceof Error) return e.message || String(e);
  if (typeof e === "string") return e;
  try {
    const s = JSON.stringify(e);
    if (s && s !== "{}") return s;
  } catch (_) {}
  return String(e);
}

function toObj(v, fb) {
  if (v && typeof v === "object") return v;
  try {
    return JSON.parse(v);
  } catch (_) {
    return fb === undefined ? null : fb;
  }
}

function getQueryParam(url, key) {
  const m = String(url).match(new RegExp(`[?&]${key}=([^&]*)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function guessExt(url, fb) {
  const p = String(url || "").split("?")[0];
  const m = p.match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : fb || "mp3";
}

function norm(s) {
  return String(s || "")
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, "")
    .replace(/[\s\-_·,，.。!！?？'"“”‘’]/g, "")
    .toLowerCase();
}

async function httpGet(url, headers, timeout) {
  const h = Object.assign(
    { "User-Agent": UA_WEB, Accept: "application/json, text/plain, */*", "Accept-Language": "zh-CN,zh;q=0.9" },
    headers || {}
  );
  try {
    const res = await $.fetch(url, { headers: h, timeout: timeout || 7000 });
    return { status: res.statusCode || res.status, body: res.body || "" };
  } catch (e) {
    return { status: 0, body: "", error: errText(e) };
  }
}

/* ================================================================== */
/* 换链：对应 +resolveMusicURLForHash: / +kuwoRidForSong: /           */
/*          +resolveViaKuwoForSong:                                   */
/* ================================================================== */

/** ① getSongInfo：任何歌都给歌名/歌手；版权歌 url 为空 */
async function kgMetaByHash(hash) {
  const url = `https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${encodeURIComponent(hash)}`;
  const { body } = await httpGet(url, null, 6000);
  const j = toObj(body, null);
  if (!j || j.errcode) return null;
  return {
    url: typeof j.url === "string" ? j.url.trim() : "",
    songName: j.songName || "",
    artist: String(j.author_name || j.singerName || "").split(/[、,&]/)[0].trim(),
    ext: (j.extName || "").toLowerCase(),
    bitRate: Number(j.bitRate) || 0,
    timeLength: Number(j.timeLength) || 0,
    fileSize: Number(j.fileSize) || 0,
    privilege: j.privilege,
    payType: j.pay_type,
  };
}

/** ② 酷我搜索（r.s 是单引号伪 JSON，按记录切分） */
async function kuwoSearch(song, artist) {
  const kw = `${song} ${artist || ""}`.trim();
  if (!kw) return [];
  const url =
    `http://search.kuwo.cn/r.s?all=${encodeURIComponent(kw)}` +
    `&ft=music&itemset=web_2013&client=kt&pn=0&rn=10&rformat=json&encoding=utf8`;
  const { body } = await httpGet(url, { Referer: "http://www.kuwo.cn/" }, 6000);
  if (!body) return [];

  const out = [];
  for (const chunk of body.split("'MUSICRID':'").slice(1)) {
    const rid = (chunk.match(/^(MUSIC_\d+)/) || [])[1];
    if (!rid) continue;
    const name = (chunk.match(/'NAME':'([^']*)'/) || [])[1] || (chunk.match(/'SONGNAME':'([^']*)'/) || [])[1] || "";
    const art = (chunk.match(/'ARTIST':'([^']*)'/) || [])[1] || "";
    out.push({
      rid,
      name: name.replace(/&nbsp;/g, " ").replace(/&apos;/g, "'"),
      artist: art.replace(/&nbsp;/g, " ").replace(/\\\\u0026/g, "&"),
    });
  }
  return out;
}

function rankCandidates(list, song, artist) {
  const ns = norm(song);
  const na = norm(artist);
  return list
    .map((it) => {
      let score = 0;
      const nName = norm(it.name);
      const nArt = norm(it.artist);
      if (nName === ns) score += 3;
      else if (nName.includes(ns) || ns.includes(nName)) score += 1;
      if (na && nArt === na) score += 3;
      else if (na && nArt.includes(na)) score += 2;
      if (/伴奏|纯音乐|翻唱|cover|现场|live|remix|dj|铃声/i.test(it.name)) score -= 2;
      return Object.assign({}, it, { score });
    })
    .filter((it) => it.score >= 1)
    .sort((a, b) => b.score - a.score);
}

/** 完整曲 / 试听片段判别（纯 URL 启发式，零额外请求） */
function isFullTrack(u) {
  const s = String(u);
  if (/\/(gf|ce|cx)\//i.test(s)) return false;
  return /trackmedia\//i.test(s) || /\/resource\/\d+\/M5/i.test(s);
}

/** ③ antiserver：rid → 直链 */
async function kuwoDirect(rid, quality) {
  if (!rid) return "";
  const formats = quality === "flac" ? ["flac", "mp3"] : [quality || "mp3", "mp3"];
  for (const fmt of formats) {
    const url = `http://antiserver.kuwo.cn/anti.s?type=convert_url&format=${fmt}&response=url&rid=${rid}`;
    const { body } = await httpGet(url, { Referer: "http://www.kuwo.cn/", "User-Agent": UA_WEB }, 6000);
    const t = String(body).trim();
    if (/^https?:\/\//i.test(t)) return t;
  }
  return "";
}

const _resolveCache = new Map();

/** hash → {url, ext, meta, partial}；与插件同序：官方优先、酷我兜底 */
async function resolveDirectUrl(hash) {
  if (!hash) return null;
  const key = String(hash).toLowerCase();
  if (_resolveCache.has(key)) return _resolveCache.get(key);

  const tried = [];
  let meta = null;

  try {
    meta = await kgMetaByHash(hash);
    if (meta && meta.url) {
      const r = { url: meta.url, ext: meta.ext || guessExt(meta.url), meta };
      _resolveCache.set(key, r);
      log(`  ✓ 官方 ${meta.ext || "?"} ${meta.bitRate}k`);
      return r;
    }
    tried.push(`kg(url空,priv=${meta && meta.privilege},pay=${meta && meta.payType})`);
  } catch (e) {
    tried.push(`kg(${errText(e)})`);
  }

  if (meta && meta.songName) {
    const list = await kuwoSearch(meta.songName, meta.artist);
    const ranked = rankCandidates(list, meta.songName, meta.artist);
    tried.push(`kuwo候选${list.length}/入rank${ranked.length}`);

    let partial = "";
    for (const c of ranked.slice(0, 3)) {
      const u = await kuwoDirect(c.rid, CFG.quality);
      if (!u) continue;
      if (isFullTrack(u)) {
        log(`  ✓ 完整曲 ${c.name} - ${c.artist}`);
        const r = { url: u, ext: guessExt(u, "mp3"), meta, hit: c };
        _resolveCache.set(key, r);
        return r;
      }
      if (!partial) partial = u;
      tried.push(`${c.rid}仅片段`);
    }
    if (partial) {
      const r = { url: partial, ext: guessExt(partial, "mp3"), meta, partial: true };
      _resolveCache.set(key, r);
      return r;
    }
  } else {
    tried.push("无歌名");
  }

  log(`  ✗ 换链失败 → ${tried.join(" | ")}`);
  _resolveCache.set(key, null);
  return null;
}

/* ================================================================== */
/* 阶段一：请求改写 —— 对应 +[KuGouViPHelper handleRequest:]            */
/* ================================================================== */

/** 插件逻辑：只碰 kugou/kglink；补 bitrate=999；强制 GET；换 UA */
function handleRequestPhase() {
  const req = $request || {};
  const url = String(req.url || "");
  if (!url) return {};

  const isKg = url.indexOf("kugou.com") >= 0 || url.indexOf("kglink") >= 0;
  if (!isKg) return {};

  const headers = Object.assign({}, req.headers || {});

  // ① 换 UA（对应 setValue:@UA forHTTPHeaderField:@"User-Agent"）
  headers["User-Agent"] = UA_KG;

  // ② v5/url 补最高音质参数（对应 queryItemWithName:@"bitrate" value:@"999"）
  let outUrl = url;
  if (url.indexOf("/v5/url") >= 0 && url.indexOf("bitrate=") < 0) {
    outUrl = url + (url.indexOf("?") >= 0 ? "&" : "?") + "bitrate=999";
    log(`请求改写: +bitrate=999`);
  }

  // ③ 强制 GET（对应 setHTTPMethod:@"GET"）
  const method = "GET";

  log(`[请求] ${outUrl.slice(0, 110)}`);
  return { url: outUrl, headers, method };
}

/* ================================================================== */
/* 阶段二：响应改写 —— 对应 +[KuGouViPHelper handleResponse:data:]      */
/* ================================================================== */

/** 插件里那三次 raw 字符串替换（先跑，body 不是合法 JSON 也生效） */
const RAW_REPLACE = [
  ['"is_vip":0', '"is_vip":1'],
  ['"privilege":0', '"privilege":10'],
  ['"pay_type":1', '"pay_type":0'],
];

function applyRawReplace(text) {
  let s = text;
  let n = 0;
  for (const [from, to] of RAW_REPLACE) {
    if (s.indexOf(from) >= 0) {
      n += s.split(from).length - 1;
      s = s.split(from).join(to);
    }
  }
  return { text: s, count: n };
}

const FOREVER = "2099-12-01 00:00:00";
const BEGIN = "2025-12-01 00:00:00";

/** 对应 setVip()：把账号态填成 SVIP */
function setVip(data) {
  if (!data || typeof data !== "object") return;
  Object.assign(data, {
    is_vip: 1, vip_type: 6, vip_begin_time: BEGIN, vip_end_time: FOREVER,
    listen_begin_time: BEGIN, listen_end_time: FOREVER,
    su_vip_begin_time: BEGIN, su_vip_end_time: FOREVER, su_vip_y_endtime: FOREVER,
    roam_begin_time: BEGIN, roam_end_time: FOREVER, roam_type: 1,
    m_begin_time: BEGIN, m_end_time: FOREVER, m_type: 1, m_is_old: 1,
    y_type: 1, user_y_type: 1, user_type: 29,
    bookvip_valid: 1, bookvip_end_time: FOREVER,
    singvip_valid: 1, svip_level: 9, svip_score: 9999,
    vip_y_endtime: FOREVER, m_y_endtime: FOREVER, dual_su_vip_end_time: FOREVER,
    vip_token: "1234567890abcdef", auth_token: "1234567890abcdef",
    exp: 4099737600, t_expire_time: 4099737600,
    vipinfo: {
      bookvip_rankvip: [], user_type: 29, m_type: 1, y_type: 1, user_y_type: 1,
      vip_type: 6, bookvip_valid: 1, bookvip_end_time: FOREVER,
      su_vip_begin_time: BEGIN, su_vip_end_time: FOREVER, su_vip_y_endtime: FOREVER,
      su_vip_clearday: "", svip_level: 9, svip_score: 9999,
    },
    busi_vip: [{
      is_paid_vip: 1, latest_product_id: "", busi_type: "", purchased_ios_type: 1,
      purchased_type: 0, product_type: "", paid_vip_expire_time: FOREVER,
      vip_begin_time: BEGIN, vip_end_time: FOREVER, userid: 1234567890,
      y_type: 1, is_vip: 1,
    }],
  });
  if (data.tone_info && Array.isArray(data.tone_info.user_right_list)) {
    data.tone_info.user_right_list.forEach((it) => (it.valid = true));
  }
}

/** 对应 +processKuGouKSong:url:：给单曲对象注入直链与权限位 */
async function patchSong(d, budget) {
  if (!d || typeof d !== "object") return false;
  const hash = d.hash || d.Hash || d.filehash;
  if (!hash) return false;

  // 权限位先改，保证 UI 立刻放行
  d.is_vip = 1;
  d.privilege = 10;
  d.pay_type = 0;
  d.priv_status = 1;
  d.is_pay = 0;
  d.timeline = Math.floor(Date.now() / 1000);

  if (d.play_url || d.playUrl) return true;
  if (budget.left <= 0) return false;

  budget.left -= 1;
  const hit = await resolveDirectUrl(String(hash));
  if (hit) {
    d.play_url = hit.url;
    d.play_url_backup = hit.url;
    d.playUrl = hit.url;
    d.extName = hit.ext;
    d.bitRate = (hit.meta && hit.meta.bitRate) || 320;
    d.timeLength = (hit.meta && hit.meta.timeLength) || d.timeLength || 0;
    d.fileSize = (hit.meta && hit.meta.fileSize) || 0;
    return true;
  }
  return false;
}

/** 对应 +processObject:url:：深度 ≤8 递归，遇 hash 就 patch */
async function walkPatch(obj, depth, budget) {
  if (!obj || typeof obj !== "object" || depth > 8) return;
  if (Array.isArray(obj)) {
    for (const it of obj) await walkPatch(it, depth + 1, budget);
    return;
  }
  if (obj.hash && (obj.songname || obj.songname_original || obj.filename)) {
    await patchSong(obj, budget);
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === "object") await walkPatch(v, depth + 1, budget);
  }
}

/** v5/url：把 url 换成换链结果（绝对不能被 raw 替换逻辑覆盖） */
async function patchPlayUrl(json) {
  const hash = getQueryParam($request.url, "hash") || json.hash || "";
  if (!hash) {
    log("  v5/url 无 hash，放行");
    return json;
  }
  const hit = await resolveDirectUrl(String(hash));
  if (!hit) {
    log("  v5/url 换链失败，放行原响应");
    return json;
  }
  Object.assign(json, {
    url: [hit.url, hit.url],
    backupUrl: [hit.url],
    status: 1,
    priv_status: 1,
    privilege: 10,
    pay_type: 0,
    is_vip: 1,
    fail_process: 0,
    errcode: 0,
    error: "",
    extName: hit.ext,
    bitRate: (hit.meta && hit.meta.bitRate) || 320,
    timeLength: (hit.meta && hit.meta.timeLength) || 0,
    fileSize: (hit.meta && hit.meta.fileSize) || 0,
    hash: String(hash).toUpperCase(),
  });
  log(`  → v5/url 已换：${hit.ext}${hit.partial ? "（片段）" : ""}`);
  return json;
}

/** get_res_privilege/lite：清零价格与付费墙标记 */
function patchPrivilege(json) {
  const item = json && json.data && json.data[0];
  if (item) {
    if (item.trans_param) {
      Object.assign(item.trans_param, {
        musicpack_advance: 0, display: 0, display_rate: 0,
        pay_block_tpl: 0, free_limited: 0,
        all_quality_free: 1, download_privilege: 8,
      });
    }
    Object.assign(item, {
      level: 0, status: 1, price: 0, buy_count: 1, buy_count_audios: 1,
      pay_type: 0, privilege: 10, is_vip: 1,
    });
    (item.relate_goods || []).forEach((g) => {
      g.status = 1; g.price = 0; g.pay_type = 0; g.popup = null;
    });
  }
  if (json.userinfo) {
    Object.assign(json.userinfo, { m_type: 1, vip_type: 6, vip_user_type: 3, quota_remain: 999 });
  }
  json.vip_user_type = 3;
  json.appid_group = 0;
  return json;
}

const VIP_PATHS = [
  "v5/login_by_token", "/get_my_info", "/get_union_vip",
  "mobile/vipinfoV2", "mobile/vipinfo", "/get_login_extend_info",
];

async function handleResponsePhase() {
  const url = String(($request && $request.url) || "");
  const rawBody = ($response && $response.body) || "";
  if (!rawBody) return {};

  // ---- 1) 无条件先跑插件那三次 raw 替换（非 JSON 也生效）----
  const raw = applyRawReplace(rawBody);
  let text = raw.text;

  let json = toObj(text, null);
  if (!json) {
    if (raw.count > 0) {
      log(`  raw 替换 ${raw.count} 处（非 JSON body）`);
      return { body: text };
    }
    return {};
  }

  // ---- 2) 按接口分流 ----
  if (url.indexOf("v5/url") >= 0) {
    json = await patchPlayUrl(json);
  } else if (VIP_PATHS.some((p) => url.indexOf(p) >= 0)) {
    setVip(json.data);
    if (json.data && json.data.vipinfo) setVip(json.data.vipinfo);
    if (json.vipinfo) setVip(json.vipinfo);
    log("  ✓ 会员态已伪造");
  } else if (url.indexOf("get_res_privilege") >= 0) {
    json = patchPrivilege(json);
    log("  ✓ 权限位已清零");
  } else if (url.indexOf("song/detail") >= 0 || url.indexOf("search/song") >= 0 ||
             url.indexOf("/v2/search") >= 0 || url.indexOf("getSongInfo") >= 0 ||
             url.indexOf("songinfo/get") >= 0) {
    // 对应 +processKuGouKSong:url: / +processObject:url:
    const budget = { left: CFG.listResolveLimit };
    await walkPatch(json, 0, budget);
    log(`  ✓ 列表/详情已补权限位（解析 ${CFG.listResolveLimit - budget.left} 首直链）`);
  } else if (url.indexOf("v1/mine_top_banner") >= 0 || url.indexOf("v2/task_center_entrance") >= 0) {
    if (json.data) delete json.data.ads;
    log("  ✓ 广告位已清空");
  } else if (url.indexOf("vip/user/info") >= 0 || url.indexOf("json/v3/vip/tip") >= 0) {
    Object.assign(json.data || {}, { status: 1, vipLevel: 9, svip: 1, expireTime: 4099737600000 });
    if (json.data && json.data.vipTips && json.data.vipTips[0]) {
      json.data.vipTips[0].btnText = "尊贵 SVIP 畅享所有特权";
    }
    log("  ✓ 会员中心已满级");
  } else {
    if (raw.count === 0) {
      log(`  - 未匹配：${url.slice(0, 96)}`);
      return {};
    }
    log(`  raw 替换 ${raw.count} 处（接口未精确匹配）`);
  }

  return { body: JSON.stringify(json) };
}

/* ================================================================== */
/* 安装：对应 %ctor → +[KuGouViPHelper install]                        */
/* ================================================================== */

function installOnce() {
  try {
    if ($.read("kugou_vip_installed") === CFG.version) return;
    $.write("kugou_vip_installed", CFG.version);
    $.write("kugou_vip_enabled", "1");
    if (typeof $notification !== "undefined") {
      $notification.post("酷狗解锁已启用", `v${CFG.version} 插件同构版`, "请求改写 + 响应改写双阶段");
    }
    log(`首次运行：已写入开关 v${CFG.version}`);
  } catch (_) {}
}

/* ================================================================== */
/* 入口：靠 $response 是否存在判定阶段                                  */
/* ================================================================== */

const IS_REQUEST_PHASE = typeof $response === "undefined" || $response === null;

installOnce();

if (IS_REQUEST_PHASE) {
  let out = {};
  try {
    out = handleRequestPhase();
  } catch (e) {
    log("请求阶段异常: " + errText(e));
  }
  $.done(out);
} else {
  handleResponsePhase()
    .then((r) => $.done(r))
    .catch((e) => {
      log("响应阶段异常: " + errText(e));
      $.done({});
    });
}

/* ================================================================== */
/* 环境适配层                                                          */
/* ================================================================== */

function Env(name) {
  return new (class {
    constructor() {
      this.name = name;
      this.startTime = Date.now();
    }

    platform() {
      if (typeof $environment !== "undefined" && $environment["surge-version"]) return "Surge";
      if (typeof $environment !== "undefined" && $environment["stash-version"]) return "Stash";
      if (typeof $task !== "undefined") return "Quantumult X";
      if (typeof $loon !== "undefined") return "Loon";
      if (typeof $rocket !== "undefined") return "Shadowrocket";
      if (typeof Egern !== "undefined") return "Egern";
      return "Unknown";
    }

    isQuanX() {
      return this.platform() === "Quantumult X";
    }

    toObj(v, fb) {
      return toObj(v, fb);
    }

    read(key) {
      try {
        if (this.isQuanX()) return $prefs.valueForKey(key);
        if (typeof $persistentStore !== "undefined") return $persistentStore.read(key);
      } catch (_) {}
      return null;
    }

    write(key, val) {
      try {
        if (this.isQuanX()) return $prefs.setValueForKey(val, key);
        if (typeof $persistentStore !== "undefined") return $persistentStore.write(val, key);
      } catch (_) {}
      return false;
    }

    async fetch(url, options) {
      const request = Object.assign({ url }, options || {});
      request.method = (request.method || (request.body ? "POST" : "GET")).toLowerCase();

      if (this.isQuanX()) {
        const response = await $task.fetch(request);
        response.status = response.statusCode;
        return response;
      }

      return new Promise((resolve, reject) => {
        const cb = (error, response, body) => {
          if (error) return reject(error);
          response.body = body;
          response.status = response.statusCode;
          resolve(response);
        };
        if (request.method === "post") $httpClient.post(request, cb);
        else $httpClient.get(request, cb);
      });
    }

    log(...m) {
      console.log(m.join(""));
    }

    logErr(e) {
      this.log("", `❗️${this.name}, 错误!`, e);
    }

    done(v) {
      const d = ((Date.now() - this.startTime) / 1000).toFixed(2);
      if (CFG.debug) this.log("", `🔔 结束 🕛${d}s`);
      $done(v || {});
    }
  })();
}
