/*
 * h2_driver.js: lib/mailstore.js against REAL H2 (the node's own engine, MODE=MySQL, in memory), with results shaped as
 * org/minima/utils/SqlDB.executeGenericSQL shapes them (column names as JDBC reports them, values via toString, a Clob
 * read whole, NULL omitted). Proves the store's exact statements and its reading of upper-case column names on the H2
 * versions the nodes ship: 2.1.214 (Minima) and 2.4.240 (minima-core). Rhino shell + the H2 jar on the classpath.
 */
load('vendor/atomix/rhino_shim.js'); load('vendor/atomix/hex.js'); load('lib/mailstore.js');
var FAILS = 0;
function check(ok, what) { if (ok) print('  ok   ' + what); else { FAILS++; print('  FAIL ' + what); } }
var conn = java.sql.DriverManager.getConnection('jdbc:h2:mem:mm' + java.lang.System.nanoTime() + ';MODE=MySQL;DB_CLOSE_DELAY=-1', 'SA', '');
var STATEMENTS = [];
function h2(q) {
    STATEMENTS.push(q);
    try {
        var st = conn.createStatement();
        if (st.execute(q)) {
            var rs = st.getResultSet(), md = rs.getMetaData(), n = md.getColumnCount(), rows = [];
            while (rs.next()) {
                var row = {};
                for (var i = 1; i <= n; i++) {
                    var o = rs.getObject(i);
                    if (o == null) continue;
                    row[String(md.getColumnName(i))] = String(md.getColumnClassName(i)) === 'java.sql.Clob' ? String(o.getSubString(1, o.length())) : String(o.toString());
                }
                rows.push(row);
            }
            st.close();
            return { status: true, results: true, count: rows.length, rows: rows };
        }
        st.close();
        return { status: true, results: false };
    } catch (e) { return { status: false, error: String(e) }; }
}
var errors = [];
function mk() { return MM.store.create(function (q, cb) { cb(h2(q)); }, function (t) { errors.push(t); }); }
var a = mk(), b = mk();
var inited = null; a.init(function (e) { inited = e; }); b.init(function () {});
check(inited === null, 'tables created, lease row and counters inserted (and not again by a second context)');
var H = new Array(33).join('ab');
var row = function (rid, extra) {
    var m = { hashref: H, randomid: rid, frompublickey: 'p', topublickey: 'q', incoming: false, read: true, date: 5, status: 'failed', sentblock: 0,
        type: 'text', message: "it's \"quoted\" ' text \\ back\\slash ' ; DROP TABLE x; --", postingSince: 7, bh: new Array(33).join('cd') };
    for (var k in extra) m[k] = extra[k];
    return m;
};
var r1 = null; a.addMessage(row('r1'), function (e, n) { r1 = [e, n]; });
check(r1 && r1[0] === null && r1[1] === true, 'INSERT of a message (hex-only literals)');
var r2 = null; b.addMessage(row('r1'), function (e, n) { r2 = [e, n]; });
check(r2 && r2[0] === null && r2[1] === false, 'the same key from another context: H2\'s duplicate-key error is read as "not new"');
b.refresh(function () {});
var got = b.getMessage(H, 'r1');
check(got && got.message === row('r1').message && got.postingSince === 7 && got.bh === new Array(33).join('cd'), 'read back whole by the other context, upper-case column names, CLOB intact');
var applied = null; a.setStatus(H, 'r1', { status: 'sent' }, 'posting', function (e, ok) { applied = ok; });
check(applied === false && a.getMessage(H, 'r1').status === 'failed', 'a conditional UPDATE that does not apply is seen not to apply');
var owned = null; a.claimRetry(H, 'r1', 'tok1', 9, function (ok) { owned = ok; });
var owned2 = null; b.claimRetry(H, 'r1', 'tok2', 9, function (ok) { owned2 = ok; });
check(owned === true && owned2 === false, 'Retry claim: one owner');
var l1 = null, l2 = null, f1 = null;
a.leaseAcquire('pA', false, function (r) { l1 = r; });
b.leaseAcquire('pB', false, function (r) { l2 = r; });
a.leaseSigning('pA', l1.epoch, function (ok) { f1 = ok; });
check(l1.won && !l2.won && f1 === true, 'lease: epoch+1 UPDATE with the OR / AND condition, fence read back');
var l3 = null; b.leaseAcquire('pB', false, function (r) { l3 = r; }, Date.now() + 400 * 60000);
check(l3.won === false, 'a signer is never displaced by time (C1)');
a.metaSet('k', { x: 1 }); a.metaSet('k', { x: 2 }); b.refresh(function () {});
check(b.metaGet('k').x === 2, 'MERGE INTO … KEY(…) upsert, seen by the other context through the change counter');
var i1 = null, i2 = null; a.metaInsertOnce('myaddr:x', '0xAA', function (v) { i1 = v; }); b.metaInsertOnce('myaddr:x', '0xBB', function (v) { i2 = v; });
check(i1 === '0xAA' && i2 === '0xAA' && b.metaGet('myaddr:x') === '0xAA', 'insert-once: the duplicate-key refusal leaves the first value, read back by both (third audit ensureAddr)');
a.addMessage(row('r3', { type: 'payment', status: 'posting', ps: 'paid', bh: '' }), function () {}); b.refresh(function () {});
var c1 = null, c2 = null; a.claimReceipt(H, 'r3', 'rcA', function (ok) { c1 = ok; }); b.claimReceipt(H, 'r3', 'rcB', function (ok) { c2 = ok; });
check(c1 === true && c2 === false, 'receipt claim: one context posts it');
a.addMessage(row('r4', { type: 'payment', status: 'posting', ps: 'paid' }), function () {}); b.refresh(function () {});
var aged = null; b.setStatus(H, 'r4', { ps: 'unknown' }, { ps: 'intent' }, function (e, ok) { aged = ok; });
check(aged === false && b.getMessage(H, 'r4').ps === 'paid', 'a conditional ps move (intent -> unknown) never undoes paid (B2)');
var T0 = Date.now(), seen = null;
for (var oi = 0; oi < 5; oi++) a.leaseObserve(120000, function (l) { seen = l; }, T0 + oi * 60000);
check(seen && seen.owner === 'pA' && seen.signing > 0, 'a mark seen unchanged for 4 minutes is NOT cleared (C1)');
a.leaseObserve(120000, function (l) { seen = l; }, T0 + 5 * 60000);
check(seen && seen.owner === '' && seen.signing === 0, 'seen unchanged for 5 minutes: cleared by the tuple-conditioned UPDATE on real BIGINT columns (C1)');
a.addContact('0x' + new Array(65).join('ef'), "O'Brien <b>"); b.refresh(function () {});
check(b.contacts().length === 1 && b.contacts()[0].username === "O'Brien <b>", 'contacts MERGE');
a.addMessage(row('r2', { status: 'failed' }), function () {});
check(a.deleteFailed(H, 'r2') === true, 'conditional DELETE');
var rv = h2('SELECT * FROM `mm_rev`');
check(rv.status && rv.rows.length === 3 && rv.rows.every(function (x) { return Number(x.N) > 0; }), 'change counters incremented with `n`=`n`+1');
check(!errors.length, 'no store error' + (errors.length ? ': ' + errors.join(',') : ''));
var bad = STATEMENTS.filter(function (q) {
    var re = /'([^']*)'/g, m, t = q.replace(/`[^`]*`/g, '');
    while ((m = re.exec(t))) if (!/^[0-9A-Za-z:_.\-]*$/.test(m[1])) return true;
    return false;
});
check(!bad.length, 'every literal sent to H2 was hex or a fixed token');
if (FAILS) { print('H2 GATE FAILED: ' + FAILS); quit(1); }
print('H2 GATE OK');
