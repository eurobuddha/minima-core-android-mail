package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.util.HashMap;
import java.util.Map;
import org.junit.Test;

/** The coverage model ported from the desktop module and the MiniDapp: live gap, holes, and the sweep through them. */
public class ScanCursorTest {
    private final Map<String, String> m = new HashMap<>();
    private final ScanCursor c = new ScanCursor(new ScanCursor.Meta() {
        @Override public String get(String k, String def) { return m.getOrDefault(k, def); }
        @Override public void set(String k, String v) { m.put(k, v); }
    });

    @Test public void liveDepthCoversTheGapWithinBounds() {
        assertEquals(ScanCursor.POLL_DEPTH, ScanCursor.depthForGap(1000, 0));          // no cursor yet
        assertEquals(ScanCursor.POLL_DEPTH, ScanCursor.depthForGap(1000, 999));        // steady state
        assertEquals(300 + ScanCursor.GAP_MARGIN, ScanCursor.depthForGap(1300, 1000)); // app closed ~4 h: the whole gap
        assertEquals(ScanCursor.WINDOW_DEPTH, ScanCursor.depthForGap(100000, 1000));   // past one window: the sweep's job
    }

    @Test public void firstLiveSetsTheFloor() {
        assertFalse(c.commitLive(5000, 4969));
        assertEquals(5000, c.scannedTip());
        assertEquals(4969, c.floor());
    }

    @Test public void contiguousLiveKeepsTheFloor() {
        c.commitLive(5000, 4969);
        assertFalse(c.commitLive(5010, 4979));
        assertEquals(4969, c.floor());
    }

    /** The bug this fixes: closed for longer than a window, the mail in between used to be lost in silence. */
    @Test public void aHoleIsSweptThenJoinsTheOlderCoverage() {
        c.commitLive(5000, 4969);
        assertTrue("a hole opened", c.commitLive(8000, 8000 - 1024 + 1));
        assertEquals(6977, c.floor());

        int[] w = c.nextSweepWindow(8000, 1, 512);
        assertArrayEquals(new int[]{6465, 6976}, w);
        assertTrue("gap still open", c.commitSweep(w[0]));

        int steps = 1, lowest = Integer.MAX_VALUE;
        while ((w = c.nextSweepWindow(8000, 1, 512)) != null && c.floor() != 4969) {
            lowest = Math.min(lowest, w[0]);
            assertTrue("one window never spans more than a chunk", w[1] - w[0] + 1 <= 512);
            steps++;
            if (!c.commitSweep(w[0])) break;
        }
        assertEquals("never re-read below the hole's top", 5001, lowest);
        assertEquals(4, steps);
        assertEquals("joined the old coverage", 4969, c.floor());
    }

    @Test public void manualSweepStopsWhereTheNodeStopsServing() {
        c.commitLive(5000, 4969);
        int[] w = c.nextSweepWindow(5000, 4500, 512);
        assertArrayEquals(new int[]{4500, 4968}, w);
        c.commitSweep(w[0]);
        assertNull("nothing left above the node's reach", c.nextSweepWindow(5000, 4500, 512));
    }

    @Test public void gapsSurviveARestart() {
        c.commitLive(5000, 4969);
        c.commitLive(8000, 6977);
        ScanCursor again = new ScanCursor(new ScanCursor.Meta() {
            @Override public String get(String k, String def) { return m.getOrDefault(k, def); }
            @Override public void set(String k, String v) { m.put(k, v); }
        });
        assertEquals(1, again.gaps().size());
        assertArrayEquals(new int[]{4969, 5000}, again.gaps().get(0));
    }
}
