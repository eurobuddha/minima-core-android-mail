package com.eurobuddha.comms;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;

/**
 * Scans the shared ChainMail address for messages addressed to me. NEWBLOCK-driven (no MDS callback).
 *
 * Coverage follows the desktop Mail module and the MiniDapp (see {@link ScanCursor}): the live pass reads every block since
 * the last scan, up to WINDOW_DEPTH; a longer absence leaves a gap that the sweep walks down through, and "Fetch older
 * mail" sweeps on below everything, as far back as the node serves. A first run (or the first run after upgrading from
 * the old 64-block scanner) sweeps automatically.
 *
 * SAFETY: a large `coins` reply can take the app down (IPC Binder / parcel limits), and the ChainMail address is shared +
 * busy. So this NEVER issues an unbounded query: every query lists ONE bounded window of blocks (depth: the window's
 * bottom, coinage: its top), starting small and doubling only while replies come back; a refused or dropped reply halves
 * the window. The DB de-dupes messages by (hashref, randomid), so overlapping windows never double-insert.
 */
public final class CommsScanner {

    public interface Listener {
        void onDone(boolean ok, int newCount);
        void onContactPayaddrUpdated(String publicId);
    }

    private static final int MIN_WINDOW = 4;           // the smallest window ever asked for
    private static final int START_WINDOW = 64;        // every pass's FIRST query is this small
    private static final int MAX_WINDOW = 512;         // one query never spans more blocks than this
    private static final long MIN_INTERVAL_MS = 4000;  // throttle: don't hammer the node on bursts

    private final NodeApi node;
    private final CryptoProvider crypto;
    private final CommsDb db;
    private final String myId;
    private final Listener listener;
    private final ScanCursor cursor;

    // Auto-reply rate limits (mirrors the desktop module): a flood of forged payaddr-reqs must not be
    // able to drain coins / WOTS key-uses — each reply is a real signed send.
    private static final int AUTO_REPLY_MAX_PER_HOUR = 24;
    private static final long AUTO_REPLY_PEER_COOLDOWN_MS = 10 * 60 * 1000;

    private boolean running = false;
    private boolean tracked = false;
    private int newThisRun, sweptThisRun;
    private long lastScanEnd = 0;
    // The sweep: active = walking down; manual = "Fetch older mail" (go on below every gap); done = the node serves no
    // further back. chunk shrinks when the node refuses a window. treeLen = the node's chain length (0 = not asked yet,
    // -1 = unknown): coins below its tree cannot be listed, so the sweep ends there instead of walking to genesis.
    private boolean sweepActive = false, sweepManual = false, sweepDone = false;
    private int sweepChunk = ScanCursor.SWEEP_CHUNK, treeLen = 0;
    // Below the node's tree the sweep reads the eurobuddha.com archive (MailArchive), one page per pass, newest first.
    private boolean nodeSweepDone = false;
    private java.util.List<MailArchive.Page> archivePages;
    private int archivePos = 0;
    private String archiveError;
    private final java.util.concurrent.ExecutorService net = java.util.concurrent.Executors.newSingleThreadExecutor();
    private final android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Set<String> repliedReqs = new HashSet<>();   // dedup payaddr-reply by request id
    private final java.util.Map<String, Long> paReplyCooldown = new java.util.HashMap<>();  // per-peer last reply
    private final java.util.List<Long> autoReplyTimes = new java.util.ArrayList<>();        // global hourly window
    private final Set<String> seenCoins = new HashSet<>();      // skip re-decrypting window overlap within one pass

    public CommsScanner(NodeApi node, CryptoProvider crypto, CommsDb db, String myId, Listener listener) {
        this.node = node; this.crypto = crypto; this.db = db; this.myId = myId; this.listener = listener;
        this.cursor = new ScanCursor(new ScanCursor.Meta() {
            @Override public String get(String k, String def) { return db.getMeta(k, def); }
            @Override public void set(String k, String v) { db.setMeta(k, v); }
        });
    }

