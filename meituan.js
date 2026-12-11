/**
 * 美团日常任务 —— Quantumult X 定时任务版
 * ================================================================
 * 覆盖板块（与原抓包脚本一对一移植）：
 *   1. 币中心     game.meituan.com/coin-home/*      浏览任务 + 明日奖励
 *   2. 笔笔返     npay.meituan.com/conch/paybonus/* 奖励气泡批量领取
 *   3. 视频中心   content.meituan.com/video/*       七日签到 + 宝箱 + 转盘
 *   4. 天天领鸡蛋 grocery-game.meituan.com          喂食 / 收蛋 / 三餐打卡
 *   5. 资产汇总   美团币 / 金币 / 笔笔返余额
 *
 * 账号来源：BoxJS 的 MT_ACCOUNTS（由 meituan.cookie.js 抓取写入）
 *          为空时回退读取 MT_TOKEN / MT_USER_ID / MT_UUID
 *
 * 只读模式：BoxJS 里把 MT_DRYRUN 设为 1 或 true，只巡检不写入
 *
 * cron 建议：10 9 * * *   （一天一次即可，任务按自然日刷新）
 */

const VERSION = '2.0';

/* ================================================================== */
/* Env（QX / Loon / Surge / Node 四端兼容）                            */
/* ================================================================== */
const isQX = typeof $task !== 'undefined';
const isLoon = typeof $loon !== 'undefined';
const isSurge = typeof $httpClient !== 'undefined' && !isLoon;
const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;

/* ---------------- Node 本地调试 shim ---------------- */
if (isNode) {
  const fs = require('fs');
  const path = require('path');
  const dbFile = path.join(__dirname, '.boxjs-store.json');
  let db = {};
  try {
    db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  } catch (e) {
    db = {};
  }
  if (typeof $prefs === 'undefined') {
    global.$prefs = {
      valueForKey: (k) => (Object.prototype.hasOwnProperty.call(db, k) ? db[k] : null),
      setValueForKey: (v, k) => {
        db[k] = v;
        try {
          fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
        } catch (e) {}
        return true;
      },
    };
  }
  if (typeof $notify === 'undefined') {
    global.$notify = (t, s, b) =>
      console.log('\n【通知】' + t + '\n  ' + s + '\n  ' + String(b || '').replace(/\n/g, '\n  '));
  }
  if (typeof $task === 'undefined') {
    global.$task = {
      fetch: async (o) => {
        const opt = { method: o.method || 'GET', headers: o.headers || {} };
        if (o.body !== undefined) opt.body = o.body;
        const r = await fetch(o.url, opt);
        const txt = await r.text();
        const h = {};
        r.headers.forEach((v, k) => (h[k] = v));
        return { statusCode: r.status, headers: h, body: txt };
      },
    };
  }
}

const DRYRUN = (() => {
  const v = $prefs.valueForKey('MT_DRYRUN');
  return String(v === null ? '0' : v).toLowerCase() === '1' || String(v).toLowerCase() === 'true';
})();

/* ================================================================== */
/* 常量                                                               */
/* ================================================================== */
const APP_UA =
  'AiMeiTuan /OnePlus-15-PGP110-2257-1080-480-12.70.402-1200700402-' +
  '0b8bcc285b3249c48654c61e404fc066a179651021161753811-Oppo1';

const WV_UA =
  'Mozilla/5.0 (Linux; Android 15; PGP110 Build/AP3A.240617.008; wv) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.135 ' +
  'Mobile Safari/537.36 TitansX/13.0.18 KNB/1.2.0 android/15 ' +
  'mt/com.sankuai.meituan/12.70.402 App/10120/12.70.402 MeituanGroup/12.70.402';

const HOST_COIN = 'https://game.meituan.com';
const HOST_PAYBONUS = 'https://npay.meituan.com/conch/paybonus/';
const HOST_VIDEO = 'https://content.meituan.com';
const HOST_EGGS = 'https://grocery-game.meituan.com';

const LOGS = [];
const NOTIFY_LINES = [];

