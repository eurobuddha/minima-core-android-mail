/*
 * mailaddr.js: the six-word Mail address, a port of Pandamonium main/mailaddress.js (wire-compatible with Android
 * MailAddress / MailBeacon v1) onto the Rhino-safe primitives (AX.sodium.sha256Bytes, AX.hex) instead of Node's
 * crypto and Buffer. Words come from lib/words.js (the donor's list, proven equal by scripts/parity.cjs).
 *
 *   phrase(key) = the first 66 bits of SHA-256("minima-mail-address-v1\0" || key bytes), as six 11-bit word indexes.
 *
 * ES5 and callback style: the service loads this file.
 */
(function (g) {
  'use strict';
  var MM = g.MM = g.MM || {};
  var AX = g.AX, H = AX.hex, S = AX.sodium;
  var WORDS = MM.WORDS;
  if (!WORDS || WORDS.length !== 2048) throw new Error('Invalid Mail dictionary');
  var DICT = {};
  for (var i = 0; i < WORDS.length; i++) DICT[WORDS[i]] = true;
  var ADDRESS = '0x4D41494C4144445231';

  function isKey(key) { return typeof key === 'string' && /^0x[0-9a-fA-F]{128}$/.test(key); }
  function tagged(domain, key) {
    if (!isKey(key)) throw new Error('Invalid Mail key');
    return H.concat(H.utf8(domain + '\u0000'), H.from(key));
  }
  function phrase(key) {
    var d = S.sha256Bytes(tagged('minima-mail-address-v1', key)), out = [];
    for (var start = 0; start < 66; start += 11) {
      var index = 0;
      for (var bit = start; bit < start + 11; bit++) index = index * 2 + ((d[bit >> 3] >> (7 - bit % 8)) & 1);
      out.push(WORDS[index]);
    }
    return out.join('-');
  }
  function display(key) {
    if (typeof key === 'string' && /^[a-fA-F0-9]{128}$/.test(key)) key = '0x' + key;
    return isKey(key) ? phrase(key) : key;
  }
  function normalize(input) {
    if (typeof input !== 'string' || input.length > 100) return null;
    var parts = input.trim().toLowerCase().split(/[\s-]+/);
    if (parts.length !== 6) return null;
    for (var i = 0; i < parts.length; i++) if (!DICT[parts[i]]) return null;
    return parts.join('-');
  }
  function link(key) { return 'minimamail://contact/' + phrase(key) + '?id=' + key.toLowerCase(); }
  function direct(input) {
    if (typeof input !== 'string' || input.length > 400) return null;
    var m = /^(?:([^\n]+)\n)?(minimamail:\/\/contact\/([a-z]+(?:-[a-z]+){5})\?id=(0x[0-9a-f]{128}))$/.exec(input.trim());
    if (!m || (m[1] && normalize(m[1]) !== m[3]) || link(m[4]) !== m[2]) return null;
    return m[4];
  }
  /** The beacon's state tag: the six words as ASCII, upper-case hex. */
  function tag(address) { return '0x' + H.to(H.utf8(address)).toUpperCase(); }

  /** This identity's signed public card: Ed25519 over "minima-mail-card-v1\0" || key (deterministic, so the desktop's
   *  and the phone's card for the same key are the same bytes). id: an AX.identity object. */
  function card(id) {
    var key = id.publicId().toLowerCase();
    return { key: key, sig: H.to(S.signDetached(tagged('minima-mail-card-v1', key), id.signSk)), phrase: phrase(key) };
  }
  function verify(key, sig, address) {
    if (!isKey(key) || typeof sig !== 'string' || !/^[0-9a-fA-F]{128}$/.test(sig) || phrase(key) !== address) return false;
    try { return !!S.signVerify(H.from(sig), tagged('minima-mail-card-v1', key), H.from(key).slice(32, 64)); } catch (e) { return false; }
  }
  /**
   * The signed card for six words, or null (main/mailaddress.js find). cmd(command, cb(reply)); depth 1000 or 1500
   * BLOCKS. info (optional) receives { first }: the oldest beacon's block, 0 = not known. cb(err, card | null).
   */
  function find(cmd, address, depth, info, cb) {
    if (!address || normalize(address) !== address || (depth !== 1000 && depth !== 1500)) return cb(new Error('Invalid Mail address'));
    var t = tag(address);
    cmd('coins address:' + ADDRESS + ' tokenid:0x00 state:' + t + ' simplestate:true order:desc depth:' + depth, function (reply) {
      if (!reply || reply.status !== true || !reply.response || reply.response.length === undefined) return cb(new Error('Could not read Mail address beacons.'));
      var found = null, oldest = 0, list = reply.response;
      for (var i = 0; i < list.length; i++) {
        var coin = list[i], state = coin && coin.state;
        if (!state || String(coin.address).toUpperCase() !== ADDRESS.toUpperCase() || String(coin.tokenid).toLowerCase() !== '0x00' ||
            String(state[0]).toUpperCase() !== t.toUpperCase() || typeof state[2] !== 'string' || !/^0x/i.test(state[2])) continue;
        var sig = state[2].substring(2), key = state[1];
        if (!verify(key, sig, address)) continue;
        if (found && found.key !== key.toLowerCase()) return cb(new Error('Multiple keys match. Ask for a contact link.'));
        var made = Number(coin.created) || 0, block = Math.max((found && found.block) || 0, made);
        var first = made > 0 ? Math.min(oldest || made, made) : oldest;
        found = { key: key.toLowerCase(), sig: sig.toLowerCase(), phrase: address };
        if (block > 0 && block === Math.floor(block)) found.block = block;
        oldest = first;
      }
      if (info) info.first = found && oldest === Math.floor(oldest) ? oldest : 0;
      cb(null, found);
    });
  }

  MM.addr = { WORDS: WORDS, ADDRESS: ADDRESS, isKey: isKey, phrase: phrase, display: display, normalize: normalize, link: link, direct: direct, tag: tag,
    tagged: tagged, card: card, verify: verify, find: find };
})(typeof globalThis !== 'undefined' ? globalThis : this);