    /** When the last scan finished (ms epoch; 0 = never) — for the "checked … ago" freshness line. */
    public long lastScanEnd() { return lastScanEnd; }
    public boolean sweepActive() { return sweepActive; }
    public boolean sweepDone() { return sweepDone; }
    /** The oldest block the inbox has read without a hole. */
    public int floor() { return cursor.floor(); }
    public int scannedTip() { return cursor.scannedTip(); }
    /** Messages the sweep recovered in the last pass (stored, but not notified). */
    public int sweptLastRun() { return sweptThisRun; }

    /** "Fetch older mail": walk down as far as the node serves. The next scan takes the first step. */
    public void startSweep() {
        sweepActive = true; sweepManual = true; sweepDone = false; sweepChunk = ScanCursor.SWEEP_CHUNK;
        nodeSweepDone = false; archivePages = null; archivePos = 0; archiveError = null;
    }

    /** "page i of n" while the archive is being read, else null. */
    public String archiveProgress() {
        return sweepActive && archivePages != null ? "page " + Math.min(archivePos + 1, archivePages.size()) + " of " + archivePages.size() : null;
    }
    /** Why the last archive read stopped, or null. */
    public String archiveError() { return archiveError; }

    public void scan(final int chainBlock) {
        if (running) return;
        if (System.currentTimeMillis() - lastScanEnd < MIN_INTERVAL_MS) return;   // throttle
        running = true; newThisRun = 0; sweptThisRun = 0; seenCoins.clear();
        if (tracked) { live(chainBlock); return; }
        node.cmd("coinnotify action:add address:" + CommsTransport.CHAINMAIL_ADDRESS, new NodeApi.Cb() {
            @Override public void onResult(JSONObject j) { tracked = true; live(chainBlock); }
            @Override public void onError(String m) { live(chainBlock); }
        });
    }

    // ---- the live pass ----

    private void live(final int tip) {
        if (tip <= 0) {                                   // no tip yet: a small look, no cursor moves
            listWindow(0, 0, 0, coins -> { newThisRun += process(coins, false); finish(true); }, () -> finish(false));
            return;
        }
        int lo = Math.max(1, tip - ScanCursor.depthForGap(tip, cursor.scannedTip()) + 1);
        liveStep(tip, lo, tip, START_WINDOW, tip + 1);
    }

    /** List [lo, hi] top-down in windows of up to {@code w} blocks; {@code covered} = the lowest block read so far. */
    private void liveStep(final int tip, final int lo, final int hi, final int w, final int covered) {
        final int a = Math.max(lo, hi - w + 1);
        listWindow(tip, a, hi, coins -> {
            newThisRun += process(coins, false);
            if (a <= lo) liveDone(tip, a);
            else liveStep(tip, lo, a - 1, Math.min(w * 2, MAX_WINDOW), a);
        }, () -> {
            if (w > MIN_WINDOW) liveStep(tip, lo, hi, Math.max(MIN_WINDOW, w / 2), covered);
            else if (covered <= tip) liveDone(tip, covered);   // keep what was read; the gap is the sweep's job
            else finish(false);                                // read nothing: move no cursor
        });
    }

    private void liveDone(int tip, int covered) {
        boolean firstRun = cursor.floor() <= 0;   // a new install, or the first run after the old 64-block scanner
        boolean hole = cursor.commitLive(tip, covered);
        if (firstRun) startSweep();
        else if (hole) { sweepActive = true; sweepDone = false; sweepChunk = ScanCursor.SWEEP_CHUNK; }
        if (sweepActive) sweepStep(tip); else finish(true);
    }

    // ---- the sweep: at most ONE window per pass, so it is paced by the scans and the app stays responsive ----