/* ================================================================== */
/* 日志                                                               */
/* ================================================================== */
function log(msg) {
  LOGS.push(msg);
  console.log('[美团] ' + msg);
}
function ok(msg) {
  log('✅ ' + msg);
  NOTIFY_LINES.push('✅ ' + msg);
}
function warn(msg) {
  log('⚠️ ' + msg);
}
function err(msg) {
  log('❌ ' + msg);
}
function nonce(n) {
  n = n || 16;
  const cs = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < n; i++) s += cs[Math.floor(Math.random() * cs.length)];
  return s;
}
function genUuid() {
  const h = '0123456789ABCDEF';
  let s = '';
  for (let i = 0; i < 40; i++) s += h[Math.floor(Math.random() * 16)];
  return s;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function randBetween(a, b) {
  return a + Math.random() * (b - a);
}
function form(obj) {
  return Object.keys(obj)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k] === undefined ? '' : obj[k]))
    .join('&');
}
function qs(obj) {
  return Object.keys(obj)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k] === undefined ? '' : obj[k]))
    .join('&');
}
function toInt(v, dft) {
  const n = parseInt(v, 10);
  return isNaN(n) ? dft : n;
}

/* ================================================================== */
/* HTTP 封装                                                          */
/* ================================================================== */
async function http(opts) {
  const o = {
    url: opts.url,
    method: (opts.method || 'GET').toUpperCase(),
    headers: opts.headers || {},
    timeout: opts.timeout || 20000,
  };
  if (opts.body !== undefined && opts.body !== null) {
    o.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }

  let resp;
  try {
    if (typeof $task !== 'undefined' && $task && typeof $task.fetch === 'function') {
      resp = await $task.fetch(o);
    } else if (typeof $httpClient !== 'undefined') {
      resp = await new Promise((resolve) => {
        const fn = o.method === 'POST' ? $httpClient.post : $httpClient.get;
        fn(o, (e, r, data) =>
          resolve({
            statusCode: (r && r.status) || 0,
            headers: (r && r.headers) || {},
            body: data || (e ? String(e) : ''),
          })
        );
      });
    } else {
      const opt = { method: o.method, headers: o.headers };
      if (o.body !== undefined) opt.body = o.body;
      const r = await fetch(o.url, opt);
      const txt = await r.text();
      const h = {};
      r.headers.forEach((v, k) => (h[k] = v));
      resp = { statusCode: r.status, headers: h, body: txt };
    }
  } catch (e) {
    return { status: 0, headers: {}, text: '', json: null, error: String(e) };
  }

  const text = resp.body || '';
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    json = null;
  }
  return { status: resp.statusCode || 0, headers: resp.headers || {}, text: text, json: json };
}

/* ================================================================== */
/* 账号加载                                                           */
/* ================================================================== */
function loadAccounts() {
  const raw = $prefs.valueForKey('MT_ACCOUNTS');
  let list = [];
  if (raw) {
    try {
      const p = JSON.parse(raw);
      if (Array.isArray(p)) list = p;
    } catch (e) {
      list = [];
    }
  }

  if (!list.length) {
    const t = $prefs.valueForKey('MT_TOKEN');
    const u = $prefs.valueForKey('MT_USER_ID');
    const uu = $prefs.valueForKey('MT_UUID');
    if (t && u) list = [{ name: '主号', token: t, uid: u, uuid: uu || '' }];
  }

  return list
    .filter((x) => x && x.token && x.uid)
    .map((x) => ({
      name: x.name || '账号' + String(x.uid).slice(-4),
      token: String(x.token).trim(),
      uid: String(x.uid).trim(),
      uuid: String(x.uuid || '').trim() || genUuid(),
    }));
}

/* ================================================================== */
/* 1. 币中心                                                          */
/* ================================================================== */
class CoinHome {
  constructor(ac) {
    this.ac = ac;
    this.acToken = '';
  }

  headers() {
    return {
      'User-Agent': APP_UA,
      userid: this.ac.uid,
      csecuuid: this.ac.uuid,
      token: this.ac.token,
      yodaReady: 'native',
      yodaVersion: '1.18.0.394',
      'pragma-os': 'MApi 1.1 com.sankuai.meituan 12.70.402 Oppo1 PGP110; Android 15',
      csecuserid: this.ac.uid,
      'Content-Type': 'application/json',
    };
  }

