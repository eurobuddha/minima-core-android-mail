package com.eurobuddha.comms;

import org.json.JSONObject;

/**
 * One message — both the local DB row and (via {@link #toWire}/{@link #fromWire}) the JSON that gets
 * sealed into coin state[99]. Wire fields are sender-authored; {@code hashref/incoming/read} are local.
 */
public class MailMessage {
    public long id;
    public String hashref;        // thread key = threadKey(from, to, subject) — local
    public String fromname;
    public String frompublickey;  // sender publicId
    public String topublickey;    // recipient publicId
    public String subject;
    public String message;
    public String randomid;       // 32 random hex bytes — dedup within a thread
    public boolean incoming;      // local
    public boolean read;          // local
    public long date;
    public String status = "";    // outgoing only: "" / "sent" / "confirmed" — local
    public long sentblock = 0;    // chain block at send time, for the confirmed heuristic — local
    public boolean uncertain = false; // outgoing + failed only: the send timed out, so it may have been posted — local

    // ---- v3: payments + address exchange ----
    public String type = "text";  // text | image | payment | payaddr-req | payaddr-reply
    public String payaddr = "";   // sender's Minima receiving address — piggybacked on every message
    public String amount = "";    // payment: decimal string
    public String tokenid = "";   // payment: 0x00 = Minima
    public String tokenname = ""; // payment: display name
    public String txpowid = "";   // payment: the value tx's on-chain id
    public String image = "";     // image: base64 JPEG (kept small so the sealed coin fits the 64 KB TxPoW)

    // ---- v7: reply to a specific message (optional on the wire; old clients ignore both keys) ----
    public String replyto = "";   // the quoted message's randomid (64 hex), same thread; "" = not a reply
    public String replysnip = ""; // up to SNIP_MAX chars of the quoted text, for a device that lacks the original

    public static final int SNIP_MAX = 100;

    /** A valid reply reference is a randomid: exactly 64 hex characters. */
    public static boolean isReplyId(String s) { return s != null && s.matches("[0-9a-fA-F]{64}"); }

    /** Whitespace collapsed, cut to SNIP_MAX chars without splitting a surrogate pair. */
    public static String snip(String s) {
        if (s == null) return "";
        String t = s.replaceAll("\\s+", " ").trim();
        if (t.length() <= SNIP_MAX) return t;
        int end = Character.isHighSurrogate(t.charAt(SNIP_MAX - 1)) ? SNIP_MAX - 1 : SNIP_MAX;
        return t.substring(0, end);
    }

    /** What a reply quotes: the text, or a label for a photo/payment. */
    public static String snipOf(MailMessage q) {
        if ("image".equals(q.type)) return "Photo";
        if ("payment".equals(q.type)) return "Payment";
        return snip(q.message);
    }

    /** Make this message a reply to {@code q}. */
    public void replyTo(MailMessage q) {
        if (q == null || !isReplyId(q.randomid)) return;
        replyto = q.randomid; replysnip = snipOf(q);
    }

    /** The sealed payload: only the sender-authored fields travel on-chain. */
    public byte[] toWire() {
        try {
            JSONObject o = new JSONObject();
            o.put("from", frompublickey);
            o.put("fromname", fromname == null ? "" : fromname);
            o.put("to", topublickey);
            o.put("subject", subject == null ? "" : subject);
            o.put("message", message == null ? "" : message);
            o.put("randomid", randomid);
            o.put("date", date);
            o.put("type", type == null ? "text" : type);
            o.put("payaddr", payaddr == null ? "" : payaddr);
            if ("payment".equals(type)) {
                o.put("amount", amount); o.put("tokenid", tokenid);
                o.put("tokenname", tokenname); o.put("txpowid", txpowid);
            }
            if ("image".equals(type)) o.put("image", image == null ? "" : image);
            if (isReplyId(replyto)) { o.put("replyto", replyto); o.put("replysnip", snip(replysnip)); }
            return o.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
        } catch (Exception e) {
            throw new RuntimeException("toWire failed", e);
        }
    }

    /** Parse a sealed payload back into a message (hashref/incoming/read set by the caller). */
    public static MailMessage fromWire(byte[] wire) {
        try {
            JSONObject o = new JSONObject(new String(wire, java.nio.charset.StandardCharsets.UTF_8));
            MailMessage m = new MailMessage();
            m.frompublickey = o.optString("from", "");
            m.fromname = o.optString("fromname", "");
            m.topublickey = o.optString("to", "");
            m.subject = o.optString("subject", "");
            m.message = o.optString("message", "");
            m.randomid = o.optString("randomid", "");
            m.date = o.optLong("date", 0);
            m.type = o.optString("type", "text");
            m.payaddr = o.optString("payaddr", "");
            m.amount = o.optString("amount", "");
            m.tokenid = o.optString("tokenid", "");
            m.tokenname = o.optString("tokenname", "");
            m.txpowid = o.optString("txpowid", "");
            m.image = o.optString("image", "");
            String rt = o.optString("replyto", "");
            if (isReplyId(rt)) { m.replyto = rt; m.replysnip = snip(o.optString("replysnip", "")); }
            return m;
        } catch (Exception e) {
            return null;
        }
    }
}