    private void sweepStep(final int tip) {
        if (treeLen == 0) {
            node.cmd("status", new NodeApi.Cb() {
                @Override public void onResult(JSONObject j) {
                    JSONObject r = j.optJSONObject("response"), chain = r == null ? null : r.optJSONObject("chain");
                    int len = chain == null ? 0 : chain.optInt("length", 0);
                    treeLen = len > 0 ? len : -1;
                    sweepStep(tip);
                }
                @Override public void onError(String m) { treeLen = -1; sweepStep(tip); }
            });
            return;
        }
        if (nodeSweepDone) { archiveStep(); return; }
        int reachLow = treeLen > 0 ? tip - treeLen + 1 : 1;
        final int[] win = cursor.nextSweepWindow(tip, reachLow, sweepChunk);
        if (win == null) { nodeSweepDone = true; archiveStep(); return; }   // older than the node holds: the archive
        listWindow(tip, win[0], win[1], coins -> {
            sweptThisRun += process(coins, true);         // history is not news: no notification count
            boolean gapsLeft = cursor.commitSweep(win[0]);
            if (!gapsLeft && !sweepManual) sweepActive = false;
            finish(true);
        }, () -> {
            if (sweepChunk > MIN_WINDOW) { sweepChunk = Math.max(MIN_WINDOW, sweepChunk / 2); finish(true); }   // smaller next pass
            else { nodeSweepDone = true; archiveStep(); } // even a tiny window is refused: the node serves no further
        });
    }

    private void endSweep() { sweepActive = false; sweepManual = false; sweepDone = true; }

    /**
     * ONE archive step off the main thread: the index first, then one page not yet read by this identity (newest first).
     * Pages are content-addressed, so a page read once is never fetched again.
     */
    private void archiveStep() {
        final String doneKey = "arch_done:" + myId;
        net.execute(() -> {
            int stored = 0; boolean end = false; String err = null;
            try {
                if (archivePages == null) { archivePages = MailArchive.index(); archivePos = 0; }
                String done = db.getMeta(doneKey, "");
                MailArchive.Page next = null;
                while (archivePos < archivePages.size()) {
                    MailArchive.Page p = archivePages.get(archivePages.size() - 1 - archivePos);
                    if (!done.contains(p.sha256.substring(0, 16))) { next = p; break; }
                    archivePos++;
                }
                if (next == null) end = true;
                else {
                    stored = process(MailArchive.page(next), true);
                    db.setMeta(doneKey, done.isEmpty() ? next.sha256.substring(0, 16) : done + "," + next.sha256.substring(0, 16));
                    archivePos++;
                    end = archivePos >= archivePages.size();
                }
            } catch (Exception e) { err = "Couldn't reach " + MailArchive.HOST; end = true; }
            final int n = stored; final boolean finished = end; final String error = err;
            main.post(() -> {
                sweptThisRun += n;
                archiveError = error;
                if (finished) endSweep();
                finish(true);
            });
        });
    }

    // ---- one bounded window ----

    private interface Coins { void on(JSONArray coins); }

    /**
     * List the coins created in blocks [a, b] (both 0 = the newest POLL_DEPTH blocks). `depth` walks back from the node's
     * tip and `coinage` drops the newer coins; GAP_MARGIN on both edges absorbs the node's tip moving on meanwhile.
     */
    private void listWindow(int tip, int a, int b, final Coins ok, final Runnable refused) {
        String cmd = "coins address:" + CommsTransport.CHAINMAIL_ADDRESS + " tokenid:0x00 order:desc depth:";
        if (tip <= 0) cmd += ScanCursor.POLL_DEPTH;
        else {
            cmd += (tip - a + 1 + ScanCursor.GAP_MARGIN);
            int coinage = tip - b - ScanCursor.GAP_MARGIN;
            if (coinage > 0) cmd += " coinage:" + coinage;
        }
        node.cmd(cmd, new NodeApi.Cb() {
            @Override public void onResult(JSONObject j) {
                JSONArray coins = j.optJSONArray("response");
                if (coins == null || !j.optBoolean("status", true)) refused.run();
                else ok.on(coins);
            }
            @Override public void onError(String message) {
                if (NodeApi.ERR_NOT_ENABLED.equals(message)) { finishFail(); return; }
                refused.run();
            }
        });
    }

    private void finish(boolean ok) {
        running = false; lastScanEnd = System.currentTimeMillis();
        listener.onDone(ok, newThisRun);
    }

    private void finishFail() { running = false; lastScanEnd = System.currentTimeMillis(); listener.onDone(false, 0); }

