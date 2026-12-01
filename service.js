/**
 * service.js: Minima Mail's background receiver (Rhino 1.7.14 inside the node: ES5, callbacks, no timers, MDS.cmd and
 * MDS.sql answer synchronously). It derives the identity at boot (WRITE trust), then on every NEWBLOCK and the
 * 10-second timer scans the CHAINMAIL address, stores what opens for this identity, confirms sent mail and notifies.
 * It is the ONLY scanner, so the scan cursors have one writer. The page asks it to scan / sweep over MDS.comms and is
 * told "changed" back. Boot retries on every block until the owner grants WRITE trust or unlocks the wallet.
 */
MDS.load('vendor/atomix/rhino_shim.js');   // MUST be first: Uint8Array.slice/.fill that Rhino lacks
MDS.load('vendor/atomix/nacl.js');
MDS.load('vendor/atomix/blake.js');
MDS.load('vendor/atomix/sha256.js');
MDS.load('vendor/atomix/sha512.js');
MDS.load('vendor/atomix/hex.js');
MDS.load('vendor/atomix/flow.js');
MDS.load('vendor/atomix/ax_sodium.js');
MDS.load('vendor/atomix/identity.js');
MDS.load('vendor/atomix/mdsw.js');
MDS.load('vendor/atomix/signgate.js');
MDS.load('vendor/atomix/prng.js');
MDS.load('lib/version.js');
MDS.load('lib/words.js');
MDS.load('lib/mailaddr.js');
MDS.load('lib/sendpin.js');
MDS.load('lib/mailstore.js');
MDS.load('lib/mailengine.js');

var SVC = { booted: false, booting: false, engine: null, dirty: false };

function svcLog(s) { MDS.log('[minimamail] ' + s); }
function tell(what) { MDS.comms.solo(JSON.stringify({ mm: what, from: 'service' })); }

function svcEngine() {
    if (SVC.engine) return SVC.engine;
    var store = MM.store.create(function (q, cb) { MDS.sql(q, cb); }, svcLog);
    var eng = MM.engine.create({ cmd: AX.mds.cmd, store: store, host: 'service', log: svcLog });
    eng.on('change', function () { SVC.dirty = true; });
    eng.on('incoming', function (ev) {
        var m = ev.message, body;
        if (m.type === 'image') body = 'Photo';
        else if (m.type === 'payment') body = 'Payment notice: ' + (m.amount || '') + ' ' + (m.tokenid === '0x00' ? 'MINIMA' : String(m.tokenid).toUpperCase() === MM.engine.MXUSD ? 'MxUSD' : 'another token');
        else body = String(m.message || '').replace(/\s+/g, ' ').trim();
        if (body.length > 120) body = body.substring(0, 120) + '…';
        MDS.notify((ev.count > 1 ? ev.count + ' new messages. ' : '') + ev.name + ': ' + body);
    });
    SVC.engine = eng;
    return eng;
}

function svcBoot() {
    if (SVC.booted || SVC.booting) return;
    SVC.booting = true;
    svcEngine().boot(function (err) {
        SVC.booting = false;
        if (err) { svcLog('waiting: ' + err.message); return; }
        SVC.booted = true;
        svcLog('ready, version ' + MM.VERSION);
        svcTick();
    });
}

/** One heartbeat; the page hears "changed" only when something did change (scan status included). */
function svcTick(always) {
    svcEngine().tick(function () {
        if (SVC.dirty || always) { SVC.dirty = false; tell('changed'); }
    });
}

MDS.init(function (msg) {
    try {
        if (msg.event === 'inited') svcBoot();
        else if (msg.event === 'NEWBLOCK') { if (SVC.booted) svcTick(); else svcBoot(); }
        else if (msg.event === 'MDS_TIMER_10SECONDS') { if (SVC.booted) svcTick(); }
        else if (msg.event === 'MDSCOMMS') {
            var d = msg.data || {}, m = null;
            if (d.public) return;                        // only this MiniDapp's own solo messages
            try { m = JSON.parse(d.message); } catch (e) { return; }
            if (!m || m.from !== 'page') return;
            if (!SVC.booted) { svcBoot(); return; }
            if (m.mm === 'scan') SVC.engine.scan(function () { SVC.dirty = false; tell('changed'); });
            else if (m.mm === 'backfill') { SVC.engine.startBackfill(); tell('changed'); }
            else if (m.mm === 'renew') SVC.engine.renewAddresses(function () { tell('changed'); });
        }
    } catch (e) {
        svcLog('event ' + (msg && msg.event) + ' failed: ' + e);
    }
});
