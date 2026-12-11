/**
 * 美团账号信息抓取 —— Quantumult X script-request-header
 * ---------------------------------------------------------------
 * 作用：从美团 App / H5 的请求头里提取 token / userid / csecuuid，
 *       合并写入 BoxJS 的 MT_ACCOUNTS（JSON 数组，按 uid 去重）。
 *       任何一条命中域名的请求经过都会刷新一次，无需专门点某个页面。
 *
 * 命中域名（配置里的 hostname / rewrite 要一致）：
 *   game.meituan.com            币中心
 *   content.meituan.com         视频中心
 *   npay.meituan.com            笔笔返
 *   grocery-game.meituan.com    天天领鸡蛋
 *   i.meituan.com               兜底（首页/我的）
 *
 * 抓到的字段：
 *   token     -> 请求头 token
 *   userid    -> 请求头 userid / csecuserid / userId
 *   uuid      -> 请求头 csecuuid / uuid，或 Cookie 里的 uuid=
 *
 * 只读不写：结尾 $done({})，请求原样放行。
 */

const KEY_ACCOUNTS = 'MT_ACCOUNTS';
const KEY_LAST_UID = 'MT_LAST_UID';
const MAX_ACCOUNTS = 20;

/* ------------------------------------------------------------------ */
/* 工具                                                               */
/* ------------------------------------------------------------------ */
function getAccounts() {
  const raw = $prefs.valueForKey(KEY_ACCOUNTS);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x) => x && x.token && x.uid) : [];
  } catch (e) {
    return [];
  }
}

function saveAccounts(list) {
  $prefs.setValueForKey(JSON.stringify(list), KEY_ACCOUNTS);
}

function headerGet(headers, names) {
  if (!headers) return '';
  const lower = {};
  for (const k of Object.keys(headers)) lower[k.toLowerCase()] = headers[k];
  for (const n of names) {
    const v = lower[n.toLowerCase()];
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

function cookiePick(cookieStr, name) {
  if (!cookieStr) return '';
  const re = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)', 'i');
  const m = cookieStr.match(re);
  return m ? decodeURIComponent(m[1].trim()) : '';
}

function mask(s, head, tail) {
  if (!s) return '';
  if (s.length <= head + tail) return s[0] + '***';
  return s.slice(0, head) + '***' + s.slice(-tail);
}

function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    '-' + p(d.getMonth() + 1) +
    '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) +
    ':' + p(d.getMinutes()) +
    ':' + p(d.getSeconds())
  );
}

/* ------------------------------------------------------------------ */
/* 主逻辑                                                             */
/* ------------------------------------------------------------------ */
function main() {
  const headers = $request.headers || {};
  const host = ($request.url || '').replace(/^https?:\/\//, '').split('/')[0];

  let token = headerGet(headers, ['token', 'mt-token', 'x-token', 'accesstoken']);
  let uid = headerGet(headers, ['userid', 'csecuserid', 'user-id', 'mtsi-userid', 'x-userid']);
  let devUuid = headerGet(headers, ['csecuuid', 'uuid', 'deviceid', 'mt-device-id']);

  const cookieStr = headerGet(headers, ['cookie']);
  if (!devUuid) devUuid = cookiePick(cookieStr, 'uuid');
  if (!token) token = cookiePick(cookieStr, 'token');
  if (!uid) uid = cookiePick(cookieStr, 'userId') || cookiePick(cookieStr, 'userid');

  // 参数兜底：部分 H5 把 token/userid 挂在 query 上
  if ((!token || !uid) && $request.url) {
    const q = $request.url.split('?')[1] || '';
    const pick = (k) => {
      const m = q.match(new RegExp('(?:^|&)' + k + '=([^&]*)'));
      return m ? decodeURIComponent(m[1]) : '';
    };
    if (!token) token = pick('token');
    if (!uid) uid = pick('userid') || pick('userId');
    if (!devUuid) devUuid = pick('uuid');
  }

  // 关键字段不全就不落库，避免写入残缺账号
  if (!token || !uid) {
    $done({});
    return;
  }

  // uid 必须是数字形态，非数字视为误抓
  if (!/^\d{4,}$/.test(uid)) {
    $done({});
    return;
  }

  const accounts = getAccounts();
  const idx = accounts.findIndex((a) => String(a.uid) === String(uid));

  const prev = idx >= 0 ? accounts[idx] : null;
  const rec = {
    name: (prev && prev.name) || '美团_' + String(uid).slice(-6),
    token: token,
    uid: String(uid),
    uuid: devUuid || (prev && prev.uuid) || '',
    host: host,
    updatedAt: nowStr(),
  };

  const changed =
    !prev ||
    prev.token !== rec.token ||
    prev.uuid !== rec.uuid;

  if (changed) {
    if (idx >= 0) accounts[idx] = rec;
    else {
      accounts.push(rec);
      while (accounts.length > MAX_ACCOUNTS) accounts.shift();
    }
    saveAccounts(accounts);
    $prefs.setValueForKey(String(uid), KEY_LAST_UID);

    // 同时写一份"当前主号"的扁平字段，方便不想用数组的场景
    $prefs.setValueForKey(rec.token, 'MT_TOKEN');
    $prefs.setValueForKey(rec.uid, 'MT_USER_ID');
    if (rec.uuid) $prefs.setValueForKey(rec.uuid, 'MT_UUID');

    const isNew = !prev;
    $notify(
      isNew ? '美团账号已保存（新增）' : '美团账号已保存（更新）',
      rec.name + ' · uid ' + rec.uid,
      'token ' + mask(rec.token, 6, 4) + '\nuuid ' + (rec.uuid ? mask(rec.uuid, 8, 4) : '未抓到') +
        '\n来源 ' + host + '\n共 ' + accounts.length + ' 个账号'
    );
  }

  $done({});
}

try {
  main();
} catch (e) {
  // 抓取脚本永不阻断请求
  $notify('美团抓取异常', String(e && e.message ? e.message : e), '');
  $done({});
}
