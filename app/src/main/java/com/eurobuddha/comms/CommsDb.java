package com.eurobuddha.comms;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

import java.util.ArrayList;
import java.util.List;

/**
 * Local, persistent message + contact store (the web ChainMail kept this in MDS.sql; we use Android
 * SQLite). Messages dedup on (hashref, randomid) so re-scanning the chain never double-inserts.
 */
public class CommsDb extends SQLiteOpenHelper {

    private static final String DB = "minima_mail.db";
    private static final int VERSION = 7;   // v4: + image (base64); v5: + uncertain (a failed send whose outcome is unknown); v6: + posting_since; v7: + replyto/replysnip
    /** v5 column, shared by onCreate and the onUpgrade ALTER so a fresh install and a migrated one are identical. */
    static final String UNCERTAIN_COL = "uncertain INTEGER DEFAULT 0";
    /** v6 column: epoch ms when the row last became 'posting' (insert, or a retry). 0/NULL on rows from older versions. */
    static final String POSTING_SINCE_COL = "posting_since INTEGER DEFAULT 0";
    /** v7 columns: the randomid this message replies to, and the quoted snippet ('' = not a reply). */
    static final String REPLYTO_COL = "replyto TEXT DEFAULT ''";
    static final String REPLYSNIP_COL = "replysnip TEXT DEFAULT ''";
    private static final String MSG = "messages";
    private static final String CON = "contacts";
    private static final String META = "meta";

    /** A fresh install. Every statement is IF NOT EXISTS, so running it over an existing database changes nothing. */
    static final String[] SCHEMA = {
        "CREATE TABLE IF NOT EXISTS " + MSG + " (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT," +
                "hashref TEXT NOT NULL, fromname TEXT, frompublickey TEXT, topublickey TEXT," +
                "subject TEXT, message TEXT, randomid TEXT NOT NULL," +
                "incoming INTEGER, read INTEGER, date INTEGER, status TEXT, sentblock INTEGER," +
                "type TEXT, amount TEXT, tokenid TEXT, tokenname TEXT, txpowid TEXT, image TEXT, " +
                UNCERTAIN_COL + ", " + POSTING_SINCE_COL + ", " + REPLYTO_COL + ", " + REPLYSNIP_COL + "," +
                "UNIQUE(hashref, randomid))",
        "CREATE INDEX IF NOT EXISTS idx_msg_hashref ON " + MSG + "(hashref)",
        "CREATE TABLE IF NOT EXISTS " + CON + " (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, publickey TEXT UNIQUE)",
        "CREATE TABLE IF NOT EXISTS " + META + " (k TEXT PRIMARY KEY, v TEXT)",
    };

    /** Every messages column added after v1; onUpgrade tries each (a column that is already there just fails and is skipped). */
    static final String[] ADDED_COLS = {"status TEXT", "sentblock INTEGER",
            "type TEXT", "amount TEXT", "tokenid TEXT", "tokenname TEXT", "txpowid TEXT", "image TEXT",
            UNCERTAIN_COL, POSTING_SINCE_COL, REPLYTO_COL, REPLYSNIP_COL};

    /** Runs one SQL statement (SQLiteDatabase.execSQL in the app, a JDBC statement in the unit test). */
    interface Sql { void exec(String sql); }

    static void create(Sql db) { for (String q : SCHEMA) db.exec(q); }

    /** The production upgrade path, from ANY earlier version, safe to run more than once. */
    static void upgrade(Sql db) {
        create(db);
        for (String col : ADDED_COLS) {
            try { db.exec("ALTER TABLE " + MSG + " ADD COLUMN " + col); } catch (Exception ignored) {}
        }
    }

    public CommsDb(Context ctx) { super(ctx, DB, null, VERSION); }

    @Override public void onCreate(SQLiteDatabase db) { create(db::execSQL); }

    @Override public void onUpgrade(SQLiteDatabase db, int o, int n) { upgrade(db::execSQL); }

    // ----- messages -----

