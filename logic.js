// Bridge：一覧の計算だけをする部分（画面にも通信にも触らない。手元の試験で確かめられるように分けてある）
'use strict';
(function (root) {
  const TYPES = ['介護付', '住宅型', 'サ高住'];
  const CITY_WARDS = ['中央', '東', '西', '南', '北'];
  const WARDS = CITY_WARDS.concat(['合志市', '菊池市', '菊池郡', '山鹿市', '玉名市', '玉名郡', '荒尾市', '阿蘇市', '阿蘇郡', '宇土市', '宇城市',
    '上益城郡', '下益城郡', '八代市', '八代郡', '葦北郡', '球磨郡', '人吉市', '水俣市', '天草市', '上天草市', '天草郡']);
  const CARES = ['生活保護', '24時間看護師', '看取り', 'インスリン', '褥瘡', 'バルーン', '胃瘻', '点滴', 'IVH', '吸引', '酸素', '気管切開', '人工呼吸器', '透析'];
  const careLabel = (c) => (c === '24時間看護師' ? '24h看護師' : c);
  const VACANCY = { 空きあり: 'available', 近日空き予定: 'soon', 満床: 'full' };
  const VACANCY_ORDER = { available: 0, soon: 1, full: 2 };

  const str = (v) => (v === null || v === undefined ? '' : String(v));

  /** ひらがなとカタカナ、全角と半角の違いを無くす（検索用） */
  function norm(s) {
    return str(s)
      .replace(/[\u30A1-\u30F6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
      .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/\u3000/g, ' ')
      .toLowerCase();
  }

  /** 日付を yyyy-mm-dd（あれば時刻も）にそろえる。日付でなければ '' */
  function normDate(v) {
    const m = str(v).trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?))?/);
    if (!m) return '';
    return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0') + (m[4] ? ' ' + (m[4][1] === ':' ? '0' : '') + m[4] : '');
  }

  /** その日から今日までの日数（日付だけで数える）。日付でなければ null */
  function daysSince(v, now) {
    const d = normDate(v);
    if (!d) return null;
    const [y, m, day] = d.slice(0, 10).split('-').map(Number);
    const t = now || new Date();
    return Math.round((Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) - Date.UTC(y, m - 1, day)) / 86400000);
  }

  function num(v) {
    const n = parseInt(str(v).replace(/[^0-9]/g, ''), 10);
    return isNaN(n) || n === 0 ? null : n;
  }

  /** GAS から受け取った形を、画面で使う形にそろえる。タイムラインは施設ごとに分ける */
  function build(data) {
    const byId = new Map();
    const list = [];
    (Array.isArray(data.facilities) ? data.facilities : []).forEach((r) => {
      if (!r || !str(r.id) || !str(r.name)) return;
      const care = {};
      CARES.forEach((c) => { care[c] = str(r.care && r.care[c]).trim(); });
      const f = {
        id: str(r.id), name: str(r.name), type: str(r.type).trim(), address: str(r.address), ward: str(r.ward).trim(),
        tel: str(r.tel).trim(), care: care, careOtherNote: str(r.careOtherNote), careUpdated: normDate(r.careUpdated),
        nyukyoFee: str(r.nyukyoFee), costMin: num(r.costMin), costMax: num(r.costMax), costNote: str(r.costNote), costUpdated: normDate(r.costUpdated),
        vacancy: VACANCY[str(r.vacancy).trim()] || '', vacancyNote: str(r.vacancyNote), vacancyDate: normDate(r.vacancyDate),
        lastUpdated: normDate(r.lastUpdated), closed: str(r.status).indexOf('廃止') >= 0, timeline: [],
      };
      f.key = [norm(f.name), norm(f.address), norm(f.careOtherNote)];
      list.push(f);
      byId.set(f.id, f);
    });
    (Array.isArray(data.timeline) ? data.timeline : []).forEach((t) => {
      const f = t && byId.get(str(t.facilityId));
      if (!f || !str(t.text)) return;
      f.timeline.push({
        id: str(t.postId), text: str(t.text), date: normDate(t.date).slice(0, 10), author: str(t.author), mine: t.mine === true,
        photoIds: (Array.isArray(t.photoIds) ? t.photoIds : []).filter((x) => /^[A-Za-z0-9_-]{20,100}$/.test(x)),
      });
    });
    list.forEach((f) => {
      f.latest = f.timeline.reduce((a, t) => (t.date > a ? t.date : a), f.lastUpdated);
    });
    return { list: list, byId: byId };
  }

  /** 絞り込み。q = {keyword, type, wards, cares, costMin, costMax} */
  function filter(list, q) {
    const kw = norm(q.keyword).trim();
    return list.filter((f) => {
      if (kw && !f.key.some((k) => k.indexOf(kw) >= 0)) return false;
      if (q.type === '_closed') return f.closed;
      if (f.closed) return false;
      if (q.type !== 'all' && f.type !== q.type) return false;
      if (q.wards.length && !q.wards.some((w) => (f.ward ? f.ward === w : CITY_WARDS.indexOf(w) < 0 && f.address.indexOf(w) >= 0))) return false;
      if (q.costMin !== null && f.costMax && f.costMax < q.costMin) return false;
      if (q.costMax !== null && f.costMin && f.costMin > q.costMax) return false;
      return q.cares.every((c) => f.care[c] && f.care[c] !== '×');
    });
  }

  /** 2点のあいだの直線距離（km） */
  function distanceKm(a, b) {
    const rad = Math.PI / 180;
    const x = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  /** 国土地理院の住所検索の答えから、最初の候補を取り出す。日本の外や形のおかしいものは null */
  function firstPlace(ans) {
    const g = Array.isArray(ans) && ans[0] && ans[0].geometry && ans[0].geometry.coordinates;
    if (!Array.isArray(g) || typeof g[0] !== 'number' || typeof g[1] !== 'number') return null;
    const p = { lng: g[0], lat: g[1], title: str(ans[0].properties && ans[0].properties.title) };
    return p.lat > 20 && p.lat < 46 && p.lng > 122 && p.lng < 154 ? p : null;
  }

  /** 住所の目印（住所が変わったら、覚えた位置を使わないため） */
  function mark(s) {
    let n = 5381;
    for (const c of str(s)) n = (n * 33 + c.codePointAt(0)) >>> 0;
    return n.toString(36);
  }

  /** 並べ替え。分からないものは、向きに関わらず最後。distOf は施設までの距離（分からなければ null） */
  function sort(list, mode, dir, distOf) {
    const last = (a, b, cmp) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : cmp(a, b) * dir);
    const by = {
      name: (a, b) => a.name.localeCompare(b.name, 'ja') * dir,
      cost: (a, b) => last(a.costMin, b.costMin, (x, y) => x - y),
      memo: (a, b) => last(a.latest || null, b.latest || null, (x, y) => (x < y ? 1 : x > y ? -1 : 0)),
      distance: (a, b) => last(distOf ? distOf(a) : null, distOf ? distOf(b) : null, (x, y) => x - y),
      vacancy: (a, b) => {
        const o = last(a.vacancy ? VACANCY_ORDER[a.vacancy] : null, b.vacancy ? VACANCY_ORDER[b.vacancy] : null, (x, y) => x - y);
        return o || (b.vacancyDate < a.vacancyDate ? -1 : b.vacancyDate > a.vacancyDate ? 1 : 0);
      },
    };
    return list.slice().sort(by[mode] || by.name);
  }

  function costText(f, full) {
    const fmt = full ? (v) => v.toLocaleString('ja-JP') + '円' : (v) => Math.round(v / 10000) + '万円';
    const a = f.costMin && fmt(f.costMin);
    const b = f.costMax && fmt(f.costMax);
    if (a && b) return a === b ? a : a + (full ? ' 〜 ' : '〜') + b;
    if (a) return a + '〜';
    if (b) return '〜' + b;
    return '要確認';
  }

  /** 空床の札。60日以上前の確認は出さない（今までどおり） */
  function vacancyBadge(f, now) {
    if (!f.vacancy) return null;
    const days = daysSince(f.vacancyDate, now);
    if (days !== null && days >= 60) return null;
    let cls = f.vacancy;
    if (days !== null && days >= 30) cls = 'stale2';
    else if (days !== null && days >= 14) cls = 'stale1';
    const text = { available: '✅ 空きあり', soon: '⏳ 近日空き予定', full: '❌ 満床' }[f.vacancy];
    return { cls: 'vacancy-' + cls, text: text, ago: days === null ? '' : days <= 0 ? '今日確認' : days + '日前確認' };
  }

  function careStatus(v) {
    if (!v) return { cls: 'status-empty', text: '―' };
    if (v === '×') return { cls: 'status-ng', text: '×' };
    if (v === '要相談') return { cls: 'status-consult', text: '要相談' };
    return { cls: 'status-ok', text: v };
  }

  /** 電話のリンクに使う番号（数字とハイフンだけ）。番号らしくなければ '' */
  function telHref(v) {
    const t = str(v).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[−－ー‐]/g, '-').replace(/[^0-9-]/g, '');
    return /^0[0-9-]{8,13}$/.test(t) ? t : '';
  }

  /** 円の欄に入れた文字を数にする。空なら ''、数でない・大きすぎるなら null（全角の数字と「,」「円」は受ける） */
  function yen(v) {
    const t = str(v).trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[,，円\s]/g, '');
    if (!t) return '';
    return /^\d{1,8}$/.test(t) && Number(t) <= 10000000 ? Number(t) : null;
  }

  /** 入力された電話番号を半角の数字とハイフンにする。ほかの文字があれば null */
  function telText(v) {
    const t = str(v).trim().replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[−－ー‐―]/g, '-').replace(/\s/g, '');
    return /^[0-9-]{0,20}$/.test(t) ? t : null;
  }

  /** 住所から熊本市の行政区を推し量る。分からなければ '' */
  const guessWard = (a) => (str(a).match(/熊本市(東|西|南|北|中央)区/) || ['', ''])[1];

  /** 似ている施設（名前が同じか含む・住所か電話が同じ）。二重の登録を防ぐために見せる */
  function similar(list, name, address, tel) {
    const n = norm(name).trim();
    return list.filter((f) => {
      if (f.closed) return false;
      const m = norm(f.name).trim();
      if (n && m && (m === n || (n.length >= 3 && m.length >= 3 && (m.indexOf(n) >= 0 || n.indexOf(m) >= 0)))) return true;
      return (!!address && norm(f.address).trim() === norm(address).trim()) || (!!tel && telText(f.tel) === tel);
    });
  }

  /** カードに出す短い文（【…】の見出しを外し、40字まで） */
  function shortText(s) {
    const t = str(s).replace(/【.*?】/g, '').replace(/\s+/g, ' ').trim();
    return t.length > 40 ? Array.from(t).slice(0, 40).join('') + '…' : t;
  }

  const api = { TYPES, WARDS, CARES, careLabel, norm, normDate, daysSince, build, filter, sort, costText, vacancyBadge, careStatus, telHref, shortText, distanceKm, firstPlace, mark, VACANCY, yen, telText, guessWard, similar };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BridgeLogic = Object.freeze(api);
})(typeof window !== 'undefined' ? window : globalThis);
