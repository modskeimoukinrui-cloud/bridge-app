// Bridge：画面の動き（見る：ログイン・一覧・検索・並べ替え・詳細・写真・地図・距離・お気に入り・最近見た／書く：投稿・編集・登録・廃止と復活・チラシの解析）
// ・表から来た文字は、必ず textContent で入れる（HTML として組み立てない）
// ・通行証・施設のデータ・写真は、このページのメモリにだけ置く（端末に保存しない。閉じれば消える）
// ・距離のために入力された住所と、その位置は、どこにも保存しない（端末にも、GAS にも送らない）
// ・端末に保存するのは、お気に入りと最近見た施設の ID、施設の位置だけ
// ・送っている間は、同じ操作をもう一度受けない。通信が切れてやり直しても、同じ番号で送るので二重に書かれない
// ・書いている途中の文と写真も、このページのメモリにだけ置く
'use strict';
(function () {
  const C = window.BRIDGE_CONFIG;
  const B = window.BridgeLogic;
  const $ = (id) => document.getElementById(id);
  const WAIT_MS = 60000; // GAS の返事を待つ長さ（写真6枚でも足りるように長め）
  const PAGE = 60; // 一覧は60件ずつ描く

  let session = null;
  let isAdmin = false; // ボタンを出すかどうかだけに使う（できるかどうかは GAS が決める）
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
    isAdmin = false;
    resetWrite();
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
    bad_request: '受け付けられない内容がありました。入力を確かめてください',
    not_owner: '消せるのは、投稿した本人か管理者だけです',
    not_found: '見つかりません。ほかの人が消したか、変えたかもしれません',
    photo_outside: '前のアプリの写真がついているため、ここからは消せません。管理者に連絡してください',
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
    isAdmin = r.role === 'admin';
    $('role').textContent = isAdmin ? '管理者' : '一般';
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

  let loadNo = 0;
  /** 一覧を受け取って data を入れ替える。続けて頼んだときは、最後に頼んだ分だけを使う。返すのは GAS の答え */
  async function fetchData() {
    const no = ++loadNo;
    const r = await call({ action: 'bootstrap' });
    if (!r || !r.ok) return r || { ok: false };
    if (!Array.isArray(r.facilities) || !Array.isArray(r.timeline)) return { ok: false };
    if (no === loadNo && session) data = B.build(r);
    return r;
  }

  /** 最初の読み込み。できたら true。使えないときは画面を閉じて false */
  async function load() {
    const r = await fetchData();
    if (r.ok) return true;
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
      const r = await fetchData();
      if (r.ok) {
        redraw();
        toast('最新の情報になりました');
      } else if (session) toast(errText(r));
    } catch (_) {
      toast('つながりません。前に読み込んだ情報のままです');
    }
    $('reload').disabled = false;
    loading = false;
  }

  /** data が新しくなったあと、今の画面（詳細か一覧）を出し直す。見ていた場所は変えない */
  let listOld = false; // 詳細を見ているあいだに data が変わり、一覧が古いままか
  function redraw() {
    if (!session) return;
    const y = window.scrollY;
    if (current) {
      listOld = true;
      const f = data.byId.get(current.id);
      if (!f) return;
      current = f;
      renderDetail(f);
    } else {
      redrawList();
    }
    window.scrollTo(0, y);
  }
  function redrawList() {
    listOld = false;
    const n = drawn;
    renderList();
    if (view !== 'map' && section === 'all') while (drawn < n && drawn < shown.length) drawMore();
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
    $('fab').hidden = false;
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
    if (swallowBack()) return;
    if (backInWrite()) return;
    if (!$('viewer').hidden) { closeViewer(); if (current) history.pushState({ detail: true }, ''); return; }
    if (current) leaveDetail();
  });
  /** 詳細を閉じて、一覧の見ていた場所に戻す（履歴は、呼ぶ側で1つ戻す） */
  function leaveDetail() {
    current = null;
    settle();
    $('screen-detail').hidden = true;
    $('screen-list').hidden = false;
    if (view === 'map') fitMapHeight();
    if (listOld) redrawList();
    else if (view === 'map') { /* 地図はそのまま */ }
    else if (section !== 'all') renderList();
    else drawStars();
    window.scrollTo(0, listScroll);
  }
  $('back').addEventListener('click', () => { settle(); history.back(); });

  // ───── スワイプで戻る（左端から右へ。「戻る」ボタンと同じ動き） ─────

  const EDGE = 24; // ここより左から始めたときだけ
  const SWIPE_MIN = 70; // 右へこれだけ動かして離したら戻る
  const SWIPE_TWICE_MS = 700; // この間に端末の「戻る」も来たら、重なったものとみなす
  let swipe = null; // 追っている指 {id, x, y, max, locked}
  let swipedUntil = 0;
  let swipeBack = 0; // スワイプで詳細を閉じたあと、履歴を1つ戻すまでの待ち

  const canSwipe = () => !askDone && !leaving && !!session && !!(sheet || current) && performance.now() >= settleUntil;
  /** 横に送れる列の上か（その列の横送りを優先する） */
  function inSideScroll(el) {
    for (; el && el !== document.body; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
    }
    return false;
  }
  function selecting() {
    const s = window.getSelection();
    if (s && !s.isCollapsed) return true;
    const a = document.activeElement;
    return !!a && /^(TEXTAREA|INPUT)$/.test(a.tagName) && a.selectionStart !== a.selectionEnd;
  }

  function onSwipeMove(e) {
    if (!swipe) return;
    if (e.touches.length !== 1 || e.touches[0].identifier !== swipe.id) { endSwipe(); return; }
    const dx = e.touches[0].clientX - swipe.x;
    const dy = Math.abs(e.touches[0].clientY - swipe.y);
    if (!swipe.locked) {
      if (Math.max(Math.abs(dx), dy) < 8) return;
      if (dx < dy * 2) { endSwipe(); return; } // 縦・斜め・左向きは、スワイプとみなさない
      swipe.locked = true;
    }
    swipe.max = Math.max(swipe.max, dx);
    if (e.cancelable) e.preventDefault(); // 横に滑らせている間は、縦に送らない・ブラウザの「戻る」も動かさない
  }
  function endSwipe() {
    swipe = null;
    document.removeEventListener('touchmove', onSwipeMove);
  }

  document.addEventListener('touchstart', (e) => {
    endSwipe();
    const t = e.touches[0];
    if (e.touches.length !== 1 || t.clientX > EDGE || !canSwipe() || selecting() || inSideScroll(e.target)) return;
    if (window.visualViewport && visualViewport.scale > 1.01) return; // 拡大して動かしているとき
    swipe = { id: t.identifier, x: t.clientX, y: t.clientY, max: 0, locked: false };
    document.addEventListener('touchmove', onSwipeMove, { passive: false });
  }, { passive: true });
  document.addEventListener('touchcancel', endSwipe);
  document.addEventListener('touchend', (e) => {
    const w = swipe;
    endSwipe();
    if (!w || !w.locked || !canSwipe() || selecting()) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - w.x;
    // 途中で指を戻したとき・大きく縦にずれたときは、やめたとみなす
    if (dx < SWIPE_MIN || dx < w.max - 20 || Math.abs(t.clientY - w.y) > dx / 2) return;
    swipedUntil = performance.now() + SWIPE_TWICE_MS;
    if (sheet) { settle(); tryClose(); }
    else if (!$('viewer').hidden) { settle(); closeViewer(); }
    else {
      // 画面は先に戻し、履歴は少し待ってから戻す。その間に端末の「戻る」が来ていれば、それで1つ戻ったことにする
      leaveDetail();
      swipeBack = setTimeout(() => { swipeBack = 0; history.back(); }, 400);
    }
  });

  /** 端末の「戻る」が来たとき。スワイプと重なった2つ目なら、なかったことにして true */
  function swallowBack() {
    endSwipe(); // 指が触れている間に端末が戻したら、離したときにもう一度は戻さない
    if (swipeBack) { clearTimeout(swipeBack); swipeBack = 0; return true; }
    if (leaving || performance.now() >= swipedUntil || !(sheet || current)) return false;
    history.pushState({}, '');
    return true;
  }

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
        f.closed && row('状態', h('span', { class: 'closed-badge' }, '⛔ 廃止')),
        h('div', { class: 'act-row' }, h('button', { type: 'button', class: 'btn-link' + (f.closed ? '' : ' danger'), id: 'status-btn', on: { click: () => openStatus(f) } }, f.closed ? '♻️ 施設を復活させる' : '🚫 施設を廃止にする'))),
      !f.closed && block('🏠 空床状況', '', vacancyEl(f) || h('span', { class: 'muted' }, '―'), f.vacancyNote && h('div', { class: 'note' }, f.vacancyNote)),
      !f.closed && block('💰 費用情報', f.costUpdated,
        row('月額費用目安', B.costText(f, true)), f.nyukyoFee && row('入居費用', f.nyukyoFee), f.costNote && noteRow('信頼性・特記', f.costNote)),
      !f.closed && block('🩺 ケア体制・医療ケア', f.careUpdated,
        h('div', { class: 'care-grid' }, B.CARES.map((c) => {
          const s = B.careStatus(f.care[c]);
          return h('div', { class: 'care-item' }, h('span', { class: 'care-name' }, B.careLabel(c)), h('span', { class: 'care-status ' + s.cls }, s.text));
        })),
        f.careOtherNote && noteRow('その他', f.careOtherNote)),
      !f.closed && h('div', { class: 'detail-act' }, h('button', { type: 'button', class: 'btn-main', id: 'edit-btn', on: { click: () => openEdit(f) } }, '✏️ 施設情報を更新する')),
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
        t.photoIds.length > 0 && h('div', { class: 'tl-photos' }, t.photoIds.map((id) => photoEl(id, t))),
        canTouch(t) && h('div', { class: 'act-row' }, h('button', { type: 'button', class: 'btn-link danger', 'data-del': t.id, on: { click: () => deletePost(t) } }, '🗑 投稿を消す'))));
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
  function photoEl(id, t) {
    const b = h('button', { type: 'button', class: 'photo', 'data-photo': id, 'aria-label': '写真を大きく見る', disabled: true, on: { click: () => ((photos.get(id) || {}).small ? openViewer(id, t) : loadPhotos(current)) } }, '📷');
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
  let viewPost = null; // 拡大している写真の投稿
  async function openViewer(id, t) {
    if (viewing) return;
    viewing = id;
    viewPost = t;
    $('viewer-del').hidden = !canTouch(t);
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
    viewPost = null;
    $('viewer').hidden = true;
    $('viewer-body').replaceChildren();
  }
  $('viewer').addEventListener('click', (e) => { if (e.target.tagName !== 'IMG' && e.target !== $('viewer-del')) closeViewer(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.isComposing) return;
    if (askDone) askDone(false);
    else if (sheet) tryClose();
    else if (!$('viewer').hidden) closeViewer();
  });

  // ───── 書く：共通の部品（下から出る入力の画面・確認の画面・送り方） ─────

  let sheet = null; // 出している入力の画面 {key, title, okText, body, submit, dirty, unsure}
  let sending = false; // 書き込みを送っている間
  let leaving = null; // 自分で閉じているところか（履歴を1つ戻すのを待っている）
  let askDone = null;
  // 送れたか分からないまま閉じた入力。このページを開いているあいだだけ、メモリに残す
  const drafts = new Map();

  const newReqId = () => (crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) => x.toString(16).padStart(2, '0')).join(''));
  const canTouch = (t) => !!t && !!t.id && (t.mine || isAdmin);
  const note = (msg) => { $('sheet-note').textContent = msg || ''; };

  function drawSheetButtons() {
    if (!sheet) return;
    $('sheet-ok').disabled = sending || !!sheet.busy;
    $('sheet-ok').textContent = sheet.busy || (sending ? '送っています…' : sheet.okText);
    $('sheet-body').inert = sending; // 送っている間は、入力を変えられない
  }

  function openSheet(s) {
    if (sheet || sending || askDone || !session) return;
    const kept = drafts.get(s.key);
    drafts.delete(s.key);
    sheet = kept || s;
    settle();
    $('sheet-title').textContent = sheet.title;
    $('sheet-body').replaceChildren(sheet.body);
    note(kept ? '前に送れたか分からなかった入力です。このまま送れば、二重にはなりません。' : '');
    drawSheetButtons();
    $('sheet').hidden = false;
    $('sheet-body').scrollTop = 0;
    document.body.classList.add('locked');
    history.pushState({ sheet: true }, '');
  }

  function dropSheet() {
    sheet = null;
    settle();
    $('sheet').hidden = true;
    $('sheet-body').replaceChildren();
    $('sheet-body').inert = false;
    note('');
    document.body.classList.remove('locked');
  }

  /** 入力の画面を閉じる（履歴も1つ戻す）。閉じ終わるまで待てる */
  function closeSheet() {
    if (!sheet || leaving) return Promise.resolve();
    return new Promise((done) => { leaving = done; history.back(); });
  }

  /** 閉じるボタン・端末の「戻る」・Esc。入力があれば確かめる */
  async function tryClose() {
    if (!sheet || leaving || askDone) return;
    if (sending) { toast('送っています。終わるまでお待ちください'); return; }
    const s = sheet;
    if (s.unsure) {
      drafts.set(s.key, s);
      toast('入力を残しました。もう一度開くと、続きから送れます');
    } else if (s.dirty() && !(await ask('入力した内容を消して閉じますか？', '消して閉じる', '続ける'))) return;
    if (sheet === s) await closeSheet();
  }

  /** 端末の「戻る」が押されたとき。書く画面で受けたら true */
  function backInWrite() {
    if (askDone) { history.pushState({}, ''); askDone(false); return true; }
    if (!sheet) return false;
    if (leaving) {
      const done = leaving;
      leaving = null;
      dropSheet();
      done();
    } else {
      history.pushState({ sheet: true }, '');
      tryClose();
    }
    return true;
  }

  /** 確認の画面。「はい」なら true */
  function ask(text, yes, no) {
    if (askDone) return Promise.resolve(false);
    settle();
    $('ask-text').textContent = text;
    $('ask-yes').textContent = yes;
    $('ask-no').textContent = no;
    $('ask').hidden = false;
    $('ask-no').focus();
    return new Promise((done) => {
      askDone = (v) => { askDone = null; $('ask').hidden = true; settle(); done(v); };
    });
  }

  /** 画面を閉じるとき（利用停止など）：入力も確認もすべて消す */
  function resetWrite() {
    drafts.clear();
    if (askDone) askDone(false);
    leaving = null;
    if (sheet) dropSheet();
    $('fab').hidden = true;
  }

  $('ask-yes').addEventListener('click', () => { if (askDone) askDone(true); });
  $('ask-no').addEventListener('click', () => { if (askDone) askDone(false); });
  $('sheet-close').addEventListener('click', tryClose);
  $('sheet-ok').addEventListener('click', () => { if (sheet && !sending && !sheet.busy && !askDone && !leaving) { note(''); sheet.submit(); } });
  window.addEventListener('beforeunload', (e) => { if (sending || (sheet && (sheet.unsure || sheet.dirty()))) e.preventDefault(); });

  const LOST = '送れたかどうか分かりません。通信の状態を確かめて、もう一度押してください。二重にはなりません。';

  /** 書き込みを送る。送っている間は、ほかの書き込みを受けない。答えが来なければ {lost: true} */
  async function write(body) {
    if (sending) return null;
    sending = true;
    drawSheetButtons();
    let r;
    try {
      r = (await call(body)) || { ok: false };
    } catch (_) {
      r = { ok: false, lost: true };
    }
    sending = false;
    drawSheetButtons();
    return session ? r : null; // 送っている間に使えなくなっていたら、何も続けない
  }

  /** 入力の画面から送る。だめだったときは画面に残し、理由を出して null */
  async function submit(s, body) {
    const r = await write(body);
    if (!r || sheet !== s) return null;
    if (r.ok) { s.unsure = false; return r; }
    // 答えが来なかったときと、サーバーが途中で止まったときは、書けているかもしれない
    if (r.lost || r.error === 'server_error') s.unsure = true;
    if (r.error === 'no_change') return r;
    note(r.lost ? LOST : errText(r));
    return null;
  }

  /** 書いたあと、一覧を受け取り直して画面に出す */
  async function refresh(done) {
    toast(done + '（表示を新しくしています…）');
    try {
      const r = await fetchData();
      if (r.ok) { redraw(); toast(done); return true; }
      if (session) toast(done + '。ただし、表示を新しくできませんでした');
    } catch (_) {
      toast(done + '。ただし、つながらないため表示は前のままです');
    }
    return false;
  }

  // ───── 書く：入力の部品 ─────

  const field = (name, el, ...more) => h('label', { class: 'field' }, h('span', { class: 'field-name' }, name), el, ...more);

  /** 文字の欄。上限を超えても勝手に切らず、数を出して知らせる */
  function textField(name, value, max, opt) {
    const o = opt || {};
    const el = h(o.line ? 'input' : 'textarea', { class: 'field-box' + (o.tall ? ' tall' : ''), type: o.line && 'text', placeholder: o.hint, autocomplete: 'off', inputmode: o.mode, name: o.name });
    el.value = value || '';
    const count = h('span', { class: 'field-count' });
    const read = () => el.value.trim();
    const draw = () => {
      const n = read().length;
      count.textContent = n > max * 0.8 || o.tall ? n.toLocaleString() + ' / ' + max.toLocaleString() + '文字' : '';
      count.classList.toggle('over', n > max);
    };
    el.addEventListener('input', draw);
    draw();
    return {
      el: el, node: field(name, el, count), read: read,
      error: () => (read().length > max ? '「' + name + '」が長すぎます（' + read().length.toLocaleString() + '文字。' + max.toLocaleString() + '文字まで）' : ''),
      set: (v) => { el.value = v; el.classList.add('preset'); draw(); },
    };
  }

  /** 1つだけ選ぶ欄 */
  function choice(name, list, value) {
    let now = value;
    const box = h('div', { class: 'filter-tags', role: 'group', 'aria-label': name });
    const draw = () => box.replaceChildren(...list.map(([v, text]) => h('button', {
      type: 'button', class: 'tag' + (v === now ? ' active' : ''), 'aria-pressed': String(v === now), on: { click: () => { now = v; draw(); if (api.changed) api.changed(); } },
    }, text)));
    const api = { node: h('div', { class: 'field' }, h('span', { class: 'field-name' }, name), box), read: () => now };
    draw();
    return api;
  }

  /** 写真を選ぶボタン。選んだファイルを fn に渡す */
  function photoButton(text, many, fn) {
    const input = h('input', { type: 'file', accept: 'image/*', multiple: many, hidden: true });
    input.addEventListener('change', () => {
      const files = [...input.files];
      input.value = ''; // 同じ写真を続けて選べるように
      if (files.length) fn(files);
    });
    return [h('button', { type: 'button', class: 'btn-photo', on: { click: () => input.click() } }, text), input];
  }

  const LARGE = [1600, 1572864]; // 長い辺（px）と大きさの上限（GAS と同じ）
  const SMALL = [480, 204800];

  /**
   * 選ばれた写真を、大きい版と小さい版の JPEG（base64）に描き直す。描き直すので、撮影場所などの情報は入らない。
   * 写真として読めなければ例外
   */
  async function toJpeg(file) {
    if (!/^image\//.test(file.type) || /svg/.test(file.type)) throw new Error('type');
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const make = ([side, max]) => {
        let q = 0.85;
        for (let len = side; len >= 100;) {
          const k = Math.min(1, len / Math.max(img.naturalWidth, img.naturalHeight));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(img.naturalWidth * k));
          c.height = Math.max(1, Math.round(img.naturalHeight * k));
          const g = c.getContext('2d');
          g.fillStyle = '#fff'; // 透けた所は白にする
          g.fillRect(0, 0, c.width, c.height);
          g.drawImage(img, 0, 0, c.width, c.height);
          const d = c.toDataURL('image/jpeg', q);
          if (!d.startsWith('data:image/jpeg;base64,')) throw new Error('canvas');
          const b64 = d.slice(23);
          if (b64.length * 0.75 <= max) return b64;
          if (q > 0.6) q -= 0.1; else len = Math.round(len * 0.8);
        }
        throw new Error('size');
      };
      return { large: make(LARGE), small: make(SMALL) };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // ───── 書く：投稿 ─────

  const TEXT_MAX = 2000;
  const PHOTO_MAX = 6;

  /** f が無ければ、施設を選ぶところから。carry は、施設の登録から戻ってきたときの書きかけ */
  function openPost(f, carry) {
    let target = f || null;
    let reqId = newReqId();
    const shots = carry ? carry.shots : [];
    const text = textField('内容', carry ? carry.text : '', TEXT_MAX, { tall: true, name: 'post-text', hint: '例：○月○日 見学。2階の個室に空きあり' });
    const place = h('div', {});
    const thumbs = h('div', { class: 'shots' });
    const [pickBtn, pickInput] = photoButton('📷 写真を足す（' + PHOTO_MAX + '枚まで）', true, addShots);

    function drawPlace() {
      if (f) { place.replaceChildren(h('div', { class: 'picked' }, h('span', {}, '🏥 ' + f.name))); return; }
      if (target) {
        place.replaceChildren(h('div', { class: 'picked' }, h('span', {}, '🏥 ' + target.name), h('button', { type: 'button', class: 'btn-link', on: { click: () => { target = null; drawPlace(); } } }, '変更')));
        return;
      }
      const find = h('input', { class: 'field-box', type: 'text', placeholder: '施設名か住所で探す', autocomplete: 'off', maxlength: '100', name: 'post-find' });
      const list = h('div', { class: 'pick-list' });
      const draw = () => {
        const hit = B.filter(data.list, { keyword: find.value, type: 'all', wards: [], cares: [], costMin: null, costMax: null });
        list.replaceChildren(...hit.slice(0, 30).map((x) => h('button', { type: 'button', class: 'pick', on: { click: () => { target = x; drawPlace(); } } }, x.name, h('small', {}, x.type + '｜' + x.address))));
        if (hit.length > 30) list.append(h('div', { class: 'pick-more' }, 'ほか' + (hit.length - 30) + '件。続けて入力すると絞れます'));
        if (!hit.length) list.append(h('div', { class: 'pick-more' }, '見つかりません'), h('button', { type: 'button', class: 'pick', on: { click: toAdd } }, '＋ この施設を新しく登録する'));
        async function toAdd() {
          const keep = { text: text.el.value, shots: shots };
          const name = find.value.trim();
          await closeSheet();
          openAdd(name, keep);
        }
      };
      find.addEventListener('input', draw);
      place.replaceChildren(field('施設', find), list);
      draw();
    }

    function drawShots() {
      thumbs.replaceChildren(...shots.map((s, i) => h('div', { class: 'shot' },
        h('img', { src: 'data:image/jpeg;base64,' + s.small, alt: '足した写真' + (i + 1) }),
        h('button', { type: 'button', 'aria-label': '写真' + (i + 1) + 'を外す', on: { click: () => { shots.splice(i, 1); drawShots(); } } }, '✕'))));
      pickBtn.disabled = shots.length >= PHOTO_MAX || !!s.busy;
    }

    async function addShots(files) {
      if (s.busy) return;
      s.busy = '写真を準備しています…';
      pickBtn.disabled = true;
      drawSheetButtons();
      let bad = 0;
      let over = 0;
      for (const file of files) {
        if (shots.length >= PHOTO_MAX) { over++; continue; }
        try { shots.push(await toJpeg(file)); } catch (_) { bad++; }
      }
      s.busy = '';
      drawShots();
      drawSheetButtons();
      if (sheet === s) note([bad && '写真として読めないファイルが' + bad + '件ありました（足していません）', over && '写真は' + PHOTO_MAX + '枚までです（' + over + '枚は足していません）'].filter(Boolean).join('\n'));
    }

    async function send() {
      if (!target) { note('施設を選んでください'); return; }
      if (!text.read()) { note('内容を入力してください'); text.el.focus(); return; }
      if (text.error()) { note(text.error()); return; }
      const body = { action: 'postTimeline', reqId: reqId, facilityId: target.id, text: text.read() };
      if (shots.length) {
        body.photos = shots.map((x) => x.large);
        body.smalls = shots.map((x) => x.small);
      }
      const r = await submit(s, body);
      if (!r) return;
      if (r.again && r.same === false && (await ask('直す前の内容が、もう投稿されています。\n直した内容を、別の投稿としても送りますか？', '別の投稿として送る', '送らない'))) {
        reqId = newReqId();
        send();
        return;
      }
      await closeSheet();
      refresh(r.again ? '✅ 前に送った分が、もう投稿されています' : '✅ 投稿しました');
    }

    const s = {
      key: 'post:' + (f ? f.id : ''), title: '💬 タイムラインに投稿', okText: '投稿する', submit: send,
      dirty: () => !!text.read() || shots.length > 0,
      body: h('div', {}, place, text.node, pickBtn, pickInput, thumbs, h('p', { class: 'field-hint' }, '写真は、チラシなど公開されている資料だけにしてください。')),
    };
    drawPlace();
    drawShots();
    openSheet(s);
  }

  // ───── 書く：投稿・写真を消す ─────

  /** 消したあと。答えが来なければ、受け取り直した一覧で確かめる */
  async function afterDelete(r, gone, done) {
    if (!r) return;
    if (r.ok || r.error === 'not_found') { await refresh(done); return; }
    if (!r.lost) { toast(errText(r)); return; }
    toast('消せたかどうかを確かめています…');
    try {
      const x = await fetchData();
      if (!x.ok) { if (session) toast(errText(x)); return; }
      redraw();
      toast(gone() ? done : '消せませんでした。もう一度押してください');
    } catch (_) {
      toast('つながりません。通信の状態を確かめて、もう一度押してください');
    }
  }
  const findPost = (id) => data.list.reduce((a, f) => a || f.timeline.find((t) => t.id === id), null);

  async function deletePost(t) {
    if (sending || sheet || askDone) return;
    if (!(await ask('この投稿を消しますか？' + (t.photoIds.length ? '（写真' + t.photoIds.length + '枚も消えます）' : '') + '\n\n「' + B.shortText(t.text) + '」', '消す', 'やめる'))) return;
    toast('消しています…');
    await afterDelete(await write({ action: 'deletePost', postId: t.id }), () => !findPost(t.id), '🗑 投稿を消しました');
  }

  $('viewer-del').addEventListener('click', async () => {
    const id = viewing;
    const t = viewPost;
    if (!id || !canTouch(t) || sending || askDone) return;
    if (!(await ask('この写真を外しますか？\n（投稿の文は残ります）', '外す', 'やめる')) || viewing !== id) return;
    closeViewer();
    toast('写真を外しています…');
    await afterDelete(await write({ action: 'deletePhoto', postId: t.id, photoId: id }), () => !((findPost(t.id) || { photoIds: [] }).photoIds.includes(id)), '🗑 写真を外しました');
  });

  // ───── 書く：施設の情報（編集と登録で同じ欄を使う） ─────

  const VAC_NAME = Object.fromEntries(Object.entries(B.VACANCY).map(([name, code]) => [code, name]));
  const VAC_TEXT = { 空きあり: '✅ 空きあり', 近日空き予定: '⏳ 近日空き予定', 満床: '❌ 満床' };
  const CARE_OPTS = ['', '〇', '要相談', '×', 'その他'];

  function infoForm(f) {
    const old = f || { care: {} };
    const vac0 = VAC_NAME[old.vacancy] || '';
    // 一度入れた空床状況は、空には戻せない（GAS の決まり）
    const vacancy = choice('空床状況', (vac0 ? [] : [['', '未入力']]).concat(Object.entries(VAC_TEXT)), vac0);
    let checked = false;
    const today = h('button', { type: 'button', class: 'tag', 'aria-pressed': 'false', on: { click: () => { checked = !checked; drawToday(); } } });
    function drawToday() {
      today.textContent = checked ? '✅ 今日確認したことにします' : '🔄 今日も同じと確認した';
      today.classList.toggle('active', checked);
      today.setAttribute('aria-pressed', String(checked));
    }
    drawToday();
    const t = {
      vacancyNote: textField('空床メモ', old.vacancyNote, 500, { line: true, name: 'vacancyNote', hint: '例：○月ごろ空き予定' }),
      nyukyoFee: textField('入居時費用', old.nyukyoFee, 500, { line: true, name: 'nyukyoFee', hint: '例：敷金 20万円' }),
      costNote: textField('費用の信頼性・特記事項', old.costNote, 500, { name: 'costNote', hint: '例：○年○月 施設長に電話で確認' }),
      careOtherNote: textField('ケア体制「その他」の内容', old.careOtherNote, 500, { name: 'careOtherNote', hint: '例：酸素は夜間のみ対応' }),
    };
    const n = {
      costMin: textField('月額下限（円）', old.costMin ? String(old.costMin) : '', 20, { line: true, mode: 'numeric', name: 'costMin', hint: '例：100000' }),
      costMax: textField('月額上限（円）', old.costMax ? String(old.costMax) : '', 20, { line: true, mode: 'numeric', name: 'costMax', hint: '例：180000' }),
    };
    const care = {};
    const why = {};
    const careRows = B.CARES.map((c) => {
      const now = old.care[c] || '';
      const opts = c === '24時間看護師' ? ['', '〇', '要相談', '×', '24H常駐', '日中常駐', 'その他'] : CARE_OPTS.slice();
      if (!opts.includes(now)) opts.push(now); // 決まりにない値が入っていても、消さずに残す
      const el = h('select', { name: 'care-' + c }, opts.map((v) => h('option', { value: v }, v || '―')));
      el.value = now;
      care[c] = el;
      why[c] = h('div', { class: 'evidence' });
      return h('div', { class: 'care-edit' }, h('label', {}, B.careLabel(c), el), why[c]);
    });

    /** 前と違う項目だけを {fields} で返す。おかしな所があれば {error} */
    function read() {
      const out = {};
      if (vacancy.read() !== vac0) out.vacancy = vacancy.read();
      if (checked) out.vacancyReconfirmed = true;
      for (const k in t) {
        if (t[k].error()) return { error: t[k].error() };
        if (t[k].read() !== (old[k] || '').trim()) out[k] = t[k].read();
      }
      const yen = {};
      for (const k in n) {
        yen[k] = B.yen(n[k].read());
        if (yen[k] === null) return { error: '月額は、1,000万円までの数字で入力してください' };
        if (yen[k] !== (old[k] || '')) out[k] = yen[k];
      }
      if (yen.costMin !== '' && yen.costMax !== '' && yen.costMin > yen.costMax) return { error: '月額の下限が、上限より大きくなっています' };
      const cares = {};
      B.CARES.forEach((c) => { if (care[c].value !== (old.care[c] || '')) cares[c] = care[c].value; });
      if (Object.keys(cares).length) out.care = cares;
      return { fields: out };
    }

    /** チラシの読み取り結果を下書きとして入れる。前からあるメモは消さず、後ろに足す */
    function preset(d) {
      const add = (x, s) => { if (s) x.set(x.read() ? x.read() + '\n' + s : s); };
      if (d.nyukyoFee) t.nyukyoFee.set(d.nyukyoFee);
      if (typeof d.costMin === 'number') n.costMin.set(String(d.costMin));
      if (typeof d.costMax === 'number') n.costMax.set(String(d.costMax));
      add(t.costNote, d.costBasis && '[AI解析] ' + d.costBasis);
      add(t.careOtherNote, d.careOtherNote);
      B.CARES.forEach((c) => {
        const v = d.care && d.care[c];
        if (v && [...care[c].options].some((o) => o.value === v)) { care[c].value = v; care[c].classList.add('preset'); }
        why[c].textContent = d.evidence && d.evidence[c] ? '🤖 ' + d.evidence[c] : '';
      });
    }

    return {
      read: read, preset: preset,
      dirty: () => { const r = read(); return !!r.error || Object.keys(r.fields).length > 0; },
      nodes: [
        h('h3', { class: 'group-title' }, '🏠 空床状況'), vacancy.node, vac0 && h('div', { class: 'field' }, today), t.vacancyNote.node,
        h('h3', { class: 'group-title' }, '💰 費用'), t.nyukyoFee.node, n.costMin.node, n.costMax.node, t.costNote.node,
        h('h3', { class: 'group-title' }, '🩺 ケア体制・医療ケア'), careRows, t.careOtherNote.node].flat().filter(Boolean),
    };
  }

  function openEdit(f) {
    const form = infoForm(f);
    const [aiBtn, aiInput] = photoButton('📷 チラシから自動入力', false, analyze);

    async function analyze(files) {
      if (sending || s.busy) return;
      s.busy = 'チラシを読み取っています…';
      aiBtn.disabled = true;
      note('');
      drawSheetButtons();
      let msg = '';
      let shot = null;
      try { shot = await toJpeg(files[0]); } catch (_) { msg = '写真として読めないファイルです。別の写真で試してください'; }
      if (shot && sheet === s) {
        const r = await write({ action: 'analyzePhoto', photo: shot.large });
        if (!r) return;
        if (r.ok && r.draft) {
          form.preset(r.draft);
          const a = B.norm(r.draft.name).trim();
          const b = B.norm(f.name).trim();
          msg = (a && !a.includes(b) && !b.includes(a) ? '⚠️ チラシの施設名は「' + r.draft.name + '」です。この施設のチラシか確かめてください。\n' : '') + '読み取った内容を下書きに入れました。まだ保存していません。確かめてから保存してください。';
        } else msg = r.lost ? 'つながりません。もう一度試すか、手で入力してください' : r.error === 'server_error' ? '読み取れませんでした。少し待ってからやり直すか、手で入力してください' : errText(r);
      }
      s.busy = '';
      aiBtn.disabled = false;
      drawSheetButtons();
      if (sheet === s) note(msg);
    }

    async function send() {
      const x = form.read();
      if (x.error) { note(x.error); return; }
      if (!Object.keys(x.fields).length) { note('変わったところがありません'); return; }
      if (!(await submit(s, { action: 'updateFacility', facilityId: f.id, fields: x.fields }))) return;
      await closeSheet();
      refresh('✅ 施設情報を更新しました');
    }

    const s = {
      key: 'edit:' + f.id, title: '✏️ ' + f.name, okText: '保存する', submit: send, dirty: form.dirty,
      body: h('div', {}, aiBtn, aiInput, h('p', { class: 'field-hint' }, '写真は AI（Gemini）が読み取ります。個人の情報が写っていないチラシだけを選んでください。'), form.nodes),
    };
    openSheet(s);
  }

  // ───── 書く：施設の登録 ─────

  /** carry があれば、登録のあとで、書きかけの投稿に戻る */
  function openAdd(name0, carry) {
    const reqId = newReqId();
    const name = textField('施設名（必須）', name0, 100, { line: true, name: 'new-name' });
    const type = choice('施設類型（必須）', B.TYPES.map((x) => [x, x]), '');
    const address = textField('住所（必須）', '', 200, { line: true, name: 'new-address', hint: '例：熊本市中央区○○1-2-3' });
    const ward = h('select', { class: 'field-box', name: 'new-ward' }, h('option', { value: '' }, '―（熊本市の外・不明）'), ['中央', '東', '西', '南', '北'].map((w) => h('option', { value: w }, w + '区')));
    address.el.addEventListener('input', () => { const w = B.guessWard(address.read()); if (w) ward.value = w; });
    const tel = textField('電話番号', '', 40, { line: true, mode: 'tel', name: 'new-tel', hint: '例：096-000-0000' });
    const form = infoForm(null);

    async function send() {
      const n = name.read();
      const a = address.read();
      const t = B.telText(tel.read());
      const lack = [!n && '施設名', !type.read() && '施設類型', !a && '住所'].filter(Boolean);
      const x = form.read();
      const bad = lack.length ? lack.join('・') + 'を入力してください' : name.error() || address.error() || (t === null ? '電話番号は、数字とハイフンで20文字までにしてください' : '') || x.error;
      if (bad) { note(bad); return; }
      const like = s.unsure ? [] : B.similar(data.list, n, a, t);
      if (like.length) {
        const text = like.slice(0, 5).map((f) => '・' + f.name + '（' + f.type + '｜' + f.address + '）').join('\n') + (like.length > 5 ? '\n…ほか' + (like.length - 5) + '件' : '');
        if (!(await ask('似ている施設があります。\n\n' + text + '\n\n別の施設として登録しますか？', '登録する', '戻る')) || sheet !== s) return;
      }
      const r = await submit(s, { action: 'addFacility', reqId: reqId, name: n, type: type.read(), address: a, ward: ward.value, tel: t, fields: x.fields });
      if (!r) return;
      await closeSheet();
      const done = r.again ? (r.same === false ? '✅ 直す前の内容で、もう登録されています（' + r.facilityId + '）。詳細の画面で確かめてください' : '✅ 前に送った分が、もう登録されています（' + r.facilityId + '）') : '✅ 登録しました（' + r.facilityId + '）';
      const ok = await refresh(done);
      const f = ok && data.byId.get(r.facilityId);
      if (!f || current || sheet) return;
      openDetail(f.id);
      if (carry) openPost(f, carry);
    }

    const s = {
      key: 'add', title: '🏥 新しい施設を登録', okText: '登録する', submit: send,
      dirty: () => !!(name.read() || address.read() || tel.read() || type.read()) || form.dirty() || !!(carry && (carry.text.trim() || carry.shots.length)),
      body: h('div', {}, name.node, type.node, address.node, field('行政区（熊本市内だけ）', ward), tel.node, form.nodes),
    };
    openSheet(s);
  }

  // ───── 書く：廃止と復活 ─────

  function openStatus(f) {
    const to = f.closed ? 'active' : 'closed';
    const word = f.closed ? '復活' : '廃止';
    const reason = textField(word + 'の理由（必須）', '', 200, { name: 'reason', hint: f.closed ? '例：廃止は誤りと確認した' : '例：閉鎖を電話で確認した' });
    async function send() {
      if (!reason.read()) { note('理由を入力してください'); reason.el.focus(); return; }
      if (reason.error()) { note(reason.error()); return; }
      const r = await submit(s, { action: 'setFacilityStatus', facilityId: f.id, status: to, reason: reason.read() });
      if (!r) return;
      await closeSheet();
      refresh(r.ok ? (f.closed ? '♻️ 復活しました' : '🚫 廃止にしました') : 'もう' + word + 'になっています');
    }
    const s = {
      key: 'status:' + f.id, title: (f.closed ? '♻️ ' : '🚫 ') + f.name + 'を' + word, okText: word + (f.closed ? 'させる' : 'にする'), submit: send, dirty: () => !!reason.read(),
      body: h('div', {}, h('p', { class: 'field-hint' }, f.closed ? '一覧と地図に、また表示されます。' : '一覧と地図に出なくなります（「廃止施設」で見られます。あとで復活できます）。'), reason.node,
        h('p', { class: 'field-hint' }, '理由は「引き継ぎメモ」に残ります。だれがいつ行ったかも記録されます。')),
    };
    openSheet(s);
  }

  $('fab').addEventListener('click', () => { if ($('viewer').hidden) openPost(current); });
  $('add-facility').addEventListener('click', () => openAdd(q.keyword.trim()));

  drawFilters();
  drawSections();
  $('view-list').classList.add('active');
  window.addEventListener('load', start);
})();