    /** Insert; returns the new row id, or -1 if this (hashref, randomid) was already stored. Idempotent. */
    public long insert(MailMessage m) {
        ContentValues v = new ContentValues();
        v.put("hashref", m.hashref); v.put("fromname", m.fromname);
        v.put("frompublickey", m.frompublickey); v.put("topublickey", m.topublickey);
        v.put("subject", m.subject); v.put("message", m.message); v.put("randomid", m.randomid);
        v.put("incoming", m.incoming ? 1 : 0); v.put("read", m.read ? 1 : 0); v.put("date", m.date);
        v.put("status", m.status); v.put("sentblock", m.sentblock);
        v.put("type", m.type); v.put("amount", m.amount); v.put("tokenid", m.tokenid);
        v.put("tokenname", m.tokenname); v.put("txpowid", m.txpowid); v.put("image", m.image);
        v.put("uncertain", m.uncertain ? 1 : 0);
        v.put("replyto", nz(m.replyto)); v.put("replysnip", nz(m.replysnip));
        if ("posting".equals(m.status)) v.put("posting_since", System.currentTimeMillis());
        return getWritableDatabase().insertWithOnConflict(MSG, null, v, SQLiteDatabase.CONFLICT_IGNORE);
    }

    // NB: '' AS image — the list only needs the type for a "🖼 Photo" preview, never the blob itself.
    static final String THREADS_SQL = "SELECT id,hashref,fromname,frompublickey,topublickey,subject,message,randomid," +
            "incoming,read,MAX(date) AS date,status,sentblock,type,amount,tokenid,tokenname,txpowid,'' AS image,uncertain,replyto,replysnip FROM " + MSG + " GROUP BY hashref ORDER BY date DESC";
    static final String THREAD_SQL = "SELECT id,hashref,fromname,frompublickey,topublickey,subject,message,randomid," +
            "incoming,read,date,status,sentblock,type,amount,tokenid,tokenname,txpowid,image,uncertain,replyto,replysnip FROM " + MSG + " WHERE hashref=? ORDER BY date ASC";

    /** One row per thread = its latest message (SQLite bare-columns picks the MAX(date) row), newest first. */
    public List<MailMessage> threads() {
        return query(THREADS_SQL, null);
    }

    /** All messages in a thread, oldest first (conversation order). */
    public List<MailMessage> thread(String hashref) {
        return query(THREAD_SQL, new String[]{hashref});
    }

    static final String COLS = "id,hashref,fromname,frompublickey,topublickey,subject,message,randomid," +
            "incoming,read,date,status,sentblock,type,amount,tokenid,tokenname,txpowid,image,uncertain,replyto,replysnip";

    /** Outbox: outgoing messages that have NOT reached the chain — still posting, or failed. */
    public List<MailMessage> outbox() {
        return query("SELECT " + COLS + " FROM " + MSG +
                " WHERE incoming=0 AND status IN ('posting','failed') ORDER BY date DESC", null);
    }

    /** Sent: outgoing messages the node accepted (on-chain or confirmed), newest first. */
    public List<MailMessage> sent() {
        return query("SELECT " + COLS + " FROM " + MSG +
                " WHERE incoming=0 AND status IN ('sent','confirmed') ORDER BY date DESC", null);
    }

    /** Drawer badge: how many messages are stuck in the outbox. */
    public int outboxCount() {
        Cursor c = getReadableDatabase().rawQuery(
                "SELECT COUNT(*) FROM " + MSG + " WHERE incoming=0 AND status IN ('posting','failed')", null);
        try { return c.moveToFirst() ? c.getInt(0) : 0; } finally { c.close(); }
    }

    /** One message by row id (for outbox retry). */
    public MailMessage message(long id) {
        List<MailMessage> l = query("SELECT " + COLS + " FROM " + MSG + " WHERE id=?", new String[]{String.valueOf(id)});
        return l.isEmpty() ? null : l.get(0);
    }

    public void setSentBlock(long id, long block) {
        ContentValues v = new ContentValues(); v.put("sentblock", block);
        getWritableDatabase().update(MSG, v, "id=?", new String[]{String.valueOf(id)});
    }

    public int unreadCount() {
        Cursor c = getReadableDatabase().rawQuery("SELECT COUNT(*) FROM " + MSG + " WHERE incoming=1 AND read=0", null);
        try { return c.moveToFirst() ? c.getInt(0) : 0; } finally { c.close(); }
    }

    public void markMessageRead(long id) {
        ContentValues values = new ContentValues(); values.put("read", 1);
        getWritableDatabase().update(MSG, values, "id=? AND incoming=1", new String[]{String.valueOf(id)});
    }

    public void markThreadRead(String hashref) {
        ContentValues v = new ContentValues(); v.put("read", 1);
        getWritableDatabase().update(MSG, v, "hashref=?", new String[]{hashref});
    }

