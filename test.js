// Bridge ログインの試験（g-2）、一覧の読み込みの試験（g-4）、書き込みの試験（g-5a）、写真と解析の試験（g-5b）、写真の表示の試験（g-6）
// ・表示は textContent だけを使う（HTML として入れない）
// ・通行証は変数にだけ持つ（保存しない・画面に出さない）
// ・表示名などの個人の情報は、画面にも出さない
// ・g-4：一覧は件数だけを出す。中身は画面に出さず、数えたら捨てる
// ・g-5a：書き込みの試験は、決まった内容だけを送る（入力欄はない）。対象は「試験施設」と「試験投稿」だけ。
//         画面には ID と結果だけを出す
// ・g-5b：写真の試験は、このページで描いた「試験」の画像だけを送る（写真を選ぶ欄はない）。
//         解析の試験は、このページで描いた架空のチラシだけを送り、読み取りの答え合わせを出す
// ・g-6：写真は大きい版（長辺1600）と小さい版（480）を作って送る。表示は GAS から受け取った中身だけで行い、
//        ドライブの URL は使わない。受け取った写真はメモリにだけ置き、投稿を消したら画面からも消す
'use strict';
(function () {
  const C = window.BRIDGE_CONFIG;
  const $ = (id) => document.getElementById(id);
  const show = (id, text) => { $(id).textContent = text; };
  let session = null;

  const STATUS_TEXT = {
    allowed: '許可（ログインできました）',
    pending: '登録待ち（管理者の許可を待っています）',
    stopped: '停止（使えません。管理者に連絡してください）',
  };
  const ERROR_TEXT = {
    unauthorized: '本人を確かめられませんでした',
    rate_limited: '回数が多すぎます。少し待ってからやり直してください',
    not_configured: 'サーバーの設定が終わっていません',
    bad_request: '送った内容の形が正しくありません',
    expired: '通行証の期限が切れました',
    forbidden: '許可されていません',
    server_error: 'サーバーで問題が起きました',
    not_found: '見つかりません',
    photo_outside: '試験用の写真フォルダの外の写真なので、触りません',
    no_change: 'すでにその状態です',
    unknown_action: 'サーバーがこの操作を知りません',
  };

  // g-5a の試験で送る決まった内容（試験用の写しにだけ書く）
  const TEST = {
    facilityName: '【試験】Bridge試験施設',
    facility: { name: '【試験】Bridge試験施設', type: '住宅型', address: '試験用（実在しない住所）' },
    postText: '【試験】Bridge g-5a の試験投稿です（消してかまいません）',
    reason: '【試験】g-5a の確かめ',
    photoText: '【試験】Bridge g-5b の写真つき試験投稿です（消してかまいません）',
  };
  let role = null;
  let testFid = null;   // 試験施設の ID（一覧から探すか、追加したときに覚える）
  let testPid = null;   // 自分の最後の試験投稿の ID
  let vacancyFlip = false;
  let photoPid = null;  // 自分の最後の写真つき試験投稿の ID
  let photoIds = [];    // その投稿の写真の ID（画面には枚数だけを出す）

  // CSP で止められたものがあれば、どの種類のどこか（ホスト名だけ）を出す
  document.addEventListener('securitypolicyviolation', (e) => {
    let host = '';
    try { host = new URL(e.blockedURI).host; } catch (_) { host = String(e.blockedURI || '').slice(0, 20); }
    if (host === 'torimochi.line-apps.com') return; // SDK の利用統計の画像（止めたままでよい）
    show('csp', '読み込みが止められました：' + e.effectiveDirective + ' ' + host);
  });

  // SDK のエラーを、トークンなどを含まない短い形で出す（コードと、説明の先頭だけ）
  function errInfo(e) {
    const code = (e && e.code) || 'error';
    let msg = String((e && e.message) || '').replace(/[A-Za-z0-9_\-.]{24,}/g, '…').slice(0, 80);
    return msg ? code + '：' + msg : code;
  }
  // woff.login は失敗を投げずに終わることがあるので、拾えなかった失敗もここで出す
  window.addEventListener('unhandledrejection', (ev) => {
    show('step', '止まりました（' + errInfo(ev.reason) + '）');
    $('login').disabled = false;
  });

  function fmtTime(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  async function callGas(body) {
    const r = await fetch(C.gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    if (!r.ok) throw new Error('http ' + r.status);
    return r.json();
  }

  function errText(res) {
    if (res && res.status && STATUS_TEXT[res.status]) return STATUS_TEXT[res.status];
    return (res && ERROR_TEXT[res.error]) || 'うまくいきませんでした';
  }

  async function start() {
    show('step', 'LINE WORKS につないでいます…');
    try {
      await woff.init({ woffId: C.woffId, scope: C.scope });
    } catch (e) {
      const code = (e && e.code) || 'error';
      if (code === 'UNAUTHORIZED') {
        // 外部ブラウザで LINE WORKS にログインしていないとき（公式資料：ログインができない場合）。
        // 自動では移らず、ボタンで移る（ログイン画面との行き来が繰り返されないように）。
        show('step', 'LINE WORKS へのログインが必要です。下のボタンを押してください（' + errInfo(e) + '）');
        $('login').hidden = false;
        return;
      }
      show('step', '初期化に失敗しました（' + errInfo(e) + '）');
      return;
    }
    const inClient = woff.isInClient();
    show('env', inClient ? 'LINE WORKS アプリの中' : 'ブラウザ（パソコンなど）');

    if (!inClient && !woff.isLoggedIn()) {
      show('step', 'LINE WORKS のログイン画面に移ります…');
      woff.login({ scope: C.scope, redirectUri: C.redirectUri });
      return;
    }

    // 初期化が終わったら、アドレス欄に残るトークンなどの情報を消す
    try { history.replaceState(null, '', location.pathname); } catch (_) { /* そのまま */ }

    const token = woff.getAccessToken();
    if (!token) {
      show('step', 'LINE WORKS のトークンを受け取れませんでした');
      return;
    }

    show('step', '本人を確かめています…');
    let res;
    try {
      res = await callGas({ action: 'login', lwToken: token });
    } catch (_) {
      show('step', 'つながりません。通信の状態を確かめてください');
      return;
    }
    if (res && res.ok && typeof res.session === 'string') {
      session = res.session;
      show('result', STATUS_TEXT.allowed);
      show('expires', fmtTime(res.expiresAt));
      show('role', res.role === 'admin' ? '管理者' : '一般');
      show('step', '終わりました');
      role = res.role;
      $('check').disabled = false;
      $('boot').disabled = false;
      $('tAdd').disabled = false;
      $('tGem').disabled = false;
      $('tFake').disabled = false;
      $('tOld').disabled = res.role !== 'user'; // 管理者が押すと本当に消えてしまうので、一般の役割のときだけ使える
    } else {
      show('result', errText(res));
      show('step', '終わりました');
    }
  }

  $('login').addEventListener('click', () => {
    $('login').disabled = true;
    show('step', 'LINE WORKS のログイン画面に移ります…');
    try {
      woff.login({ scope: C.scope, redirectUri: C.redirectUri });
    } catch (e) {
      show('step', 'ログイン画面に移れませんでした（' + errInfo(e) + '）');
      $('login').disabled = false;
    }
  });

  $('check').addEventListener('click', async () => {
    if (!session) return;
    show('checkResult', '確かめています…');
    try {
      const res = await callGas({ action: 'session', session: session });
      if (res && res.ok) {
        show('checkResult', '有効です（期限 ' + fmtTime(res.expiresAt) + '）');
      } else {
        show('checkResult', '無効です：' + errText(res));
      }
    } catch (_) {
      show('checkResult', 'つながりません');
    }
  });

  $('boot').addEventListener('click', async () => {
    if (!session || !lock()) return;
    show('bootResult', '読み込んでいます…');
    const t0 = performance.now();
    try {
      const res = await callGas({ action: 'bootstrap', session: session });
      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      if (res && res.ok && Array.isArray(res.facilities) && Array.isArray(res.timeline)) {
        const f = res.facilities.length;
        const tl = res.timeline.length;
        const mine = res.timeline.filter((x) => x && x.mine === true).length;
        const kinds = {};
        res.timeline.forEach((x) => { kinds[x.kind] = (kinds[x.kind] || 0) + 1; });
        const kindText = Object.keys(kinds).map((k) => k + ' ' + kinds[k]).join('・');
        show('bootResult', '施設 ' + f + '件・投稿 ' + tl + '件（' + kindText + '／うち自分の投稿 ' + mine + '件）・' + sec + '秒');
        // 試験施設と、自分の最後の試験投稿を探す（ID だけを覚える）
        const tf = res.facilities.filter((x) => x && x.name === TEST.facilityName).slice(-1)[0];
        testFid = tf ? tf.id : testFid;
        const tp = res.timeline.filter((x) => x && x.mine === true && x.text === TEST.postText).slice(-1)[0];
        testPid = tp ? tp.postId : null;
        pickPhotoPost(res);
        showState();
      } else {
        show('bootResult', '読み込めません：' + errText(res));
      }
    } catch (_) {
      show('bootResult', 'つながりません');
    }
    unlock();
  });

  // ───── g-5a：決まった内容の書き込み試験 ─────
  function refreshTestButtons() {
    ['tPost', 'tUpd', 'tClose', 'tOpen', 'tPhoto', 'tPng'].forEach((id) => { $(id).disabled = !testFid; });
    $('tDel').disabled = !testPid;
    $('tPhotoOne').disabled = !(photoPid && photoIds.length);
    $('tPhotoDel').disabled = !photoPid;
    $('tSmall').disabled = !(photoPid && photoIds.length);
    $('tLarge').disabled = !(photoPid && photoIds.length);
  }

  function showState() {
    show('tState', '試験施設：' + (testFid || 'まだない') + '／自分の試験投稿：' + (testPid || 'ない'));
    show('pState', '写真つきの試験投稿：' + (photoPid ? photoPid + '（写真 ' + photoIds.length + '枚）' : 'ない'));
  }

  // 一覧から、自分の写真つき試験投稿を探す（ID と写真の ID だけを覚える）
  function pickPhotoPost(res) {
    const p = res.timeline.filter((x) => x && x.mine === true && x.text === TEST.photoText).slice(-1)[0];
    photoPid = p ? p.postId : null;
    photoIds = p && Array.isArray(p.photoIds) ? p.photoIds.slice() : [];
  }

  // 送っている間は、ほかの操作を受けない（二度押しで同じ投稿が2つできないように）
  let busy = false;
  const LOCK_IDS = ['boot', 'tAdd', 'tPost', 'tDel', 'tUpd', 'tClose', 'tOpen', 'tOld', 'tPhoto', 'tSmall', 'tLarge', 'tFake', 'tPhotoOne', 'tPhotoDel', 'tPng', 'tGem'];
  function lock() {
    if (busy) return false;
    busy = true;
    LOCK_IDS.forEach((id) => { $(id).disabled = true; });
    return true;
  }
  function unlock() {
    busy = false;
    ['boot', 'tAdd', 'tFake', 'tGem'].forEach((id) => { $(id).disabled = false; });
    $('tOld').disabled = role !== 'user';
    refreshTestButtons();
  }

  async function runTest(label, body, after, out) {
    if (!session || !lock()) return;
    out = out || 'tResult';
    show(out, label + '：送っています…');
    try {
      const res = await callGas(Object.assign({ session: session }, body));
      if (res && res.ok) {
        const id = res.postId || res.facilityId || '';
        show(out, label + '：成功' + (id ? '（' + id + '）' : '') + (typeof res.changed === 'number' ? '・変わった項目 ' + res.changed : '')
          + (res.photoCount ? '・写真 ' + res.photoCount + '枚' : '') + (typeof res.remaining === 'number' ? '・残りの写真 ' + res.remaining + '枚' : ''));
        if (after) await after(res);
      } else {
        show(out, label + '：断られました（' + errText(res) + '）');
      }
    } catch (_) {
      show(out, label + '：つながりません');
    }
    unlock();
    showState();
  }

  $('tAdd').addEventListener('click', () => runTest('試験施設の追加', Object.assign({ action: 'addFacility' }, TEST.facility), (r) => { testFid = r.facilityId; }));
  $('tPost').addEventListener('click', () => runTest('試験投稿（' + testFid + '）', { action: 'postTimeline', facilityId: testFid, text: TEST.postText }, (r) => { testPid = r.postId; }));
  $('tDel').addEventListener('click', () => runTest('試験投稿の削除', { action: 'deletePost', postId: testPid }, () => { testPid = null; }));
  $('tUpd').addEventListener('click', () => {
    vacancyFlip = !vacancyFlip;
    runTest('試験施設の空床の更新（' + (vacancyFlip ? '満床' : '空きあり') + '）', { action: 'updateFacility', facilityId: testFid, fields: { vacancy: vacancyFlip ? '満床' : '空きあり' } });
  });
  $('tClose').addEventListener('click', () => runTest('試験施設の廃止', { action: 'setFacilityStatus', facilityId: testFid, status: 'closed', reason: TEST.reason }));
  $('tOpen').addEventListener('click', () => runTest('試験施設の復活', { action: 'setFacilityStatus', facilityId: testFid, status: 'active', reason: TEST.reason }));
  // 一般の役割で、以前の投稿（投稿者userId なし）を消そうとする → 断られるはず
  $('tOld').addEventListener('click', () => runTest('以前の投稿 P00001 の削除（断られるはず）', { action: 'deletePost', postId: 'P00001' }));

  // ───── g-5b：写真と解析の試験（画像はこのページで描いたものだけ） ─────
  function draw(w, h, paint, type) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    paint(g, w, h);
    return c.toDataURL(type || 'image/jpeg', 0.85);
  }

  // w が 1600 なら大きい版、480 なら小さい版（同じ絵を大きさだけ変えて描く）
  function grayImage(label, w0, type) {
    return draw(w0, w0 * 3 / 4, (g, w, h) => {
      g.fillStyle = '#8c959f';
      g.fillRect(0, 0, w, h);
      g.fillStyle = '#ffffff';
      g.font = 'bold ' + Math.round(w * 0.12) + 'px sans-serif';
      g.textAlign = 'center';
      g.fillText(label, w / 2, h / 2);
    }, type);
  }

  // 架空のチラシ。答えは EXPECT（「スタッフの常駐」だけでは看護師の常駐にしない、という決まりも確かめる）
  const FLYER = ['見本ホームさくら（架空の施設）', '月額 100,000円〜120,000円', '入居時費用 50,000円',
    '看取り：対応可', 'インスリン：要相談', '透析：対応不可', '介護スタッフが24時間常駐'];
  const EXPECT = [
    ['月額下限', (d) => d.costMin, 100000],
    ['月額上限', (d) => d.costMax, 120000],
    ['看取り', (d) => d.care['看取り'], '〇'],
    ['インスリン', (d) => d.care['インスリン'], '要相談'],
    ['透析', (d) => d.care['透析'], '×'],
    ['24時間看護師', (d) => d.care['24時間看護師'], 'その他'],
    ['胃瘻（記載なし）', (d) => d.care['胃瘻'], ''],
  ];

  function flyerImage() {
    return draw(1000, 900, (g, w, h) => {
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, w, h);
      g.fillStyle = '#1f2328';
      FLYER.forEach((line, i) => {
        g.font = (i === 0 ? 'bold 52px' : '44px') + ' sans-serif';
        g.fillText(line, 60, 110 + i * 112);
      });
    });
  }

  $('tPhoto').addEventListener('click', () => runTest('写真つきの試験投稿',
    { action: 'postTimeline', facilityId: testFid, text: TEST.photoText, photos: ['試験 1', '試験 2'].map((x) => grayImage(x, 1600)), smalls: ['試験 1', '試験 2'].map((x) => grayImage(x, 480)) },
    async (r) => {
      photoPid = r.postId;
      photoIds = [];
      // 写真の ID は一覧から受け取る（届いた一覧は、探したら捨てる）
      const res = await callGas({ action: 'bootstrap', session: session });
      if (res && res.ok && Array.isArray(res.timeline)) pickPhotoPost(res);
    }, 'pResult'));
  $('tPhotoOne').addEventListener('click', () => {
    const id = photoIds[0];
    runTest('写真を1枚だけ外す', { action: 'deletePhoto', postId: photoPid, photoId: id },
      () => { photoIds = photoIds.filter((x) => x !== id); clearPhotos(); }, 'pResult');
  });
  $('tPhotoDel').addEventListener('click', () => runTest('写真つきの試験投稿の削除', { action: 'deletePost', postId: photoPid },
    () => { photoPid = null; photoIds = []; clearPhotos(); }, 'pResult'));
  $('tPng').addEventListener('click', () => runTest('JPEG でない画像の投稿（断られるはず）',
    { action: 'postTimeline', facilityId: testFid, text: TEST.photoText, photos: [grayImage('試験', 480, 'image/png')], smalls: [grayImage('試験', 480)] }, null, 'pResult'));

  // ───── g-6：写真の表示（GAS から受け取った中身だけで出す） ─────
  let shownUrls = [];

  function clearPhotos() {
    $('photos').replaceChildren();
    shownUrls.forEach((u) => URL.revokeObjectURL(u));
    shownUrls = [];
  }

  function addPhoto(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    shownUrls.push(url);
    const img = document.createElement('img');
    img.alt = '試験の写真';
    img.src = url;
    $('photos').appendChild(img);
    return img.decode().then(() => img.naturalWidth + '×' + img.naturalHeight + '・' + Math.round(bytes.length / 1024) + 'KB');
  }

  async function showPhotos(label, ids, size) {
    if (!session || !lock()) return;
    clearPhotos();
    show('vResult', label + '：受け取っています…');
    const t0 = performance.now();
    try {
      const res = await callGas({ action: 'getPhotos', session: session, ids: ids, size: size });
      if (!res || !res.ok || !Array.isArray(res.photos)) {
        show('vResult', label + '：断られました（' + errText(res) + '）');
        unlock();
        return;
      }
      const got = res.photos.filter((p) => p && typeof p.data === 'string');
      const info = await Promise.all(got.map((p) => addPhoto(p.data)));
      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      show('vResult', label + '：' + ids.length + '枚のうち ' + got.length + '枚を受け取りました・' + sec + '秒'
        + (info.length ? '（' + info.join('、') + '）' : '（見つかりません）'));
    } catch (_) {
      show('vResult', label + '：つながらないか、表示できません');
    }
    unlock();
  }

  $('tSmall').addEventListener('click', () => showPhotos('小さい版', photoIds.slice(0, 6), 'small'));
  $('tLarge').addEventListener('click', () => showPhotos('大きい版', photoIds.slice(0, 1), 'large'));
  // 投稿に無い、でたらめな ID → 1枚も渡されないはず
  $('tFake').addEventListener('click', () => showPhotos('投稿に無い写真', ['A'.repeat(33)], 'small'));

  $('tGem').addEventListener('click', async () => {
    if (!session || !lock()) return;
    show('gResult', '架空のチラシを読み取っています…');
    const t0 = performance.now();
    try {
      const res = await callGas({ action: 'analyzePhoto', session: session, photo: flyerImage() });
      const sec = ((performance.now() - t0) / 1000).toFixed(1);
      if (res && res.ok && res.draft && res.draft.care) {
        const bad = EXPECT.filter((x) => x[1](res.draft) !== x[2]);
        show('gResult', '解析：成功・' + EXPECT.length + '項目のうち ' + (EXPECT.length - bad.length) + '項目が正しい・' + sec + '秒'
          + (bad.length ? '（違う項目：' + bad.map((x) => x[0] + '＝' + (x[1](res.draft) || '空')).join('、') + '）' : ''));
      } else {
        show('gResult', '解析：断られました（' + errText(res) + '）');
      }
    } catch (_) {
      show('gResult', '解析：つながりません');
    }
    unlock();
  });

  window.addEventListener('load', start);
})();
