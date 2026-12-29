// Bridge：画面の動き（見る画面：ログイン・一覧・検索・並べ替え・詳細・写真・地図・距離・お気に入り・最近見た）
// ・表から来た文字は、必ず textContent で入れる（HTML として組み立てない）
// ・通行証・施設のデータ・写真は、このページのメモリにだけ置く（端末に保存しない。閉じれば消える）
// ・距離のために入力された住所と、その位置は、どこにも保存しない（端末にも、GAS にも送らない）
// ・端末に保存するのは、お気に入りと最近見た施設の ID、施設の位置だけ
// ・送っている間は、同じ操作をもう一度受けない
'use strict';
(function () {
  const C = window.BRIDGE_CONFIG;
  const B = window.BridgeLogic;
  const $ = (id) => document.getElementById(id);
  const WAIT_MS = 60000; // GAS の返事を待つ長さ（写真6枚でも足りるように長め）
  const PAGE = 60; // 一覧は60件ずつ描く

  let session = null;
  let expiresAt = 0;
  let data = { list: [], byId: new Map() };
  let current = null; // 表示中の施設
  let listScroll = 0;
  const q = { keyword: '', type: 'all', wards: [], cares: [], costMin: null, costMax: null };
  let sortMode = 'name';
  let sortDir = 1;

  // ───── 部品 ─────

  /** 要素を作る。文字はすべて文字として入る */
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    Object.entries(props || {}).forEach(([k, v]) => {
      if (v === null || v === undefined || v === false) return;
      if (k === 'on') Object.entries(v).forEach(([n, fn]) => e.addEventListener(n, fn));
      else if (k === 'class') e.className = v;
      else e.setAttribute(k, v === true ? '' : v);
    });
    kids.flat().forEach((c) => { if (c !== null && c !== undefined && c !== false && c !== '') e.append(c); });
    return e;
  }

  let toastTimer = 0;
  function toast(msg) {
    $('toast').textContent = msg;
    $('toast').classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2500);
  }

  /** 入口の画面（読み込み中・ログインできないとき）。btn = {text, fn} */
  function gate(text, btn) {
    $('gate').hidden = false;
    $('screen-list').hidden = true;
    $('screen-detail').hidden = true;
    $('gate-text').textContent = text;
    $('gate-spinner').hidden = !!btn || btn === null;
    $('gate-btn').hidden = !btn;
    if (btn) {
      $('gate-btn').textContent = btn.text;
      $('gate-btn').disabled = false;
      $('gate-btn').onclick = () => { $('gate-btn').disabled = true; btn.fn(); };
    }
  }

  /** 使えなくなったとき：持っているデータと写真をすべて消してから、入口の画面に戻す */
  function shut(text, btn) {
    session = null;
    data = { list: [], byId: new Map() };
    current = null;
    clearOrigin();
    stopLocating();
    if (mapPins) mapPins.clearLayers();
    clearPhotos();
    closeViewer();
    $('toast').classList.remove('show');
    $('list').replaceChildren();
    $('detail').replaceChildren();
    $('detail-name').textContent = '';
    gate(text, btn === undefined ? { text: 'もう一度開く', fn: () => location.reload() } : btn);
  }

  // ───── 通信 ─────

  const ERR = {
    unauthorized: '本人を確かめられませんでした。LINE WORKS から開き直してください',
    forbidden: '許可されていません。管理者に連絡してください',
    rate_limited: '回数が多すぎます。少し待ってからやり直してください',
    not_configured: 'サーバーの設定が終わっていません。管理者に連絡してください',
    server_error: 'サーバーで問題が起きました。少し待ってからやり直してください',
  };
  const errText = (r) => {
    if (r && r.status === 'pending') return '登録待ちです。管理者の許可を待ってください';
    if (r && r.status === 'stopped') return '利用が停止されています。管理者に連絡してください';
    return (r && ERR[r.error]) || 'うまくいきませんでした';
  };

  async function post(body) {
    const r = await fetch(C.gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(WAIT_MS), // 返事が来ないまま待ち続けない
    });
    if (!r.ok) throw new Error('http');
    return r.json();
  }

  /** LINE WORKS のトークンで通行証を受け取る。うまくいけば null、だめなら GAS の答え */
  async function login() {
    const token = woff.getAccessToken();
    if (!token) return { ok: false, error: 'unauthorized' };
    const r = await post({ action: 'login', lwToken: token });
    if (!r || !r.ok || typeof r.session !== 'string') return r || { ok: false };
    session = r.session;
    expiresAt = r.expiresAt;
    $('role').textContent = r.role === 'admin' ? '管理者' : '一般';
    return null;
  }

  // 通行証の取り直しは、同時に何回頼まれても1回だけ
  let renewing = null;
  function renew() {
    if (!renewing) renewing = login().finally(() => { renewing = null; });
    return renewing;
  }

  /** 通行証つきで呼ぶ。期限切れなら1回だけ取り直す。使えない人になっていたら、画面を閉じる */
  async function call(body) {
    const send = () => post(Object.assign({}, body, { session: session }));
    let r = await send();
    if (r && r.error === 'expired') {
      const bad = await renew();
      r = bad || (await send());
    }
    if (r && !r.ok && (r.error === 'unauthorized' || r.error === 'expired' || r.status === 'stopped' || r.status === 'pending' || r.error === 'forbidden')) {
      shut(errText(r));
    }
    return r;
  }

  // ───── 始まり ─────

  async function start() {
    gate('LINE WORKS につないでいます…');
    const toLogin = () => woff.login({ scope: C.scope, redirectUri: C.redirectUri });
    try {
      await woff.init({ woffId: C.woffId, scope: C.scope });
    } catch (e) {
      // 自動では移らない（ログイン画面との行き来が繰り返されないように）
      if (e && e.code === 'UNAUTHORIZED') gate('LINE WORKS へのログインが必要です', { text: 'LINE WORKS にログインする', fn: toLogin });
      else gate('LINE WORKS につながりません', { text: 'もう一度開く', fn: () => location.reload() });
      return;
    }
    if (!woff.isInClient() && !woff.isLoggedIn()) {
      gate('LINE WORKS のログイン画面に移ります…');
      toLogin();
      return;
    }
    // アドレス欄に残るトークンなどの情報を消す
    try { history.replaceState(null, '', location.pathname); } catch (_) { /* そのまま */ }
    gate('本人を確かめています…');
    try {
      const bad = await login();
      if (bad) { shut(errText(bad)); return; }
      gate('施設データを取得しています…');
      if (await load()) showList();
    } catch (_) {
      shut('つながりません。通信の状態を確かめてください');
    }
  }

  /** 一覧を読み込む。できたら true。使えないときは画面を閉じて false */
  async function load() {
    const r = await call({ action: 'bootstrap' });
    if (r && r.ok && Array.isArray(r.facilities) && Array.isArray(r.timeline)) {
      data = B.build(r);
      return true;
    }
    if (session) shut(errText(r));
    return false;
  }

  let loading = false;
  async function reload() {
    if (loading) return;
    loading = true;
    $('reload').disabled = true;
    toast('最新の情報を読み込んでいます…');
    try {
      const r = await call({ action: 'bootstrap' });
      if (r && r.ok && Array.isArray(r.facilities) && Array.isArray(r.timeline)) {
        data = B.build(r);
        renderList();
        toast('最新の情報になりました');
      } else if (session) toast(errText(r));
    } catch (_) {
      toast('つながりません。前に読み込んだ情報のままです');
    }
    $('reload').disabled = false;
    loading = false;
  }

  // 期限を過ぎたまま画面に戻ってきたら、取り直す（許可が外れていれば、ここで閉じる）
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || !session || Date.now() < expiresAt) return;
    try {
      const bad = await renew();
      if (bad) shut(errText(bad));
    } catch (_) {
      shut('つながりません。通信の状態を確かめてください');
    }
  });

  // ───── 画面の切り替え ─────

  // 画面が変わった直後のタップは受けない（続けて押した2回目が、次の画面のリンクやボタンに当たらないように）
  let settleUntil = 0;
  const settle = () => { settleUntil = performance.now() + 500; };
  document.addEventListener('click', (e) => {
    if (performance.now() < settleUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  function showList() {
    $('gate').hidden = true;
    $('screen-detail').hidden = true;
    $('screen-list').hidden = false;
    renderList();
    if (view === 'map') fitMapHeight();
  }

  function openDetail(id) {
    const f = data.byId.get(id);
    if (!f || current) return;
    settle();
    listScroll = window.scrollY;
    current = f;
    addHistory(f.id);
    renderDetail(f);
    $('screen-list').hidden = true;
    $('screen-detail').hidden = false;
    window.scrollTo(0, 0);
    // 端末の「戻る」で一覧に戻れるようにする（施設の ID はアドレスに載せない）
    history.pushState({ detail: true }, '');
  }

  // 一覧のどこまで見ていたかは、自分で戻す（ブラウザ任せだと、詳細の先頭の位置に戻されてしまう）
  history.scrollRestoration = 'manual';
  window.addEventListener('popstate', () => {
    if (!$('viewer').hidden) { closeViewer(); if (current) history.pushState({ detail: true }, ''); return; }
    if (!current) return;
    current = null;
    settle();
    $('screen-detail').hidden = true;
    $('screen-list').hidden = false;
    if (view === 'map') fitMapHeight();
    else if (section !== 'all') renderList();
    else drawStars();
    window.scrollTo(0, listScroll);
  });
  $('back').addEventListener('click', () => { settle(); history.back(); });

  // ───── 一覧 ─────

  let shown = [];
  let drawn = 0;
  const more = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) drawMore(); }, { rootMargin: '600px' });

  /** 一覧（地図を出しているときは地図も）を、今の条件で出し直す */
  function renderList(noLocate) {
    if (view === 'map') { drawMap(true); return; }
    $('result-sort').hidden = section !== 'all';
    if (section !== 'all') { renderSection(); return; }
    shown = B.sort(B.filter(data.list, q), sortMode, sortDir, distOf);
    if (!noLocate && origin && missing(shown).length && !(locating && queue.length)) locate(shown);
    drawn = 0;
    more.disconnect();
    $('count').textContent = shown.length;
    $('list').replaceChildren();
    if (q.type === '_closed' && shown.length) $('list').append(h('div', { class: 'closed-head' }, '⚠️ 廃止・名称変更施設（参考情報）'));
    if (!shown.length) {
      $('list').append(h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, '🔍'), h('div', { class: 'empty-title' }, '該当施設がありません'), h('div', {}, '条件を変更してお試しください')));
      return;
    }
    drawMore();
  }

  function drawMore() {
    more.disconnect();
    const frag = document.createDocumentFragment();
    shown.slice(drawn, drawn + PAGE).forEach((f) => frag.append(card(f)));
    drawn += PAGE;
    $('list').append(frag);
    if (drawn < shown.length) more.observe($('list').lastElementChild);
  }

  const typeBadge = (t) => h('span', { class: 'type-badge type-' + (B.TYPES.indexOf(t) + 1) }, t || '類型なし');

  function vacancyEl(f) {
    const v = B.vacancyBadge(f);
    return v && h('span', { class: 'vacancy-badge ' + v.cls }, v.text, v.ago && h('small', {}, v.ago));
  }

  function card(f) {
    const ok = B.CARES.filter((c) => B.careStatus(f.care[c]).cls === 'status-ok').slice(0, 5);
    const ask = B.CARES.filter((c) => f.care[c] === '要相談').slice(0, 2);
    const last = f.timeline[f.timeline.length - 1];
    const vac = !f.closed && vacancyEl(f);
    const dist = distOf(f);
    return h('article', { class: 'card' },
      h('div', { class: 'card-top' },
        h('h2', { class: 'card-name' + (f.closed ? ' dim' : '') },
          h('button', { type: 'button', class: 'card-open', on: { click: () => openDetail(f.id) } }, f.name)),
        starEl(f), typeBadge(f.type)),
      h('div', { class: 'card-addr' }, '📍 ' + f.address),
      dist !== null && h('div', { class: 'card-vac' }, h('span', { class: 'dist-badge' }, '📍 約' + dist.toFixed(1) + 'km')),
      vac && h('div', { class: 'card-vac' }, vac),
      h('div', { class: 'card-meta' },
        h('div', { class: 'care-tags' }, f.closed ? h('span', { class: 'closed-badge' }, '⛔ 廃止') : [
          ok.map((c) => h('span', { class: 'care-tag tag-green' }, B.careLabel(c))),
          ask.map((c) => h('span', { class: 'care-tag tag-amber' }, B.careLabel(c) + '▲'))].flat()),
        !f.closed && h('div', { class: 'cost-badge' }, B.costText(f, false), h('small', {}, '/月'))),
      last && h('div', { class: 'card-foot' }, h('div', { class: 'last-memo' }, '💬 ' + B.shortText(last.text)), h('div', { class: 'memo-count' }, f.timeline.length + '件')));
  }

  // ───── 絞り込み・並べ替え ─────

  const TYPE_CHIPS = [['all', 'すべて']].concat(B.TYPES.map((t) => [t, t]), [['_closed', '⚠️ 廃止施設']]);
  const SORTS = [['name', '名前順'], ['cost', '費用順'], ['memo', '新着順'], ['vacancy', '空床順'], ['distance', '距離順']];
  let searchTimer = 0;

  function drawTypes() {
    $('type-row').replaceChildren(...TYPE_CHIPS.map(([v, text]) => h('button', {
      type: 'button', class: 'chip' + (q.type === v ? ' active' : ''), 'aria-pressed': String(q.type === v), on: { click: () => { q.type = v; drawTypes(); showAll(); } },
    }, text)));
  }

  function drawSorts() {
    $('sort-row').replaceChildren(...SORTS.map(([v, text]) => h('button', {
      type: 'button', class: 'tab-btn' + (sortMode === v ? ' active' : ''), 'aria-pressed': String(sortMode === v),
      on: { click: () => { if (v === 'distance' && !origin) { askOrigin(); return; } sortDir = sortMode === v ? -sortDir : 1; sortMode = v; drawSorts(); renderList(); } },
    }, text + (sortMode === v ? (sortDir === 1 ? ' ↑' : ' ↓') : ''))));
  }

  function drawTags(box, all, picked, label) {
    $(box).replaceChildren(...all.map((v) => h('button', {
      type: 'button', class: 'tag' + (picked.includes(v) ? ' active' : ''), 'aria-pressed': String(picked.includes(v)),
      on: { click: (e) => {
        const i = picked.indexOf(v);
        if (i < 0) picked.push(v); else picked.splice(i, 1);
        e.currentTarget.classList.toggle('active', i < 0);
        e.currentTarget.setAttribute('aria-pressed', String(i < 0));
      } },
    }, label(v))));
  }

  function drawFilterButton() {
    const n = q.wards.length + q.cares.length + (q.costMin !== null || q.costMax !== null ? 1 : 0);
    $('filter-toggle').textContent = n ? '⚙️ 絞り込み中（' + n + '）' : '⚙️ 絞り込み';
    $('filter-toggle').classList.toggle('on', n > 0);
  }

  function readCost(id) {
    const n = parseInt($(id).value, 10);
    return isNaN(n) || n < 0 ? null : n;
  }

  /** 絞り込みの欄を開け閉めする。閉じるときに、選んだ条件で一覧を出し直す */
  function toggleFilter(open) {
    $('filter-panel').hidden = !open;
    $('filter-toggle').setAttribute('aria-expanded', String(open));
    if (view === 'map') fitMapHeight();
    if (!open) {
      q.costMin = readCost('cost-min');
      q.costMax = readCost('cost-max');
      showAll();
    }
    drawFilterButton();
  }

  function clearFilters() {
    q.keyword = '';
    q.wards.length = 0;
    q.cares.length = 0;
    q.costMin = null;
    q.costMax = null;
    $('search').value = '';
    $('cost-min').value = '';
    $('cost-max').value = '';
    clearOrigin();
    drawFilters();
    showAll();
  }

  function drawFilters() {
    drawTypes();
    drawSorts();
    drawTags('ward-tags', B.WARDS, q.wards, (x) => x);
    drawTags('care-tags', B.CARES, q.cares, B.careLabel);
    drawFilterButton();
  }

  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { q.keyword = $('search').value; showAll(); }, 150);
  });
  $('filter-toggle').addEventListener('click', () => toggleFilter($('filter-panel').hidden));
  $('filter-apply').addEventListener('click', () => { toggleFilter(false); window.scrollTo(0, 0); });
  $('filter-clear').addEventListener('click', clearFilters);
  $('reload').addEventListener('click', reload);

  // ───── お気に入り・最近見た（施設の ID だけを、この端末に保存する） ─────

  const KEY = { star: 'bridge_bookmarks', hist: 'bridge_history', pos: 'bridge_places' };
  const HIST_MAX = 10;
  let section = 'all';

  function readStore(key, ok, empty) {
    try {
      const v = JSON.parse(localStorage.getItem(key));
      return ok(v) ? v : empty;
    } catch (_) { return empty; }
  }
  /** 保存できたら true（端末の設定などで保存できないことがある） */
  function writeStore(key, v) {
    try { localStorage.setItem(key, JSON.stringify(v)); return true; } catch (_) { return false; }
  }
  const readIds = (key) => readStore(key, Array.isArray, []).filter((x) => typeof x === 'string');
  // 前のページで付けたお気に入りが同じブラウザに残っていれば、最初の1回だけ引き継ぐ
  const KEEP = { bridge_bookmarks: 'finder_bookmarks', bridge_history: 'finder_history' };
  Object.keys(KEEP).forEach((k) => {
    try {
      if (localStorage.getItem(k) === null) {
        const old = readIds(KEEP[k]);
        if (old.length) writeStore(k, old);
      }
    } catch (_) { /* 保存領域が使えない端末 */ }
  });
  let stars = readIds(KEY.star);
  let hist = readIds(KEY.hist);

  function addHistory(id) {
    hist = [id].concat(hist.filter((x) => x !== id)).slice(0, HIST_MAX);
    writeStore(KEY.hist, hist);
  }

  function toggleStar(id) {
    const on = !stars.includes(id);
    stars = on ? stars.concat(id) : stars.filter((x) => x !== id);
    const saved = writeStore(KEY.star, stars);
    drawStars();
    toast(!saved ? 'この端末には保存できません。閉じると消えます' : on ? '⭐ お気に入りに追加しました' : 'お気に入りから外しました');
  }

  function drawStar(b) {
    const on = stars.includes(b.dataset.star);
    b.textContent = on ? '⭐' : '☆';
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', 'お気に入り');
  }
  const drawStars = () => document.querySelectorAll('[data-star]').forEach(drawStar);

  function starEl(f) {
    const b = h('button', { type: 'button', class: 'star', 'data-star': f.id, on: { click: () => { toggleStar(f.id); if (section === 'star') renderList(); } } });
    drawStar(b);
    return b;
  }

  function drawSections() {
    $('section-row').replaceChildren(...[['all', 'すべて'], ['star', '⭐ お気に入り'], ['hist', '🕐 最近見た']].map(([v, text]) => h('button', {
      type: 'button', class: 'tab' + (section === v ? ' active' : ''), 'aria-pressed': String(section === v), on: { click: () => { section = v; drawSections(); renderList(); } },
    }, text)));
  }

  /** 検索や絞り込みをしたら、お気に入り・最近見たから「すべて」に戻して結果を出す */
  function showAll() {
    if (section !== 'all') { section = 'all'; drawSections(); }
    renderList();
  }

  function renderSection() {
    more.disconnect();
    const list = (section === 'star' ? stars : hist).map((id) => data.byId.get(id)).filter(Boolean);
    $('count').textContent = list.length;
    $('list').replaceChildren(...(list.length ? list.map(miniCard) : [h('div', { class: 'empty' }, ...(section === 'star'
      ? ['⭐ お気に入りに登録した施設がありません', h('div', {}, '施設の ☆ を押すと登録できます')] : ['🕐 最近見た施設がありません']))]));
  }

  function miniCard(f) {
    const last = f.timeline[f.timeline.length - 1];
    return h('article', { class: 'card mini' },
      h('div', { class: 'mini-icon', 'aria-hidden': 'true' }, { 介護付: '🏥', 住宅型: '🏠' }[f.type] || '🏡'),
      h('div', { class: 'mini-body' },
        h('h2', { class: 'card-name' + (f.closed ? ' dim' : '') }, h('button', { type: 'button', class: 'card-open', on: { click: () => openDetail(f.id) } }, f.name)),
        h('div', { class: 'last-memo' }, (f.closed ? '⛔ 廃止｜' : '') + f.type + '｜' + (last ? '💬 ' + B.shortText(last.text) : f.address))),
      starEl(f));
  }

  $('detail-star').addEventListener('click', () => { if (current) toggleStar(current.id); });

  // ───── 施設の位置（施設の住所から、国土地理院の住所検索で調べる） ─────
  // 一度調べた位置は、施設の ID と一緒にこの端末に覚える。住所が変わったら調べ直す

  const GSI = 'https://msearch.gsi.go.jp/address-search/AddressSearch?q=';
  const places = readStore(KEY.pos, (v) => !!v && typeof v === 'object' && !Array.isArray(v), {});
  const notFound = new Set(); // この画面を開いているあいだに調べて、見つからなかった施設
  let queue = [];
  let locating = false;
  let locateRound = 0;

  /** 住所検索。見つからなければ null、つながらなければ例外 */
  async function searchPlace(address) {
    const r = await fetch(GSI + encodeURIComponent(address), { cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('http');
    return B.firstPlace(await r.json());
  }

  function placeOf(f) {
    const p = places[f.id];
    return Array.isArray(p) && p[2] === B.mark(f.address) && typeof p[0] === 'number' && typeof p[1] === 'number' ? { lat: p[0], lng: p[1] } : null;
  }
  const missing = (list) => list.filter((f) => f.address && !placeOf(f) && !notFound.has(f.id));

  function stopLocating() {
    queue = [];
    locateRound++;
  }

  /** list の施設の位置を順に調べる（負担をかけないよう、1件ずつ間をあける）。別の一覧を頼まれたら、そちらに切り替える */
  async function locate(list) {
    queue = missing(list);
    if (locating) return;
    const round = locateRound;
    locating = true;
    let fails = 0;
    let n = 0;
    while (queue.length && round === locateRound) {
      const f = queue.shift();
      if (placeOf(f)) continue;
      try {
        const p = await searchPlace(f.address);
        if (round !== locateRound) break;
        fails = 0;
        if (p) {
          places[f.id] = [p.lat, p.lng, B.mark(f.address)];
          onLocated(f);
        } else notFound.add(f.id);
      } catch (_) {
        if (++fails >= 3) {
          queue = [];
          toast('施設の位置を調べられません。通信の状態を確かめてください');
        }
      }
      if (++n % 20 === 0) writeStore(KEY.pos, places);
      drawProgress();
      await new Promise((r) => setTimeout(r, 100));
    }
    writeStore(KEY.pos, places);
    locating = false;
    if (round !== locateRound) {
      if (queue.length) locate(queue.slice());
      return;
    }
    onLocateEnd();
  }

  function drawProgress() {
    drawMapCount();
    if (origin) $('origin-from').textContent = '📍「' + origin.title + '」からの直線距離' + (queue.length ? '（あと' + queue.length + '件の位置を調べています）' : '');
  }

  function onLocateEnd() {
    drawProgress();
    if (view === 'map') fitPins(false);
    if (origin && view === 'list' && section === 'all' && !current) renderList(true); // ここからは調べ直さない（調べられない施設で、終わらなくなるため）
  }

  // ───── 距離（入力された住所と、その位置は、メモリの中だけ） ─────

  let origin = null;
  let calcRound = 0;

  function distOf(f) {
    const p = origin && placeOf(f);
    return p ? B.distanceKm(origin, p) : null;
  }

  function clearOrigin() {
    calcRound++;
    origin = null;
    $('origin').value = '';
    $('origin-from').textContent = '';
    $('origin-calc').textContent = '📍 計算';
    $('origin-calc').disabled = false;
    if (sortMode === 'distance') { sortMode = 'name'; sortDir = 1; drawSorts(); }
  }

  function askOrigin() {
    toggleFilter(true);
    $('origin').focus();
    toast('場所の住所を入れて「計算」を押してください');
  }

  async function calcDistance() {
    const address = $('origin').value.trim();
    if (!address) {
      clearOrigin();
      showAll();
      toast('指定した場所をクリアしました');
      return;
    }
    const round = ++calcRound;
    $('origin-calc').disabled = true;
    $('origin-calc').textContent = '計算中…';
    let p = null;
    let msg = '住所が見つかりませんでした';
    try {
      p = await searchPlace(address);
    } catch (_) {
      msg = '住所を調べられません。通信の状態を確かめてください';
    }
    if (round !== calcRound) return; // 待っているあいだに、クリアされたか画面が閉じられた
    $('origin-calc').disabled = false;
    $('origin-calc').textContent = '📍 計算';
    if (!p) { toast(msg); return; }
    origin = p;
    sortMode = 'distance';
    sortDir = 1;
    drawSorts();
    q.costMin = readCost('cost-min');
    q.costMax = readCost('cost-max');
    drawFilterButton();
    toggleFilter(false);
    showAll();
    drawProgress();
    toast('「' + p.title + '」から近い順に並べます');
  }

  $('origin-calc').addEventListener('click', calcDistance);
  $('origin').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); if (!$('origin-calc').disabled) calcDistance(); } });

  // ───── 地図（部品の Leaflet は、初めて地図を開くときに読み込む） ─────

  let view = 'list';
  let map = null;
  let mapPins = null;
  let mapList = [];
  let mapMoved = false; // 自分で地図を動かしたあとは、勝手に範囲を変えない
  let leaflet = null;

  function loadLeaflet() {
    if (!leaflet) {
      leaflet = new Promise((ok, ng) => {
        document.head.append(h('link', { rel: 'stylesheet', href: 'vendor/leaflet/leaflet.css', integrity: 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=' }));
        document.head.append(h('script', { src: 'vendor/leaflet/leaflet.js', integrity: 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=', on: { load: ok, error: ng } }));
      });
      leaflet.catch(() => { leaflet = null; });
    }
    return leaflet;
  }

  function fitMapHeight() {
    const top = $('map-view').getBoundingClientRect().top + window.scrollY;
    $('map').style.height = Math.max(320, window.innerHeight - top) + 'px';
    if (map) map.invalidateSize();
  }

  async function setView(v) {
    view = v;
    $('view-list').classList.toggle('active', v === 'list');
    $('view-map').classList.toggle('active', v === 'map');
    $('view-list').setAttribute('aria-pressed', String(v === 'list'));
    $('view-map').setAttribute('aria-pressed', String(v === 'map'));
    $('list-view').hidden = v !== 'list';
    $('map-view').hidden = v !== 'map';
    if (v === 'list') {
      if (!origin) stopLocating();
      renderList();
      return;
    }
    window.scrollTo(0, 0);
    fitMapHeight();
    $('map-count').textContent = '地図を準備しています…';
    try {
      await loadLeaflet();
    } catch (_) {
      if (view === 'map') { setView('list'); toast('地図を読み込めません。通信の状態を確かめてください'); }
      return;
    }
    if (!map) {
      map = L.map('map', { center: [32.8, 130.7], zoom: 10 });
      map.attributionControl.setPrefix(false);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
        maxZoom: 18,
        referrerPolicy: 'strict-origin-when-cross-origin', // OpenStreetMap の決まりで、使っているサイトの名前だけは伝える
      }).addTo(map);
      mapPins = L.featureGroup().addTo(map);
      map.on('dragstart popupopen', () => { mapMoved = true; });
    }
    if (view === 'map' && session) drawMap(true);
  }

  /** 今の条件の施設を地図に出す。位置が分からない施設は、調べながら足していく */
  function drawMap(fit) {
    if (!map) return;
    mapPins.clearLayers();
    mapList = B.filter(data.list, q).filter((f) => f.address);
    mapList.forEach(addPin);
    if (fit) { mapMoved = false; fitPins(true); }
    drawMapCount();
    locate(mapList);
  }

  function addPin(f) {
    const p = placeOf(f);
    if (!p) return;
    const icon = L.divIcon({ className: 'pin pin-' + (B.TYPES.indexOf(f.type) + 1), html: '', iconSize: [24, 24], iconAnchor: [12, 12], popupAnchor: [0, -8] });
    L.marker([p.lat, p.lng], { icon: icon, title: f.name, alt: f.name }).bindPopup(() => {
      const d = distOf(f);
      return h('div', { class: 'pop' },
        h('div', { class: 'pop-name' }, f.name),
        h('div', { class: 'pop-sub' }, f.type + (f.ward ? '｜' + f.ward : '') + (f.closed ? '｜⛔ 廃止' : '')),
        h('div', { class: 'pop-sub' }, B.costText(f, false) + '/月' + (d === null ? '' : '｜約' + d.toFixed(1) + 'km')),
        h('button', { type: 'button', class: 'pop-open', on: { click: () => openDetail(f.id) } }, '詳細を見る →'));
    }).addTo(mapPins);
  }

  function onLocated(f) {
    if (view === 'map' && map && mapList.includes(f)) addPin(f);
  }

  function fitPins(now) {
    if (!map || mapMoved || current || !mapPins.getLayers().length) return;
    map.fitBounds(mapPins.getBounds().pad(0.1), { maxZoom: 15, animate: !now });
  }

  function drawMapCount() {
    if (view !== 'map' || !map) return;
    const rest = missing(mapList).length;
    const lost = mapList.filter((f) => !placeOf(f) && notFound.has(f.id)).length;
    $('map-count').textContent = mapPins.getLayers().length + '件表示中' + (rest && queue.length ? '（あと' + rest + '件の位置を調べています）' : rest + lost ? '（位置が分からない施設 ' + (rest + lost) + '件）' : '');
  }

  $('view-list').addEventListener('click', () => setView('list'));
  $('view-map').addEventListener('click', () => { if (view !== 'map') setView('map'); });
  window.addEventListener('resize', () => { if (view === 'map' && !$('screen-list').hidden) fitMapHeight(); });

  // ───── 詳細 ─────

  const row = (label, value) => h('div', { class: 'info-row' }, h('span', { class: 'info-label' }, label), h('span', { class: 'info-value' }, value || '―'));
  // 長い文の欄は、見出しの下に左詰めで出す
  const noteRow = (label, value) => h('div', { class: 'note-row' }, h('div', { class: 'info-label' }, label), h('div', { class: 'note-text' }, value));
  const block = (title, updated, ...kids) => h('section', { class: 'section' },
    h('h2', { class: 'section-title' }, title, updated && h('small', {}, updated.slice(0, 10).replace(/-/g, '/') + ' 更新')), ...kids);

  function renderDetail(f) {
    $('detail-name').textContent = f.name;
    $('detail-type').replaceChildren(typeBadge(f.type));
    $('detail-star').dataset.star = f.id;
    drawStar($('detail-star'));
    const map = f.address && 'https://maps.google.com/?q=' + encodeURIComponent(f.address);
    const mapLink = (cls, ...kids) => h('a', { class: cls, href: map, target: '_blank', rel: 'noopener noreferrer' }, ...kids);
    const tel = B.telHref(f.tel);
    $('detail').replaceChildren(...[
      map && mapLink('map-link', h('div', { class: 'map-icon' }, '🗺️'), h('div', {}, f.address), h('small', {}, 'タップしてGoogle マップで開く')),
      block('📋 基本情報', '',
        row('施設ID', f.id), row('施設類型', f.type), row('行政区', f.ward), row('住所', f.address),
        row('電話番号', tel ? h('a', { class: 'link', href: 'tel:' + tel }, '📞 ' + f.tel) : f.tel === '-' ? '' : f.tel),
        f.closed && row('状態', h('span', { class: 'closed-badge' }, '⛔ 廃止'))),
      !f.closed && block('🏠 空床状況', '', vacancyEl(f) || h('span', { class: 'muted' }, '―'), f.vacancyNote && h('div', { class: 'note' }, f.vacancyNote)),
      !f.closed && block('💰 費用情報', f.costUpdated,
        row('月額費用目安', B.costText(f, true)), f.nyukyoFee && row('入居費用', f.nyukyoFee), f.costNote && noteRow('信頼性・特記', f.costNote)),
      !f.closed && block('🩺 ケア体制・医療ケア', f.careUpdated,
        h('div', { class: 'care-grid' }, B.CARES.map((c) => {
          const s = B.careStatus(f.care[c]);
          return h('div', { class: 'care-item' }, h('span', { class: 'care-name' }, B.careLabel(c)), h('span', { class: 'care-status ' + s.cls }, s.text));
        })),
        f.careOtherNote && noteRow('その他', f.careOtherNote)),
      block('💬 タイムライン（' + f.timeline.length + '件）', '',
        f.timeline.length ? f.timeline.slice().reverse().map(timelineEl) : h('div', { class: 'muted' }, 'まだ投稿がありません')),
    ].filter(Boolean));
    loadPhotos(f);
  }

  function timelineEl(t) {
    return h('div', { class: 'tl' },
      h('div', { class: 'tl-avatar', 'aria-hidden': 'true' }, Array.from(t.author)[0] || '?'),
      h('div', { class: 'tl-body' },
        h('div', { class: 'tl-meta' }, h('span', { class: 'tl-author' }, t.author), h('span', { class: 'tl-date' }, t.date)),
        h('div', { class: 'tl-text' }, t.text),
        t.photoIds.length > 0 && h('div', { class: 'tl-photos' }, t.photoIds.map((id) => photoEl(id)))));
  }

  // ───── 写真（GAS から受け取った中身だけで出す。ドライブの URL は使わない） ─────

  const photos = new Map(); // 写真ID → {small, large}（値は blob: の URL か、見られないときは ''）

  let photoFailed = false; // 今の施設の写真を、途中で受け取れなくなったか
  const drawPhotos = () => document.querySelectorAll('#detail [data-photo]').forEach(fillPhoto);

  function clearPhotos() {
    photos.forEach((p) => [p.small, p.large].forEach((u) => { if (u) URL.revokeObjectURL(u); }));
    photos.clear();
  }

  function toUrl(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
  }

  /** 写真の枠。中身は届いてから入れる */
  function photoEl(id) {
    const b = h('button', { type: 'button', class: 'photo', 'data-photo': id, 'aria-label': '写真を大きく見る', disabled: true, on: { click: () => ((photos.get(id) || {}).small ? openViewer(id) : loadPhotos(current)) } }, '📷');
    fillPhoto(b);
    return b;
  }

  function fillPhoto(b) {
    const p = photos.get(b.dataset.photo);
    if (!p || p.small === undefined) {
      // まだ届いていない：受け取り中は待つ印、失敗したあとは、押せばやり直せる印
      b.replaceChildren(photoFailed ? h('small', {}, '🔄 もう一度') : '📷');
      b.disabled = !photoFailed;
      return;
    }
    b.disabled = !p.small;
    if (p.small) {
      b.replaceChildren(h('img', { src: p.small, alt: '投稿の写真' }));
    } else {
      b.replaceChildren(h('small', {}, '表示できません'));
    }
  }

  /** size の写真をまとめて受け取り、photos に入れる */
  async function fetchPhotos(ids, size) {
    const r = await call({ action: 'getPhotos', ids: ids, size: size });
    if (!r || !r.ok || !Array.isArray(r.photos)) return r || { ok: false };
    r.photos.forEach((x) => {
      if (!x || !ids.includes(x.id)) return;
      const p = photos.get(x.id) || {};
      if (!p[size]) p[size] = typeof x.data === 'string' ? toUrl(x.data) : '';
      photos.set(x.id, p);
    });
    return r;
  }

  /** その施設の写真（小さい版）を6枚ずつ受け取る。別の画面に移ったら、続きは頼まない */
  async function loadPhotos(f) {
    if (!f) return;
    photoFailed = false;
    drawPhotos();
    const ids = [...new Set(f.timeline.slice().reverse().flatMap((t) => t.photoIds))].filter((id) => (photos.get(id) || {}).small === undefined);
    for (let i = 0; i < ids.length && current === f; i += 6) {
      let r = null;
      try {
        r = await fetchPhotos(ids.slice(i, i + 6), 'small');
      } catch (_) { /* 下で知らせる */ }
      if (!session) return;
      if (!r || !r.ok) {
        if (current === f) {
          photoFailed = true;
          drawPhotos();
          toast(r ? errText(r) : '写真を受け取れません。通信の状態を確かめてください');
        }
        return;
      }
      if (current === f) drawPhotos();
    }
  }

  let viewing = '';
  async function openViewer(id) {
    if (viewing) return;
    viewing = id;
    const p = photos.get(id);
    const img = h('img', { src: p.large || p.small, alt: '投稿の写真（拡大）' });
    $('viewer-body').replaceChildren(img);
    $('viewer').hidden = false;
    $('viewer-close').focus();
    if (p.large) return;
    try {
      const r = await fetchPhotos([id], 'large');
      if (viewing !== id) return;
      if (r.ok && p.large) img.src = p.large;
      else if (session) toast(r.ok ? '大きい写真を表示できません' : errText(r));
    } catch (_) {
      toast('大きい写真を受け取れません');
    }
  }

  function closeViewer() {
    viewing = '';
    $('viewer').hidden = true;
    $('viewer-body').replaceChildren();
  }
  $('viewer').addEventListener('click', (e) => { if (e.target.tagName !== 'IMG') closeViewer(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('viewer').hidden) closeViewer(); });

  drawFilters();
  drawSections();
  $('view-list').classList.add('active');
  window.addEventListener('load', start);
})();
