package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.junit.Test;

/**
 * The REAL production schema/upgrade statements (CommsDb.create / upgrade / SCHEMA) on a real SQLite engine, from each
 * historical shape: v1 (the first release, commit 6927e86), v4 (+ status..image, before uncertain), v5 (+ uncertain).
 * Each is upgraded TWICE (onUpgrade can run again, e.g. after a failed first attempt), keeps its row, and every message
 * SELECT the app issues must work on the result.
 */
public class DbUpgradeTest {
    private static final String V1_MESSAGES = "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            + "hashref TEXT NOT NULL, fromname TEXT, frompublickey TEXT, topublickey TEXT,"
            + "subject TEXT, message TEXT, randomid TEXT NOT NULL,"
            + "incoming INTEGER, read INTEGER, date INTEGER,"
            + "UNIQUE(hashref, randomid))";
    private static final String V4_MESSAGES = "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT,"
            + "hashref TEXT NOT NULL, fromname TEXT, frompublickey TEXT, topublickey TEXT,"
            + "subject TEXT, message TEXT, randomid TEXT NOT NULL,"
            + "incoming INTEGER, read INTEGER, date INTEGER, status TEXT, sentblock INTEGER,"
            + "type TEXT, amount TEXT, tokenid TEXT, tokenname TEXT, txpowid TEXT, image TEXT,"
            + "UNIQUE(hashref, randomid))";
    private static final String V5_MESSAGES = V4_MESSAGES.replace("image TEXT,", "image TEXT, " + CommsDb.UNCERTAIN_COL + ",");
    private static final String V6_MESSAGES = V4_MESSAGES.replace("image TEXT,",
            "image TEXT, " + CommsDb.UNCERTAIN_COL + ", " + CommsDb.POSTING_SINCE_COL + ",");

    private static CommsDb.Sql on(Connection c) {
        return sql -> { try (Statement s = c.createStatement()) { s.execute(sql); } catch (SQLException e) { throw new RuntimeException(e); } };
    }

    private static List<String> columns(Connection c) throws Exception {
        List<String> out = new ArrayList<>();
        try (Statement s = c.createStatement(); ResultSet r = s.executeQuery("SELECT * FROM messages")) {
            ResultSetMetaData md = r.getMetaData();
            for (int i = 1; i <= md.getColumnCount(); i++) out.add(md.getColumnName(i));
        }
        return out;
    }

    /** Builds an old database holding one outgoing message, upgrades it twice, and returns the connection. */
    private static void checkUpgrade(String messagesTable, String insertCols) throws Exception {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite::memory:")) {
            CommsDb.Sql sql = on(c);
            sql.exec(messagesTable);
            sql.exec("CREATE INDEX idx_msg_hashref ON messages(hashref)");
            sql.exec("CREATE TABLE contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, publickey TEXT UNIQUE)");
            sql.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
            sql.exec("INSERT INTO messages (hashref, randomid, incoming, read, date" + insertCols + ") VALUES ('h', 'r1', 0, 1, 1234" + (insertCols.isEmpty() ? "" : ", 'failed'") + ")");

            CommsDb.upgrade(sql);
            CommsDb.upgrade(sql);   // idempotent: the second run must not throw nor change anything

            assertEquals("the same set of columns as a fresh install", columnsOfFresh(), columns(c));
            try (Statement s = c.createStatement(); ResultSet r = s.executeQuery("SELECT date, uncertain, posting_since, replyto, replysnip FROM messages")) {
                assertTrue("row survived the upgrade", r.next());
                assertEquals(1234L, r.getLong(1));
                assertEquals("uncertain defaults to 0", 0, r.getInt(2));
                assertEquals("posting_since defaults to 0", 0L, r.getLong(3));
                assertEquals("replyto defaults to ''", "", r.getString(4));
                assertEquals("replysnip defaults to ''", "", r.getString(5));
                assertFalse(r.next());
            }
            assertSelectsWork(c);
        }
    }

    private static List<String> columnsOfFresh() throws Exception {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite::memory:")) {
            CommsDb.create(on(c));
            return columns(c);
        }
    }

    /** Every SELECT the app issues against messages. */
    private static void assertSelectsWork(Connection c) throws Exception {
        try (Statement s = c.createStatement()) {
            s.executeQuery(CommsDb.THREADS_SQL).close();
            s.executeQuery(CommsDb.THREAD_SQL.replace("?", "'h'")).close();
            s.executeQuery("SELECT " + CommsDb.COLS + " FROM messages WHERE id=1").close();
            s.executeQuery("SELECT " + CommsDb.COLS + " FROM messages WHERE incoming=0 AND status IN ('posting','failed') ORDER BY date DESC").close();
            s.executeQuery("SELECT COUNT(*) FROM messages WHERE incoming=0 AND status IN ('posting','failed')").close();
            s.executeQuery("SELECT COUNT(*) FROM messages WHERE incoming=1 AND read=0").close();
        }
    }

    @Test public void v1UpgradesToCurrent() throws Exception { checkUpgrade(V1_MESSAGES, ""); }
    @Test public void v4UpgradesToCurrent() throws Exception { checkUpgrade(V4_MESSAGES, ", status"); }
    @Test public void v5UpgradesToCurrent() throws Exception { checkUpgrade(V5_MESSAGES, ", status"); }
    @Test public void v6UpgradesToCurrent() throws Exception { checkUpgrade(V6_MESSAGES, ", status"); }

    @Test public void freshInstallHasEveryUpgradeColumn() throws Exception {
        List<String> fresh = columnsOfFresh();
        for (String col : CommsDb.ADDED_COLS) assertTrue(col, fresh.contains(col.split(" ")[0]));
        assertTrue(fresh.containsAll(Arrays.asList("uncertain", "posting_since", "replyto", "replysnip")));
    }

    @Test public void createIsIdempotentOverAnExistingDatabase() throws Exception {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite::memory:")) {
            CommsDb.create(on(c)); CommsDb.create(on(c));
            assertSelectsWork(c);
        }
    }
}