    /** Trial-decrypt a page. {@code historical} (a sweep): never auto-reply, never replace a known pay address. */
    private int process(JSONArray coins, boolean historical) {
        int newCount = 0;
        for (int i = 0; i < coins.length(); i++) {
            JSONObject coin = coins.optJSONObject(i);
            if (coin == null) continue;
            String cid = coin.optString("coinid", "");
            if (!cid.isEmpty() && !seenCoins.add(cid)) continue;   // already handled this run (grow overlap)
            String blob = statePort99(coin);
            if (blob == null) continue;
            Opened o = crypto.open(blob);
            if (o == null || !o.valid) continue;                   // not for me / bad signature
            MailMessage m = MailMessage.fromWire(o.plaintext);
            if (m == null) continue;
            if (!o.fromPublicId.equals(m.frompublickey)) continue; // signature must match claimed sender
            if (!myId.equals(m.topublickey)) continue;             // addressed to me

            if (m.payaddr != null && !m.payaddr.isEmpty()
                    && !(historical && db.contactPayaddr(m.frompublickey) != null)) {   // history is older than what we know
                db.setContactPayaddr(m.frompublickey, m.payaddr);
                if (listener != null) listener.onContactPayaddrUpdated(m.frompublickey);
            }

            String type = m.type == null ? "text" : m.type;
            if ("payaddr-req".equals(type)) {
                // Auto-reply only on live scans, once per request — never re-reply to old requests during a
                // backfill (that would flood the node with coins). Beyond the per-request dedup, HARD
                // rate-limit (per-peer cooldown + global hourly cap): an attacker can mint fresh randomids
                // at will, and every auto-reply burns a coin and a WOTS key-use.
                if (!historical) {
                    if (repliedReqs.size() >= 2000) repliedReqs.clear();
                    if (repliedReqs.add(m.randomid)) {
                        long now = System.currentTimeMillis();
                        autoReplyTimes.removeIf(t -> now - t >= 3600000);
                        long last = paReplyCooldown.containsKey(m.frompublickey) ? paReplyCooldown.get(m.frompublickey) : 0;
                        if (autoReplyTimes.size() < AUTO_REPLY_MAX_PER_HOUR && now - last > AUTO_REPLY_PEER_COOLDOWN_MS) {
                            autoReplyTimes.add(now);
                            paReplyCooldown.put(m.frompublickey, now);
                            sendPayaddrReply(m.frompublickey);
                        }
                    }
                }
                continue;
            }
            if ("payaddr-reply".equals(type)) continue;            // address stored above; not a visible message

            m.incoming = true; m.read = false;
            m.hashref = MailText.threadKey(m.frompublickey, m.topublickey, m.subject);
            if (db.insert(m) != -1) newCount++;
        }
        return newCount;
    }

    private void sendPayaddrReply(String toPublicId) {
        String myPayaddr = db.getMeta("mypayaddr", "");
        if (myPayaddr.isEmpty()) return;
        MailMessage r = new MailMessage();
        r.type = "payaddr-reply";
        r.frompublickey = myId; r.topublickey = toPublicId; r.payaddr = myPayaddr;
        r.message = ""; r.randomid = MailText.randomId(); r.date = System.currentTimeMillis();
        CommsTransport.send(node, crypto, r, new CommsTransport.SendCb() {
            @Override public void onSent() {}
            @Override public void onFailed(String m, boolean uncertain) {}
        });
    }

    /** Coin state may be an array [{port,data}] or an object {"99":...} depending on the node build. */
    private static String statePort99(JSONObject coin) {
        Object st = coin.opt("state");
        if (st instanceof JSONObject) {
            String v = ((JSONObject) st).optString("99", "");
            return v.isEmpty() ? null : v;
        }
        if (st instanceof JSONArray) {
            JSONArray a = (JSONArray) st;
            for (int i = 0; i < a.length(); i++) {
                JSONObject p = a.optJSONObject(i);
                if (p != null && p.optInt("port", -1) == 99) {
                    String v = p.optString("data", "");
                    return v.isEmpty() ? null : v;
                }
            }
        }
        return null;
    }

}
