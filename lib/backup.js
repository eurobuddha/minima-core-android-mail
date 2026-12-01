/*
 * backup.js (page only): the passphrase-encrypted backup container shared with the Android app and the desktop
 * (com.eurobuddha.comms.BackupCrypto / Pandamonium main/mailbackup.js), on WebCrypto:
 *   PBKDF2-HMAC-SHA256, 120 000 iterations, 256-bit key -> AES-256-GCM with a 128-bit tag; a random 16-byte salt and
 *   12-byte IV per backup; { "v": 1, "salt": hex, "iv": hex, "ct": hex } where ct = ciphertext || tag (Java's layout,
 *   which is also what WebCrypto returns).
 * Passphrases must be ASCII: Android's PBEKeySpec takes one byte per character, so anything else would not restore there.
 * The file holds the PRIVATE keys; the passphrase is the only protection.
 */
(function (g) {
  'use strict';
  var MM = g.MM = g.MM || {};
  var ITER = 120000;

  function hex(buf) { var u = new Uint8Array(buf), s = ''; for (var i = 0; i < u.length; i++) s += (u[i] < 16 ? '0' : '') + u[i].toString(16); return s; }
  function unhex(h) {
    h = String(h || '');
    if (h.length % 2 || /[^0-9a-fA-F]/.test(h)) throw new Error('Not a Minima Mail backup.');
    var u = new Uint8Array(h.length / 2);
    for (var i = 0; i < u.length; i++) u[i] = parseInt(h.substr(i * 2, 2), 16);
    return u;
  }
  function asciiOnly(pass) {
    if (!/^[\x20-\x7e]+$/.test(String(pass))) throw new Error('Use an ASCII passphrase (letters, digits, punctuation) so it restores on every device.');
  }
  function key(subtle, pass, salt) {
    return subtle.importKey('raw', new TextEncoder().encode(String(pass)), 'PBKDF2', false, ['deriveKey']).then(function (base) {
      return subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: ITER, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    });
  }
  /** text -> the container JSON string. */
  function encrypt(pass, text) {
    asciiOnly(pass);
    var c = g.crypto, salt = c.getRandomValues(new Uint8Array(16)), iv = c.getRandomValues(new Uint8Array(12));
    return key(c.subtle, pass, salt).then(function (k) {
      return c.subtle.encrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, k, new TextEncoder().encode(text));
    }).then(function (ct) { return JSON.stringify({ v: 1, salt: hex(salt), iv: hex(iv), ct: hex(ct) }); });
  }
  /** the container JSON string -> text. A wrong passphrase or a tampered file fails (GCM tag). */
  function decrypt(pass, json) {
    asciiOnly(pass);
    var o;
    try { o = JSON.parse(json); } catch (e) { return Promise.reject(new Error('Not a Minima Mail backup.')); }
    if (!o || o.v !== 1 || !o.salt || !o.iv || !o.ct) return Promise.reject(new Error('Not a Minima Mail backup.'));
    var c = g.crypto, salt, iv, ct;
    try { salt = unhex(o.salt); iv = unhex(o.iv); ct = unhex(o.ct); } catch (e) { return Promise.reject(e); }
    if (ct.length < 16) return Promise.reject(new Error('Not a Minima Mail backup.'));
    return key(c.subtle, pass, salt).then(function (k) { return c.subtle.decrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, k, ct); })
      .then(function (pt) { return new TextDecoder().decode(pt); }, function () { throw new Error('Wrong passphrase, or the file is damaged.'); });
  }
  MM.backup = { encrypt: encrypt, decrypt: decrypt };
})(typeof window !== 'undefined' ? window : globalThis);
