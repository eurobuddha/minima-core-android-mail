package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import org.json.JSONObject;
import org.junit.Test;

/** The optional replyto/replysnip wire keys: present only on a reply, validated on read, snippet capped. */
public class ReplyWireTest {
    private static final String RID = "ab".repeat(32);

    private static MailMessage text(String body) {
        MailMessage m = new MailMessage();
        m.frompublickey = "0xfrom"; m.topublickey = "0xto"; m.subject = ""; m.message = body;
        m.randomid = "cd".repeat(32); m.date = 1;
        return m;
    }

    private static JSONObject wire(MailMessage m) throws Exception {
        return new JSONObject(new String(m.toWire(), StandardCharsets.UTF_8));
    }

    @Test public void plainMessageCarriesNoReplyKeys() throws Exception {
        JSONObject o = wire(text("hi"));
        assertFalse(o.has("replyto"));
        assertFalse(o.has("replysnip"));
    }

    @Test public void replyRoundTrips() throws Exception {
        MailMessage q = text("the  original\n message"); q.randomid = RID;
        MailMessage m = text("yes"); m.replyTo(q);
        MailMessage back = MailMessage.fromWire(m.toWire());
        assertEquals(RID, back.replyto);
        assertEquals("the original message", back.replysnip);
        assertEquals("yes", back.message);
    }

    @Test public void photoAndPaymentAreQuotedByLabel() {
        MailMessage img = text(""); img.type = "image"; img.randomid = RID;
        MailMessage pay = text("memo"); pay.type = "payment"; pay.randomid = RID;
        MailMessage a = text("nice"); a.replyTo(img);
        MailMessage b = text("thanks"); b.replyTo(pay);
        assertEquals("Photo", a.replysnip);
        assertEquals("Payment", b.replysnip);
    }

    @Test public void badReplyIdIsDroppedOnRead() throws Exception {
        JSONObject o = wire(text("x"));
        o.put("replyto", "not-a-randomid"); o.put("replysnip", "spoof");
        MailMessage m = MailMessage.fromWire(o.toString().getBytes(StandardCharsets.UTF_8));
        assertEquals("", m.replyto);
        assertEquals("", m.replysnip);
    }

    @Test public void longSnippetIsCappedOnReadAndWrite() throws Exception {
        String longText = "x".repeat(500);
        JSONObject o = wire(text("x"));
        o.put("replyto", RID); o.put("replysnip", longText);
        MailMessage m = MailMessage.fromWire(o.toString().getBytes(StandardCharsets.UTF_8));
        assertEquals(MailMessage.SNIP_MAX, m.replysnip.length());
        m.replysnip = longText;
        assertEquals(MailMessage.SNIP_MAX, wire(m).getString("replysnip").length());
    }

    @Test public void snipNeverSplitsASurrogatePair() {
        String s = "x".repeat(MailMessage.SNIP_MAX - 1) + "😀tail";
        String out = MailMessage.snip(s);
        assertFalse(Character.isHighSurrogate(out.charAt(out.length() - 1)));
    }
}
