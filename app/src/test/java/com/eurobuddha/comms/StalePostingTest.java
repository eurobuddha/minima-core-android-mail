package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import org.junit.Test;

/**
 * Runs the REAL production UPDATE (CommsDb.FAIL_STALE_SQL, built on STALE_POSTING_WHERE / STALE_POSTING_MS) on a real
 * SQLite engine. Only an outgoing, non-payment row that has been 'posting' for over 10 minutes may change, and it
 * becomes failed + uncertain. "Posting for" is posting_since (insert / last retry), falling back to date when that is
 * 0 or NULL (rows from before v6).
 */
public class StalePostingTest {
    private static final long NOW = 10_000_000_000L;
    private static final long AGE = CommsDb.STALE_POSTING_MS;
    private static final long DAYS = 3L * 24 * 60 * 60 * 1000;

    private static String sql(Object v) { return v == null ? "NULL" : v instanceof String ? "'" + v + "'" : String.valueOf(v); }

    /** One row (id 7); runs the sweep as of NOW; returns "status/uncertain" afterwards. */
    private static String sweep(Integer incoming, String status, String type, long date, Long postingSince) throws Exception {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite::memory:")) {
            try (Statement s = c.createStatement()) {
                s.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, incoming INTEGER, status TEXT, type TEXT, date INTEGER, "
                        + CommsDb.UNCERTAIN_COL + ", " + CommsDb.POSTING_SINCE_COL + ")");
                s.execute("INSERT INTO messages (id, incoming, status, type, date, posting_since) VALUES (7, " + sql(incoming) + ", "
                        + sql(status) + ", " + sql(type) + ", " + date + ", " + sql(postingSince) + ")");
            }
            try (PreparedStatement p = c.prepareStatement(CommsDb.FAIL_STALE_SQL)) {
                p.setLong(1, NOW - CommsDb.STALE_POSTING_MS);
                p.executeUpdate();
            }
            try (Statement s = c.createStatement(); ResultSet r = s.executeQuery("SELECT status, uncertain FROM messages WHERE id=7")) {
                return r.getString(1) + "/" + r.getInt(2);
            }
        }
    }

    /** A pre-v6 row: posting_since absent (0), so the date decides. */
    private static String sweep(Integer incoming, String status, String type, long date) throws Exception {
        return sweep(incoming, status, type, date, 0L);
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

    @Test public void postingSinceDecidesWhenSet() throws Exception {
        assertEquals("retried 1 minute ago, date is days old: left alone", "posting/0", sweep(0, "posting", "text", NOW - DAYS, NOW - 60_000L));
        assertEquals("posting_since 11 minutes old: flipped", "failed/1", sweep(0, "posting", "text", NOW, NOW - 11 * 60_000L));
        assertEquals("posting_since exactly 10 minutes old: not yet", "posting/0", sweep(0, "posting", "text", NOW - DAYS, NOW - AGE));
    }

    @Test public void zeroOrNullPostingSinceFallsBackToDate() throws Exception {
        assertEquals("failed/1", sweep(0, "posting", "text", NOW - DAYS, 0L));
        assertEquals("failed/1", sweep(0, "posting", "text", NOW - DAYS, null));
        assertEquals("posting/0", sweep(0, "posting", "text", NOW - 60_000L, null));
    }

    @Test public void aPaymentRowIsNeverTouched() throws Exception {
        assertEquals("posting/0", sweep(0, "posting", "payment", NOW - 100 * AGE));
        assertEquals("posting/0", sweep(0, "posting", "payment", NOW - 100 * AGE, NOW - 100 * AGE));
    }

    @Test public void incomingIsNeverTouched() throws Exception {
        assertEquals("posting/0", sweep(1, "posting", "text", NOW - 100 * AGE));
        assertEquals("posting/0", sweep(1, "posting", "text", NOW - 100 * AGE, NOW - 100 * AGE));
    }

    @Test public void otherStatusesAreNeverTouched() throws Exception {
        for (String st : new String[]{"failed", "sent", "confirmed", ""}) {
            assertEquals(st, st + "/0", sweep(0, st, "text", NOW - 100 * AGE));
        }
    }

    @Test public void theMethodUsesThatSql() throws Exception {
        String src = new String(java.nio.file.Files.readAllBytes(java.nio.file.Paths.get("src/main/java/com/eurobuddha/comms/CommsDb.java")), "UTF-8");
        assertTrue(src.contains("execSQL(FAIL_STALE_SQL, new Object[]{System.currentTimeMillis() - STALE_POSTING_MS})"));
        assertTrue("insert stamps posting_since", src.contains("if (\"posting\".equals(m.status)) v.put(\"posting_since\", System.currentTimeMillis());"));
        assertTrue("a retry stamps posting_since", src.contains("if (\"posting\".equals(status)) v.put(\"posting_since\", System.currentTimeMillis());"));
    }
}
