/* ============================================================================
 * 28-mp-obfuscate.js —— 手动复制/粘贴的邀请码与应答码轻量混淆层。
 *
 * 只改手动文本通道：对 SDP 做 RC4-drop1024 流混淆 + Base64URL，前缀 XBAOSM1。
 * 密钥固定在客户端里，因此它明确不是保密加密，只能减少“直接复制到公开群后
 * 被一眼读出 IP / 证书指纹”的暴露；二维码通道继续发送原始 SDP，扫描端仍可
 * 识别原有的 v=0 明文，旧邀请码/旧二维码也继续兼容。
 * ========================================================================== */
(function (AC) {
  'use strict';
  var PREFIX = 'XBAOSM1.';
  var KEY = [0x58,0x42,0x41,0x4f,0x53,0x2d,0x4d,0x50,0x2d,0x43,0x4f,0x41,0x53,0x54,0x2d,0x31]; // XBAOS-MP-COAST-1，仅用于混淆

  function utf8Bytes(str) {
    if (window.TextEncoder) return new TextEncoder().encode(String(str));
    var s = unescape(encodeURIComponent(String(str))), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
    return out;
  }
  function utf8Text(bytes) {
    if (window.TextDecoder) return new TextDecoder().decode(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return decodeURIComponent(escape(s));
  }
  function b64url(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  function unb64url(str) {
    var s = String(str).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s), out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function randomNonce() {
    var a = new Uint8Array(8);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(a);
    else for (var i = 0; i < 8; i++) a[i] = Math.floor(Math.random() * 256);
    return a;
  }
  function transform(nonce, data, drop) {
    var K = KEY.concat(Array.prototype.slice.call(nonce));
    var S = new Uint8Array(256), i, j = 0, t;
    for (i = 0; i < 256; i++) S[i] = i;
    for (i = 0; i < 256; i++) { j = (j + S[i] + K[i % K.length]) & 255; t = S[i]; S[i] = S[j]; S[j] = t; }
    i = 0; j = 0;
    for (var d = 0; d < drop; d++) { i = (i + 1) & 255; j = (j + S[i]) & 255; t = S[i]; S[i] = S[j]; S[j] = t; }
    var out = new Uint8Array(data.length);
    for (var k = 0; k < data.length; k++) {
      i = (i + 1) & 255; j = (j + S[i]) & 255; t = S[i]; S[i] = S[j]; S[j] = t;
      out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
    }
    return out;
  }
  function encode(text) {
    text = String(text == null ? '' : text);
    if (!text) return '';
    var nonce = randomNonce();
    var ct = transform(nonce, utf8Bytes(text), 1024);
    return PREFIX + b64url(nonce) + '.' + b64url(ct);
  }
  function decode(text) {
    text = String(text == null ? '' : text).trim();
    if (text.indexOf(PREFIX) !== 0) return text;   /* QR 的原始 SDP、旧的明文码继续兼容 */
    try {
      var rest = text.slice(PREFIX.length), dot = rest.indexOf('.');
      if (dot < 0) return text;
      var nonce = unb64url(rest.slice(0, dot)), ct = unb64url(rest.slice(dot + 1));
      return utf8Text(transform(nonce, ct, 1024));
    } catch (e) { return text; }
  }
  function isObfuscated(text) { return String(text || '').trim().indexOf(PREFIX) === 0; }
  AC.MPCode = { encode: encode, decode: decode, isObfuscated: isObfuscated, prefix: PREFIX };
})(window.AC = window.AC || {});