  url(path) {
    const q = qs({
      cn_pt: 'RN',
      uuid: this.ac.uuid,
      token: this.ac.token,
      userid: this.ac.uid,
      p_appid: '10',
      version_name: '12.70.402',
    });
    return HOST_COIN + '/coin-home/' + path + '?' + q;
  }

  async post(path, body) {
    const r = await http({
      url: this.url(path),
      method: 'POST',
      headers: this.headers(),
      body: body,
    });
    return r.json || { code: -1, msg: 'non-json http=' + r.status };
  }

  async login() {
    const j = await this.post('login/loginMgc', {
      gameType: 10273,
      activityId: 10082,
      mtDeviceId: this.ac.uuid,
      innerSource: '-999',
      mtUserId: toInt(this.ac.uid, 0),
      nonceStr: nonce(),
      mtToken: this.ac.token,
    });
    if (j && j.accessToken) {
      this.acToken = j.accessToken;
      return true;
    }
    return false;
  }

  async msg(path, data) {
    return this.post('msg/' + path, {
      activityId: 10082,
      clientType: 4,
      ci: 20,
      gameVersion: 91,
      versionName: 'rush',
      innerSource: '-999',
      acToken: this.acToken,
      data: data || {},
    });
  }

  async balance() {
    const j = await this.msg('mtb/info');
    if (j && j.code === 0) {
      const d = j.data || {};
      return d.mtbNum === undefined ? null : d.mtbNum;
    }
    return null;
  }

  async frontTasks() {
    const j = await this.msg('task/front_config', { scenes: [3] });
    if (!j || j.code !== 0) return [];
    const d = j.data || {};
    return d.taskFrontConfigList || [];
  }

  doTask(taskId) {
    return this.msg('task/complete_and_reward', { taskId: taskId });
  }
  claimTask(taskId) {
    return this.msg('task/reward', { taskId: taskId });
  }
  tomorrowInfo() {
    return this.msg('tomorrow_reward/info');
  }
  tomorrowReceive() {
    return this.msg('tomorrow_reward/receive');
  }
}

async function sectCoinHome(ac) {
  log('—— 币中心 ——');
  const ch = new CoinHome(ac);

  const logged = await ch.login();
  if (!logged) warn('loginMgc 未返回 acToken（可能已是登录态），继续尝试');

  let bal0 = null;
  try {
    bal0 = await ch.balance();
    if (bal0 !== null) log('  领前余额 ' + bal0);
  } catch (e) {
    warn('  余额查询失败：' + e);
  }

  const tasks = await ch.frontTasks();
  let doneCnt = 0;
  let got = 0;

  for (const t of tasks) {
    if (!t || !t.taskId) continue;
    // 103 = 浏览几秒得币；下单/充值/广告一律跳过
    if (t.type !== 103) continue;
    if (t.taskStatus === 4) continue;

    if (DRYRUN) {
      log('  [只读] 任务 ' + t.taskId + ' 可执行');
      continue;
    }

    let j;
    if (t.taskStatus === 3) {
      j = await ch.claimTask(t.taskId);
    } else {
      j = await ch.doTask(t.taskId);
    }

    const code = j && j.code;
    if (code === 0) {
      const d = j.data || {};
      const rewards = d.rewardList || [];
      let num = 0;
      for (const r of rewards) {
        if (r && typeof r === 'object') num += toInt(r.num, 0);
      }
      got += num;
      doneCnt += 1;
      ok('任务 ' + t.taskId + ' 完成 +' + num + ' 币');
    } else if (code === 3024) {
      log('  任务 ' + t.taskId + ' 今日已达上限');
    } else {
      warn('  任务 ' + t.taskId + ' 返回 code=' + code + ' ' + String((j && j.msg) || '').slice(0, 40));
    }
    await sleep(randBetween(1000, 2000));
  }

  // 明日奖励
  try {
    const info = await ch.tomorrowInfo();
    const data = (info && info.data) || {};
    const tri = data.tomorrowRewardInfo || {};
    const rewards = tri.todayRewards || [];
    if (rewards.length && info.code === 0 && !DRYRUN) {
      const j = await ch.tomorrowReceive();
      if (j && j.code === 0) ok('明日奖励已领取');
    } else if (rewards.length) {
      log('  [只读] 有明日奖励可领');
    }
  } catch (e) {
    warn('  明日奖励查询失败：' + e);
  }

  try {
    const bal1 = await ch.balance();
    if (bal1 !== null) {
      if (bal0 !== null) {
        log('  币中心余额 ' + bal0 + ' → ' + bal1 + '（本轮 ' + (bal1 - bal0 >= 0 ? '+' : '') + (bal1 - bal0) + '）');
      } else {
        log('  币中心余额 ' + bal1);
      }
    }
  } catch (e) {
    warn('  余额复查失败：' + e);
  }

  if (doneCnt === 0 && got === 0) log('  无可做的浏览任务（可能今日已做满）');
}

