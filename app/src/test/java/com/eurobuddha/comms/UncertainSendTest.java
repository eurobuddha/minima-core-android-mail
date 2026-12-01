package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.Statement;
import org.junit.Test;

/**
 * A send that times out may still have been posted (NodeApi discards a late reply), so a failure is "uncertain"
 * unless we know the command never ran. Also proves the v5 column migration (production constant UNCERTAIN_COL)
 * on a real SQLite engine, and that the schema paths and queries carry the column.
 */
public class UncertainSendTest {
    private static final String[] DEFINITE = {
        NodeApi.ERR_NOT_ENABLED,
        "The embedded node is not running. No command was sent.",
        "Too many pending node requests. Nothing was sent.",
        "Node connection is closed.",
        "Node request cancelled before execution. Nothing was sent.",
        "No Minima node replied. Start Minima Core and try again. No command was sent.",
    };
    private static final String[] UNCERTAIN = {
        NodeApi.ERR_NO_RESPONSE,
        "Node result was not received. Outcome remains unknown.",
        "Node request could not complete. Outcome remains unknown.",
        "Node result is unavailable. Outcome remains unknown.",
        "Invalid node result. Outcome remains unknown.",
        "Node result unavailable. Outcome unknown.",
        "Node returned an invalid JSON response",
        "Failed to read large response: java.io.IOException: boom",
        "Failed to read large response: x The outcome is unknown: check before retrying.",
        "something nobody has seen before",
        "",
        null,
    };

    @Test public void definiteTransportErrorsAreNotUncertain() {
        for (String e : DEFINITE) assertFalse(String.valueOf(e), CommsTransport.isUncertain(e));
        assertFalse(CommsTransport.isUncertain("The embedded node is not running. No command was sent."));
    }

    @Test public void unknownOutcomeTransportErrorsAreUncertain() {
        for (String e : UNCERTAIN) assertTrue(String.valueOf(e), CommsTransport.isUncertain(e));
    }

    @Test public void aNodeRefusalIsDefiniteExceptTheSdkReadFailures() {
        assertFalse(CommsTransport.isUncertainRefusal("the node rejected the send"));
        assertFalse(CommsTransport.isUncertainRefusal("Insufficient funds.. you only have 0"));
        assertFalse(CommsTransport.isUncertainRefusal("The embedded node is not running. No command was sent."));
        assertTrue(CommsTransport.isUncertainRefusal("Node returned an invalid JSON response"));
        assertTrue(CommsTransport.isUncertainRefusal("Failed to read large response: java.io.IOException: boom"));
        assertTrue(CommsTransport.isUncertainRefusal("Node result was not received. Outcome remains unknown."));
    }

    @Test public void oldDatabaseGainsTheColumnWithDefaultZero() throws Exception {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite::memory:"); Statement s = c.createStatement()) {
            // a v4 table (no uncertain column) holding an old failed row
            s.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, incoming INTEGER, status TEXT, type TEXT, date INTEGER)");
            s.execute("INSERT INTO messages (id, incoming, status, type, date) VALUES (1, 0, 'failed', 'text', 1)");
            s.execute("ALTER TABLE messages ADD COLUMN " + CommsDb.UNCERTAIN_COL);
            try (ResultSet r = s.executeQuery("SELECT uncertain FROM messages WHERE id=1")) {
                assertTrue(r.next()); assertEquals(0, r.getInt(1)); assertFalse(r.wasNull());
            }
            s.execute("UPDATE messages SET status='failed', uncertain=1 WHERE id=1");
            try (ResultSet r = s.executeQuery("SELECT uncertain FROM messages WHERE id=1")) { r.next(); assertEquals(1, r.getInt(1)); }
        }
    }

    private static String src(String p) throws Exception {
        return new String(java.nio.file.Files.readAllBytes(java.nio.file.Paths.get(p)), "UTF-8");
    }

    @Test public void schemaMigrationAndQueriesCarryTheColumn() throws Exception {
        String db = src("src/main/java/com/eurobuddha/comms/CommsDb.java");
        assertTrue("version bumped to 5", db.contains("VERSION = 5;"));
        assertTrue("onCreate has the column", db.contains("image TEXT, \" + UNCERTAIN_COL"));
        assertTrue("onUpgrade ALTERs it in", db.contains("\"image TEXT\", UNCERTAIN_COL}"));
        assertTrue("shared column list is read", db.contains("txpowid,image,uncertain\";"));
        assertTrue("threads() reads it too (row index 19 in query())", db.contains("'' AS image,uncertain FROM"));
        assertTrue(db.contains("m.uncertain = c.getInt(19) == 1;"));
    }

    @Test public void backupFieldIsOptionalBothWays() throws Exception {
        String ma = src("src/main/java/com/eurobuddha/mail/MainActivity.java");
        assertTrue("export writes it only when set", ma.contains("if (m.uncertain) o.put(\"uncertain\", true);"));
        assertTrue("import defaults to false for old backups", ma.contains("m.uncertain = o.optBoolean(\"uncertain\", false);"));
    }
}
