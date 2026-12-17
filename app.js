// Bridge ログインの試験（g-2）と、一覧の読み込みの試験（g-4）
// ・表示は textContent だけを使う（HTML として入れない）
// ・通行証は変数にだけ持つ（保存しない・画面に出さない）
// ・表示名などの個人の情報は、画面にも出さない
// ・g-4：一覧は件数だけを出す。中身は画面に出さず、数えたら捨てる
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
  };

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
      $('check').disabled = false;
      $('boot').disabled = false;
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
        show('bootResult', '施設 ' + f + '件・投稿 ' + tl + '件（うち自分の投稿 ' + mine + '件）・' + sec + '秒');
      } else {
        show('bootResult', '読み込めません：' + errText(res));
      }
    } catch (_) {
      show('bootResult', 'つながりません');
    }
  });

  window.addEventListener('load', start);
})();
