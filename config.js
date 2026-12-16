// Bridge の設定：公開されて困らない値だけを置く（鍵・合言葉・職員名・データは置かない）
'use strict';
window.BRIDGE_CONFIG = Object.freeze({
  // WOFF アプリの ID（ページに書く前提の値）
  woffId: '4MdBbYPoqg73mf8PmdXWbQ',
  // 試験用 GAS の接続先（g-2 の試験用。本番のものではない）
  gasUrl: 'https://script.google.com/macros/s/AKfycbwpbFlX7il85MwlU_wqMf_rq6P2swhZ_JZ56XltvqEGFkbHMf0j4TE1aMSzOJfEDCjxlA/exec', // scan-allow: 試験用GASのアドレス（g-2）
  // 外部ブラウザでのログインに使う権限（アプリで選んだ user.read だけ。openid は外部ブラウザで使えなかったため外した）
  scope: 'user.read',
  redirectUri: 'https://modskeimoukinrui-cloud.github.io/bridge-app/',
});
