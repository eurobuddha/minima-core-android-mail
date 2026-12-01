package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

/**
 * Runs the REAL production UPDATE (CommsDb.failStaleSql, built on STALE_POSTING_WHERE / STALE_POSTING_MS) on a real
 * SQLite engine. Only an outgoing, non-payment row that has been 'posting' for over 10 minutes may change, and it
 * becomes failed + uncertain.
 */
public class StalePostingTest {
    private static final long NOW = 10_000_000_000L;
    private static final long AGE = CommsDb.STALE_POSTING_MS;

    /** One row (id 7); runs the sweep as of NOW; returns "status/uncertain" afterwards. */
    private static String sweep(Integer incoming, String status, String type, long date, java.util.Collection<Long> inFlight) throws Exception {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite::memory:")) {
            try (Statement s = c.createStatement()) {
                s.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, incoming INTEGER, status TEXT, type TEXT, date INTEGER, " + CommsDb.UNCERTAIN_COL + ")");
                s.execute("INSERT INTO messages (id, incoming, status, type, date) VALUES (7, " + incoming + ", "
                        + (status == null ? "NULL" : "'" + status + "'") + ", " + (type == null ? "NULL" : "'" + type + "'") + ", " + date + ")");
            }
            try (PreparedStatement p = c.prepareStatement(CommsDb.failStaleSql(inFlight))) {
                p.setLong(1, NOW - CommsDb.STALE_POSTING_MS);
                p.executeUpdate();
            }
            try (Statement s = c.createStatement(); ResultSet r = s.executeQuery("SELECT status, uncertain FROM messages WHERE id=7")) {
                return r.getString(1) + "/" + r.getInt(2);
            }
        }
    }

    private static String sweep(Integer incoming, String status, String type, long date) throws Exception {
        return sweep(incoming, status, type, date, Collections.<Long>emptySet());
    }

    @Test public void thresholdIsTenMinutes() { assertEquals(600_000L, AGE); }

    @Test public void oldPostingTextAndImageBecomeFailedUncertain() throws Exception {
        assertEquals("failed/1", sweep(0, "posting", "text", NOW - AGE - 1));
        assertEquals("failed/1", sweep(0, "posting", "image", NOW - AGE - 1));
        assertEquals("legacy row with no type", "failed/1", sweep(0, "posting", null, NOW - 3 * AGE));
    }

    @Test public void aRecentPostingRowIsLeftAlone() throws Exception {
        assertEquals("posting/0", sweep(0, "posting", "text", NOW - AGE + 1));
        assertEquals("exactly at the cutoff is not yet stale", "posting/0", sweep(0, "posting", "text", NOW - AGE));
        assertEquals("posting/0", sweep(0, "posting", "text", NOW));
    }

    @Test public void aPaymentRowIsNeverTouched() throws Exception {
        assertEquals("posting/0", sweep(0, "posting", "payment", NOW - 100 * AGE));
    }

    @Test public void incomingIsNeverTouched() throws Exception {
        assertEquals("posting/0", sweep(1, "posting", "text", NOW - 100 * AGE));
    }

    @Test public void otherStatusesAreNeverTouched() throws Exception {
        for (String st : new String[]{"failed", "sent", "confirmed", ""}) {
            String expect = st + "/0";
            assertEquals(st, expect, sweep(0, st, "text", NOW - 100 * AGE));
        }
    }

    @Test public void aRetryInFlightIsSkippedButOthersAreStillSwept() throws Exception {
        assertEquals("posting/0", sweep(0, "posting", "text", NOW - 100 * AGE, Arrays.asList(7L, 9L)));
        assertEquals("failed/1", sweep(0, "posting", "text", NOW - 100 * AGE, Collections.singleton(9L)));
    }

    @Test public void theMethodUsesThatSql() throws Exception {
        String src = new String(java.nio.file.Files.readAllBytes(java.nio.file.Paths.get("src/main/java/com/eurobuddha/comms/CommsDb.java")), "UTF-8");
        assertTrue(src.contains("execSQL(failStaleSql(inFlight), new Object[]{System.currentTimeMillis() - STALE_POSTING_MS})"));
    }
}
