// Bridge ログインの試験（g-2）、一覧の読み込みの試験（g-4）、書き込みの試験（g-5a）
// ・表示は textContent だけを使う（HTML として入れない）
// ・通行証は変数にだけ持つ（保存しない・画面に出さない）
// ・表示名などの個人の情報は、画面にも出さない
// ・g-4：一覧は件数だけを出す。中身は画面に出さず、数えたら捨てる
// ・g-5a：書き込みの試験は、決まった内容だけを送る（入力欄はない）。対象は「試験施設」と「試験投稿」だけ。
//         画面には ID と結果だけを出す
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
    has_photos: '写真つきの投稿は、まだ消せません（g-5b）',
    no_change: 'すでにその状態です',
    unknown_action: 'サーバーがこの操作を知りません',
  };

  // g-5a の試験で送る決まった内容（試験用の写しにだけ書く）
  const TEST = {
    facilityName: '【試験】Bridge試験施設',
    facility: { name: '【試験】Bridge試験施設', type: '住宅型', address: '試験用（実在しない住所）' },
    postText: '【試験】Bridge g-5a の試験投稿です（消してかまいません）',
    reason: '【試験】g-5a の確かめ',
  };
  let role = null;
  let testFid = null;   // 試験施設の ID（一覧から探すか、追加したときに覚える）
  let testPid = null;   // 自分の最後の試験投稿の ID
  let vacancyFlip = false;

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
    if (!session) return;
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
        refreshTestButtons();
        show('tState', '試験施設：' + (testFid || 'まだない') + '／自分の試験投稿：' + (testPid || 'ない'));
      } else {
        show('bootResult', '読み込めません：' + errText(res));
      }
    } catch (_) {
      show('bootResult', 'つながりません');
    }
  });

  // ───── g-5a：決まった内容の書き込み試験 ─────
  function refreshTestButtons() {
    ['tPost', 'tUpd', 'tClose', 'tOpen'].forEach((id) => { $(id).disabled = !testFid; });
    $('tDel').disabled = !testPid;
  }

  async function runTest(label, body, after) {
    if (!session) return;
    show('tResult', label + '：送っています…');
    try {
      const res = await callGas(Object.assign({ session: session }, body));
      if (res && res.ok) {
        const id = res.postId || res.facilityId || '';
        show('tResult', label + '：成功' + (id ? '（' + id + '）' : '') + (typeof res.changed === 'number' ? '・変わった項目 ' + res.changed : ''));
        if (after) after(res);
      } else {
        show('tResult', label + '：断られました（' + errText(res) + '）');
      }
    } catch (_) {
      show('tResult', label + '：つながりません');
    }
    refreshTestButtons();
    show('tState', '試験施設：' + (testFid || 'まだない') + '／自分の試験投稿：' + (testPid || 'ない'));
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

  window.addEventListener('load', start);
})();