/* ================================================================== */
/* 2. 笔笔返                                                          */
/* ================================================================== */
class Paybonus {
  constructor(ac) {
    this.ac = ac;
  }

  headers() {
    const ref =
      'https://npay.meituan.com/fup/cashback/index.html?' +
      'from=fup_app-fup-meituanbiqiandao_694967&f=android&token=' +
      encodeURIComponent(this.ac.token) +
      '&userid=' + encodeURIComponent(this.ac.uid);
    return {
      'User-Agent': WV_UA,
      'Content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Accept: '*/*',
      Origin: 'https://npay.meituan.com',
      'X-Requested-With': 'com.sankuai.meituan',
      Referer: ref,
    };
  }

  fields(extra) {
    const f = {
      nb_app: 'group',
      nb_appversion: '12.70.402',
      nb_channel: 'common',
      nb_ci: '20',
      nb_deviceid: this.ac.uuid,
      nb_osversion: '15',
      nb_platform: 'android',
      nb_uuid: this.ac.uuid,
      nb_version: '1.0.0',
      nb_location: '0_0',
      userId: this.ac.uid,
    };
    if (extra) for (const k of Object.keys(extra)) f[k] = extra[k];
    return f;
  }

  async post(ep, extra) {
    const r = await http({
      url: HOST_PAYBONUS + ep,
      method: 'POST',
      headers: this.headers(),
      body: form(this.fields(extra)),
    });
    return r.json || { status: 'fail', http: r.status };
  }

  async balance() {
    const j = await this.post('balance');
    const d = (j && j.data) || {};
    const v = toInt(d.bonusBalance, null);
    return v === null ? -1 : v;
  }

  overview() {
    return this.post('overviewV5');
  }

  collect(ids) {
    return this.post('batchCollect', {
      bonusIds: ids.join(','),
      taskIds: '',
      needRisk: 'true',
    });
  }
}

async function sectPaybonus(ac) {
  log('—— 笔笔返 ——');
  const pb = new Paybonus(ac);

  let before = -1;
  try {
    before = await pb.balance();
    if (before >= 0) log('  领前余额 ' + before);
  } catch (e) {
    warn('  余额查询失败：' + e);
  }

  let ov;
  try {
    ov = await pb.overview();
  } catch (e) {
    err('  overviewV5 失败：' + e);
    return;
  }

  const ids = [];
  const seen = {};
  const list = (((ov && ov.data) || {}).bonusList) || [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const v = item.bonusIds || item.bonusIdStr;
    let seq = [];
    if (Array.isArray(v)) seq = v.filter((x) => x).map(String);
    else if (typeof v === 'string' && v) seq = v.split(',').filter((x) => x);
    for (const x of seq) {
      if (!seen[x]) {
        seen[x] = 1;
        ids.push(x);
      }
    }
  }

  if (!ids.length) {
    log('  没有可领气泡');
    return;
  }
  log('  发现 ' + ids.length + ' 个待领气泡');

  if (DRYRUN) {
    log('  [只读] 跳过领取');
    return;
  }

  const r = await pb.collect(ids);
  const d = (r && r.data) || {};
  if (r && r.status === 'success') {
    ok('领取结果：' + (d.message || '已提交'));
  } else {
    warn('  领取返回异常：' + JSON.stringify(r).slice(0, 80));
  }

  await sleep(1000);
  try {
    const after = await pb.balance();
    if (before >= 0 && after >= 0) {
      log('  余额 ' + before + ' → ' + after + '（' + (after - before >= 0 ? '+' : '') + (after - before) + '）');
    }
  } catch (e) {
    warn('  余额复查失败：' + e);
  }
}

/* ================================================================== */
/* 3. 视频中心                                                        */
/* ================================================================== */
class Video {
  constructor(ac) {
    this.ac = ac;
    this.accessToken = '';
    this.mgcId = null;
  }

  headers() {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': APP_UA,
      platform: '10',
      csecuuid: this.ac.uuid,
      canary: 'default',
      token: this.ac.token,
    };
  }

  code(j) {
    if (!j) return -1;
    if (j.code !== undefined && j.code !== null) return j.code;
    if (j.error && j.error.code !== undefined) return j.error.code;
    return -1;
  }

  async post(path, data) {
    const body = {
      uuid: this.ac.uuid,
      osType: 1,
      cityId: 1,
      clientVersion: '0.0.178',
    };
    if (this.accessToken) {
      body.accessToken = this.accessToken;
      body.mgcId = this.mgcId;
    }
    if (data) for (const k of Object.keys(data)) body[k] = data[k];

    const r = await http({
      url: HOST_VIDEO + path,
      method: 'POST',
      headers: this.headers(),
      body: body,
    });
    const j = r.json || { code: -1, _http: r.status };

    if (path === '/video/login/mt' && j && j.data && typeof j.data === 'object') {
      this.accessToken = j.data.accessToken || '';
      this.mgcId = j.data.mgcId;
    }
    return j;
  }
}

async function sectVideo(ac) {
  log('—— 视频中心 ——');
  const v = new Video(ac);

  let j;
  try {
    j = await v.post('/video/login/mt', {
      nonceStr: String(Date.now()),
      innerSource: '',
      channelType: 1,
      feType: 2,
      bundleVersion: '0.0.9237',
      requestSourceType: 'direct_entrance',
      serviceType: 'gameVideo',
      isRewardMrnBundle: true,
    });
  } catch (e) {
    err('  登录异常：' + e);
    return;
  }

  if (!v.accessToken) {
    err('  登录失败：' + String((j && (j.msg || j.message)) || JSON.stringify(j)).slice(0, 60));
    return;
  }

  /* ---------- 七日签到 ---------- */
  try {
    const q = await v.post('/video/signTask/query', {
      signEntranceType: 2,
      version_name: '12.70.402',
    });
    const data = (q && q.data) || {};
    const signable =
      data.signStatus === 1 ||
      data.signStatus === true ||
      data.todaySignStatus === 0 ||
      data.todaySignStatus === 1;

    if (signable && !DRYRUN) {
      const r = await v.post('/video/signTask/reward', {
        signEntranceType: 2,
        version_name: '12.70.402',
      });
      const c = v.code(r);
      if (c === 0 || c === 200) ok('签到成功');
      else warn('  签到返回 code=' + c);
    } else if (signable) {
      log('  [只读] 今日可签到');
    } else {
      log('  今日已签到');
    }
  } catch (e) {
    warn('  签到失败：' + e);
  }

  /* ---------- 开宝箱 ---------- */
  try {
    const d = await v.post('/video/suspendTask/query', { bundleVersion: '0.0.9237' });
    const data = (d && d.data) || {};
    const list = data.taskInfoList || [];
    for (const task of list) {
      if (!task || task.taskType !== 1) continue;
      const ext = task.ext || {};
      const cur = ext.currentProgress;
      const total = ext.totalProgress;
      const now = data.systemTimeStamp;
      const end = ext.nextFinishTimeStamp;
      const cooling = end && now && end > now;
      const full = cur !== undefined && total !== undefined && cur >= total;

      if (task.taskStatus === 10 && !cooling && !full) {
        if (DRYRUN) {
          log('  [只读] 有宝箱可开');
        } else {
          const r = await v.post('/video/suspendTask/receiveReward', {
            bundleVersion: '0.0.9237',
            taskType: 1,
          });
          const c = v.code(r);
          if (c === 0 || c === 200) {
            const rw = ((r.data || {}).rewardList) || [];
            let num = 0;
            for (const x of rw) if (x && typeof x === 'object') num += toInt(x.num, 0);
            ok('开宝箱 +' + num + ' 金币');
          } else {
            warn('  开宝箱 code=' + c);
          }
        }
      } else if (cooling) {
        log('  宝箱冷却中');
      }
      break;
    }
  } catch (e) {
    warn('  宝箱失败：' + e);
  }

  /* ---------- 大转盘 ---------- */
  try {
    const p = await v.post('/video/turntable/queryPanel', {
      action: 0,
      clientVersion: '0.0.178',
    });
    const data = (p && p.data) || {};
    let times = toInt(data.remainTimes !== undefined ? data.remainTimes : data.leftTimes, 0);

    if (times > 0 && !DRYRUN) {
      const r = await v.post('/video/turntable/draw', {
        action: 1,
        clientVersion: '0.0.178',
      });
      const c = v.code(r);
      if (c === 0 || c === 200) {
        const d2 = (r && r.data) || {};
        ok('转盘抽奖完成：' + String(d2.rewardName || d2.prizeName || '已抽').slice(0, 30));
      } else {
        warn('  转盘 code=' + c);
      }
    } else if (times > 0) {
      log('  [只读] 转盘剩余 ' + times + ' 次');
    } else {
      log('  转盘无剩余次数');
    }
  } catch (e) {
    warn('  转盘失败：' + e);
  }

  /* ---------- 资产快照 ---------- */
  try {
    const rec = await v.post('/video/coinTask/watchRecordV2', { seconds: 0, feedsType: 0 });
    const assets = (((rec && rec.data) || {}).assetsInfo) || {};
    if (Object.keys(assets).length) {
      log('  金币总数 ' + (assets.coinTotal !== undefined ? assets.coinTotal : assets.coinNum) +
        ' / 现金余额 ' + assets.balanceNum);
    }
  } catch (e) {
    /* 资产快照失败不影响主流程 */
  }
}

/* ================================================================== */
/* 4. 天天领鸡蛋                                                      */
/* ================================================================== */
class Eggs {
  constructor(ac) {
    this.ac = ac;
  }

  async post(path, body) {
    const h = {
      'Content-Type': 'application/json',
      'User-Agent': APP_UA,
      token: this.ac.token,
      csecuuid: this.ac.uuid,
      userid: this.ac.uid,
      csecuserid: this.ac.uid,
    };
    const q = qs({ yodaReady: 'h5', csecplatform: '4', csecversion: '4.3.0' });
    const b = {};
    if (body) for (const k of Object.keys(body)) b[k] = body[k];
    if (b.mtToken === undefined) b.mtToken = this.ac.token;

    const r = await http({
      url: HOST_EGGS + path + '?' + q,
      method: 'POST',
      headers: h,
      body: b,
    });
    return r.json || { code: -1 };
  }

  code(j) {
    return j ? j.code : -1;
  }
}

async function sectEggs(ac) {
  log('—— 天天领鸡蛋 ——');
  const eg = new Eggs(ac);

  let j;
  try {
    j = await eg.post('/api/raise/query', {});
  } catch (e) {
    warn('  状态查询异常：' + e);
    return;
  }

  const c0 = eg.code(j);
  if (c0 !== 0 && c0 !== 200) {
    warn('  状态查询失败 code=' + c0 + '（账号可能未开通该活动）');
    return;
  }

  const data = (j && j.data) || {};
  const eggs = data.eggNum;
  const food = data.foodNum;
  log('  当前鸡蛋 ' + eggs + ' / 饲料 ' + food);

  /* ---------- 喂食 ---------- */
  try {
    if (food !== undefined && food !== null && toInt(food, 0) >= 10 && !DRYRUN) {
      const r = await eg.post('/api/raise/feed', { mode: 1 });
      const c = eg.code(r);
      if (c === 0 || c === 200) ok('喂食完成');
      else log('  喂食返回 code=' + c);
    } else if (toInt(food, 0) < 10) {
      log('  饲料不足 10，跳过喂食');
    }
  } catch (e) {
    warn('  喂食失败：' + e);
  }

  /* ---------- 收蛋 ---------- */
  try {
    const info = await eg.post('/api/raise/query', {});
    const d2 = (info && info.data) || {};
    const can = d2.canCollectEgg || d2.collectable;
    if (can && !DRYRUN) {
      const r = await eg.post('/api/raise/collect', {});
      const c = eg.code(r);
      if (c === 0 || c === 200) ok('收蛋完成');
      else log('  收蛋返回 code=' + c);
    } else if (can) {
      log('  [只读] 有蛋可收');
    }
  } catch (e) {
    warn('  收蛋失败：' + e);
  }

  /* ---------- 三餐打卡 ---------- */
  try {
    if (!DRYRUN) {
      const r = await eg.post('/api/clockIn/sign', {});
      const c = eg.code(r);
      if (c === 0 || c === 200) ok('三餐打卡成功');
      else if (c === 90006) log('  三餐打卡活动已结束');
      else log('  三餐打卡 code=' + c);
    }
  } catch (e) {
    /* 打卡失败不阻断 */
  }
}

/* ================================================================== */
/* 账号调度                                                           */
/* ================================================================== */
async function runAccount(ac) {
  log('='.repeat(46));
  log('账号：' + ac.name + '（uid ' + ac.uid + '）' + (DRYRUN ? ' [只读模式]' : ''));

  const sections = [
    ['币中心', sectCoinHome],
    ['笔笔返', sectPaybonus],
    ['视频中心', sectVideo],
    ['鸡蛋', sectEggs],
  ];

  for (const [name, fn] of sections) {
    try {
      await fn(ac);
    } catch (e) {
      err(name + '板块异常：' + String(e && e.message ? e.message : e).slice(0, 120));
    }
    await sleep(randBetween(1500, 3000));
  }
}

async function main() {
  log('美团日常 v' + VERSION + ' 启动（' + (DRYRUN ? '只读模式' : '写模式') + '）');

  let accounts = loadAccounts();
  if (!accounts.length) {
    err('未找到账号。请在 App 内打开美团任意页面，等抓取脚本写入 MT_ACCOUNTS');
    finish('美团日常 · 无账号', '抓取脚本未捕获到 token');
    return;
  }

  // 打乱顺序，降低同批次特征
  for (let i = accounts.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [accounts[i], accounts[j]] = [accounts[j], accounts[i]];
  }

  log('共 ' + accounts.length + ' 个账号');

  for (const ac of accounts) {
    await runAccount(ac);
    await sleep(randBetween(3000, 5000));
  }

  ok('全部账号跑完');
  finish(
    '美团日常 · ' + accounts.length + ' 个账号',
    NOTIFY_LINES.length ? NOTIFY_LINES.slice(0, 12).join('\n') : '本轮无可领取内容'
  );
}

function finish(title, body) {
  const summary = body.length > 400 ? body.slice(0, 400) + '\n…' : body;
  if (typeof $notify !== 'undefined') {
    $notify(title, DRYRUN ? '只读巡检' : '执行完成', summary);
  }
  if (isNode) console.log('\n===== DONE =====\n' + summary);
}

/* ================================================================== */
/* 入口                                                               */
/* ================================================================== */
(async () => {
  try {
    await main();
  } catch (e) {
    err('脚本异常：' + String(e && e.stack ? e.stack : e).slice(0, 300));
    finish('美团日常 · 异常', String(e && e.message ? e.message : e));
  }
  // QX 定时任务需要显式结束
  if (typeof $done !== 'undefined') $done();
})();