    public void deleteThread(String hashref) {
        getWritableDatabase().delete(MSG, "hashref=?", new String[]{hashref});
    }

    /** The ONLY rows a user may delete one at a time: outgoing, failed, and not a payment. A failed payment row means the
     *  payment itself went out and only the receipt mail failed; it can be the only local record of the spend. */
    static final String DELETE_FAILED_WHERE =
            "id=? AND incoming=0 AND status='failed' AND (type IS NULL OR type<>'payment')";

    /** Delete ONE message by row id, only if outgoing + failed + not a payment. Returns true if a row was removed. */
    public boolean deleteFailed(long id) {
        return getWritableDatabase().delete(MSG, DELETE_FAILED_WHERE, new String[]{String.valueOf(id)}) == 1;
    }

    /** A row 'posting' this long can no longer be in flight. The longest legitimate wait is SendPin's coins lookup (30 s) plus
     *  one 30 s checkaddress per sequential candidate plus the send itself (180 s): minutes, but bounded by the candidate
     *  count, so 10 minutes is a generous floor, not a hard proof. Past it the activity was finishing when the node replied,
     *  the callback was dropped, and the row would sit on "posting" with neither Retry nor Delete. */
    static final long STALE_POSTING_MS = 10 * 60 * 1000L;

    /** Outgoing, still 'posting', never a payment row, and posting since before the cutoff (bound as ?). posting_since is when
     *  the row last became 'posting' (insert or retry); rows from versions before v6 have 0/NULL and fall back to their date. */
    static final String STALE_POSTING_WHERE =
            "incoming=0 AND status='posting' AND (type IS NULL OR type<>'payment')" +
            " AND COALESCE(NULLIF(posting_since,0),date)<?";

    /** The single UPDATE that turns stale posting rows into failed+uncertain (their outcome is unknown). */
    static final String FAIL_STALE_SQL = "UPDATE " + MSG + " SET status='failed', uncertain=1 WHERE " + STALE_POSTING_WHERE;

    /** Fail every outgoing non-payment row stuck 'posting' for over 10 minutes. */
    public void failStalePosting() {
        getWritableDatabase().execSQL(FAIL_STALE_SQL, new Object[]{System.currentTimeMillis() - STALE_POSTING_MS});
    }

    /** Any status change clears the uncertain flag (only {@link #markFailed} can set it); becoming 'posting' (a retry)
     *  restarts the stale-posting clock. */
    public void setStatus(long id, String status) {
        ContentValues v = new ContentValues(); v.put("status", status); v.put("uncertain", 0);
        if ("posting".equals(status)) v.put("posting_since", System.currentTimeMillis());
        getWritableDatabase().update(MSG, v, "id=?", new String[]{String.valueOf(id)});
    }

    /** Record a failed send. {@code uncertain} = the outcome is unknown (timeout), so the message may in fact have
     *  been posted; false = the node definitely refused it / it never left this phone. */
    public void markFailed(long id, boolean uncertain) {
        ContentValues v = new ContentValues(); v.put("status", "failed"); v.put("uncertain", uncertain ? 1 : 0);
        getWritableDatabase().update(MSG, v, "id=?", new String[]{String.valueOf(id)});
    }

    /** Promote outgoing 'sent' messages to 'confirmed' once the chain has advanced past their send block. */
    public void markConfirmed(int chainBlock) {
        if (chainBlock <= 0) return;
        getWritableDatabase().execSQL("UPDATE " + MSG + " SET status='confirmed' " +
                "WHERE incoming=0 AND status='sent' AND sentblock>0 AND sentblock<=" + (chainBlock - 1));
    }

    private List<MailMessage> query(String sql, String[] args) {
        List<MailMessage> out = new ArrayList<>();
        Cursor c = getReadableDatabase().rawQuery(sql, args);
        try {
            while (c.moveToNext()) {
                MailMessage m = new MailMessage();
                m.id = c.getLong(0); m.hashref = c.getString(1); m.fromname = c.getString(2);
                m.frompublickey = c.getString(3); m.topublickey = c.getString(4);
                m.subject = c.getString(5); m.message = c.getString(6); m.randomid = c.getString(7);
                m.incoming = c.getInt(8) == 1; m.read = c.getInt(9) == 1; m.date = c.getLong(10);
                m.status = c.getString(11); if (m.status == null) m.status = ""; m.sentblock = c.getLong(12);
                m.type = c.getString(13); if (m.type == null) m.type = "text";
                m.amount = nz(c.getString(14)); m.tokenid = nz(c.getString(15));
                m.tokenname = nz(c.getString(16)); m.txpowid = nz(c.getString(17)); m.image = nz(c.getString(18));
                m.uncertain = c.getInt(19) == 1;
                m.replyto = nz(c.getString(20)); m.replysnip = nz(c.getString(21));
                out.add(m);
            }
        } finally { c.close(); }
        return out;
    }

