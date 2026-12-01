package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Statement;
import org.junit.Test;

/**
 * CommsDb itself needs Android SQLite, so this runs the REAL production predicate (CommsDb.DELETE_FAILED_WHERE, the
 * exact clause deleteFailed() hands to SQLiteDatabase.delete) against a real SQLite engine (sqlite-jdbc) on a table
 * with the same columns the clause reads. Only outgoing + failed + non-payment rows may go.
 */
public class DeleteFailedTest {
    /** Inserts one row, runs the production clause on it, returns whether it was deleted. */
    private static boolean deleted(Integer incoming, String status, String type) throws Exception {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite::memory:")) {
            try (Statement s = c.createStatement()) {
                s.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, incoming INTEGER, status TEXT, type TEXT)");
                s.execute("INSERT INTO messages (id, incoming, status, type) VALUES (7, "
                        + incoming + ", " + (status == null ? "NULL" : "'" + status + "'") + ", " + (type == null ? "NULL" : "'" + type + "'") + ")");
            }
            try (PreparedStatement p = c.prepareStatement("DELETE FROM messages WHERE " + CommsDb.DELETE_FAILED_WHERE)) {
                p.setString(1, "7");
                p.executeUpdate();
            }
            try (Statement s = c.createStatement(); ResultSet r = s.executeQuery("SELECT COUNT(*) FROM messages")) {
                return r.getInt(1) == 0;
            }
        }
    }

    @Test public void failedOutgoingTextAndImageAreDeleted() throws Exception {
        assertTrue(deleted(0, "failed", "text"));
        assertTrue(deleted(0, "failed", "image"));
        assertTrue("legacy row with no type", deleted(0, "failed", null));
    }

    @Test public void aFailedPaymentIsNeverDeleted() throws Exception {
        assertFalse(deleted(0, "failed", "payment"));
    }

    @Test public void postingSentAndConfirmedAreNeverDeleted() throws Exception {
        for (String st : new String[]{"posting", "sent", "confirmed"}) {
            for (String ty : new String[]{"text", "image", "payment", null}) assertFalse(st + "/" + ty, deleted(0, st, ty));
        }
    }

    @Test public void incomingIsNeverDeleted() throws Exception {
        for (String st : new String[]{"failed", "posting", "sent", "confirmed", null}) assertFalse("incoming " + st, deleted(1, st, "text"));
    }

    @Test public void theMethodUsesThatClause() throws Exception {
        String src = new String(java.nio.file.Files.readAllBytes(java.nio.file.Paths.get("src/main/java/com/eurobuddha/comms/CommsDb.java")), "UTF-8");
        assertTrue(src.contains("delete(MSG, DELETE_FAILED_WHERE, new String[]{String.valueOf(id)})"));
    }
}
