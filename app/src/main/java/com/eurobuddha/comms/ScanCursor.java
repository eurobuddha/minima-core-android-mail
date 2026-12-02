package com.eurobuddha.comms;

import java.util.ArrayList;
import java.util.List;

/**
 * What part of the chain the inbox has read, ported from the desktop Mail module (main/mail.js 23-39, 520-600) and the
 * MiniDapp's gap model (mds/minimamail lib/mailengine.js commitWindows / listBack). Pure: it only reads and writes
 * through {@link Meta}, so the unit test runs it on a map.
 *
 * DEPTH IS BLOCKS, NOT COINS. The live pass covers every block since the last scan (up to WINDOW_DEPTH), so reopening the
 * app after hours still fetches what arrived meanwhile. A hole between what was covered and what one live pass can reach
 * is remembered as a gap, and the sweep walks DOWN through it. "Fetch older mail" walks on below everything, as far as
 * the node serves. Every cursor is persisted, so a quit mid-sweep resumes.
 *
 * Keys: scanned_tip_block (live cursor), mail_floor_block (oldest block of the contiguous range ending at the live
 * cursor), mail_gaps ("resume:top,..." newest first: below the floor, coverage restarts at resume after a hole whose
 * upper edge is top).
 */
public final class ScanCursor {
    public static final int POLL_DEPTH = 32;       // steady state: a few blocks of margin over the ~50 s block time
    public static final int WINDOW_DEPTH = 1024;   // one live pass ceiling (~14 h); the rest is the sweep's job
    public static final int GAP_MARGIN = 8;        // blocks of overlap so a boundary coin can never fall between two passes
    public static final int SWEEP_CHUNK = 512;     // blocks reclaimed per sweep step (~7 h)
    static final int MAX_GAPS = 8;

    public interface Meta { String get(String k, String def); void set(String k, String v); }

    private final Meta meta;
    public ScanCursor(Meta meta) { this.meta = meta; }

    /** How many blocks the live pass must cover, given where it last got to. */
    public static int depthForGap(int tip, int prevTip) {
        int gap = prevTip > 0 ? Math.max(0, tip - prevTip) : 0;   // no cursor yet → nothing to catch up on
        return Math.min(WINDOW_DEPTH, Math.max(POLL_DEPTH, gap + GAP_MARGIN));
    }

    public int scannedTip() { return num("scanned_tip_block"); }
    public int floor() { return num("mail_floor_block"); }

    /**
     * The live pass listed every block from {@code covered} up to {@code tip}. Returns true when a hole opened between
     * the old coverage and this pass (the app was shut longer than one window), so the sweep must start.
     */
    public boolean commitLive(int tip, int covered) {
        int prevTip = scannedTip(), floor = floor();
        set("scanned_tip_block", tip);
        if (floor <= 0) { set("mail_floor_block", covered); return false; }
        if (prevTip > 0 && prevTip < covered) {
            List<int[]> gaps = gaps();
            gaps.add(0, new int[]{floor, prevTip});            // below the hole, the old coverage restarts at floor
            while (gaps.size() > MAX_GAPS) gaps.remove(gaps.size() - 1);
            setGaps(gaps);
            set("mail_floor_block", covered);
            return true;
        }
        return false;
    }

    /** The block range [lo, hi] the next sweep step must list, or null when there is nothing left above {@code reachLow}. */
    public int[] nextSweepWindow(int tip, int reachLow, int chunk) {
        int floor = floor();
        if (floor <= 0) { floor = Math.max(1, tip - POLL_DEPTH); set("mail_floor_block", floor); }
        int lowest = Math.max(1, reachLow);
        if (floor <= lowest) return null;
        int lo = Math.max(lowest, floor - Math.max(1, chunk));
        List<int[]> gaps = gaps();
        if (!gaps.isEmpty()) lo = Math.max(lo, gaps.get(0)[1] + 1);   // never re-read coverage below the hole
        return new int[]{lo, floor - 1};
    }

    /** A sweep window down to {@code reached} was listed. Returns true while gaps remain (an automatic sweep goes on). */
    public boolean commitSweep(int reached) {
        List<int[]> gaps = gaps();
        int newFloor = reached;
        if (!gaps.isEmpty() && newFloor <= gaps.get(0)[1] + 1) {       // the hole is closed: join the older coverage
            newFloor = gaps.get(0)[0];
            gaps.remove(0);
            setGaps(gaps);
        }
        set("mail_floor_block", newFloor);
        return !gaps.isEmpty();
    }

    List<int[]> gaps() {
        List<int[]> out = new ArrayList<>();
        String s = meta.get("mail_gaps", "");
        if (s == null || s.isEmpty()) return out;
        for (String p : s.split(",")) {
            String[] rt = p.split(":");
            try { if (rt.length == 2) out.add(new int[]{Integer.parseInt(rt[0]), Integer.parseInt(rt[1])}); } catch (NumberFormatException ignored) {}
        }
        return out;
    }

    private void setGaps(List<int[]> gaps) {
        StringBuilder b = new StringBuilder();
        for (int[] g : gaps) { if (b.length() > 0) b.append(','); b.append(g[0]).append(':').append(g[1]); }
        meta.set("mail_gaps", b.toString());
    }

    private int num(String k) {
        try { return Integer.parseInt(meta.get(k, "0")); } catch (Exception e) { return 0; }
    }
    private void set(String k, int v) { meta.set(k, String.valueOf(v)); }
}