    // ----- contacts -----

    public boolean addContact(String username, String publickey) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            ContentValues values = new ContentValues();
            values.put("username", username);
            // Backups can use either prefix spelling or omit it entirely.
            if (db.update(CON, values, CONTACT_KEY_MATCH, keyForms(publickey)) == 0) {
                values.put("publickey", publickey);
                if (db.insert(CON, null, values) == -1) return false;
            }
            db.setTransactionSuccessful();
            return true;
        } finally { db.endTransaction(); }
    }

    private static final String CONTACT_KEY_MATCH = "publickey COLLATE NOCASE IN (?,?)";
    private static String[] keyForms(String key) {
        if (key != null && key.matches("(?i)(?:0x)?[0-9a-f]{128}")) {
            String raw = key.length() == 128 ? key : key.substring(2);
            return new String[]{raw, "0x" + raw};
        }
        return new String[]{key, key};
    }

    public boolean renameContact(long id, String name) {
        ContentValues values = new ContentValues();
        values.put("username", name);
        return getWritableDatabase().update(CON, values, "id=?", new String[]{String.valueOf(id)}) == 1;
    }

    public boolean deleteContact(long id) {
        return getWritableDatabase().delete(CON, "id=?", new String[]{String.valueOf(id)}) == 1;
    }

    public List<String[]> contacts() {
        List<String[]> out = new ArrayList<>();
        Cursor c = getReadableDatabase().rawQuery("SELECT id,username,publickey FROM " + CON + " ORDER BY username COLLATE NOCASE", null);
        try { while (c.moveToNext()) out.add(new String[]{c.getString(0), c.getString(1), c.getString(2)}); }
        finally { c.close(); }
        return out;
    }

    /** Unsaved correspondents can be resolved from the public keys on existing messages. */
    public List<String> knownMailKeys() {
        List<String> keys = new ArrayList<>();
        String sql = "SELECT publickey FROM " + CON + " UNION SELECT frompublickey FROM " + MSG
                + " UNION SELECT topublickey FROM " + MSG;
        try (Cursor c = getReadableDatabase().rawQuery(sql, null)) {
            while (c.moveToNext()) keys.add(c.getString(0));
        }
        return keys;
    }

    /** Contact name for a publickey, or null. */
    public String contactName(String publickey) {
        Cursor c = getReadableDatabase().rawQuery("SELECT username FROM " + CON + " WHERE " + CONTACT_KEY_MATCH, keyForms(publickey));
        try { return c.moveToFirst() ? c.getString(0) : null; } finally { c.close(); }
    }

    // ----- meta -----

    public void setMeta(String k, String v) {
        ContentValues cv = new ContentValues(); cv.put("k", k); cv.put("v", v);
        getWritableDatabase().insertWithOnConflict(META, null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public String getMeta(String k, String def) {
        Cursor c = getReadableDatabase().rawQuery("SELECT v FROM " + META + " WHERE k=?", new String[]{k});
        try { return c.moveToFirst() ? c.getString(0) : def; } finally { c.close(); }
    }

    // ----- payaddr + archive (kept in meta; no schema change) -----

    /** Remember a contact's Minima receiving address (piggybacked on their messages). */
    public void setContactPayaddr(String publickey, String payaddr) {
        if (payaddr != null && !payaddr.isEmpty()) setMeta("pa:" + publickey, payaddr);
    }
    public String contactPayaddr(String publickey) { return getMeta("pa:" + publickey, null); }

    public void setArchived(String hashref, boolean on) { setMeta("arch:" + hashref, on ? "1" : ""); }
    public java.util.Set<String> archivedSet() {
        java.util.Set<String> s = new java.util.HashSet<>();
        Cursor c = getReadableDatabase().rawQuery("SELECT k FROM " + META + " WHERE k LIKE 'arch:%' AND v='1'", null);
        try { while (c.moveToNext()) s.add(c.getString(0).substring(5)); } finally { c.close(); }
        return s;
    }

    private static String nz(String s) { return s == null ? "" : s; }
}
