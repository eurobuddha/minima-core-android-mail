package com.eurobuddha.comms;

import static org.junit.Assert.*;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/** The eurobuddha.com archive format (server/mailarchive/mailarchive.py): index checks, page hash, coin shape. */
public class MailArchiveTest {
    private static String sha(byte[] b) throws Exception { return Hex.to(MessageDigest.getInstance("SHA-256").digest(b)).toLowerCase(); }

    private static byte[] pageBody() {
        return ("{\"v\":1,\"coins\":[{\"coinid\":\"0xAA\",\"created\":1282017,\"state99\":\"0xDEADBEEF\"},"
                + "{\"coinid\":\"0xBB\",\"created\":1282018,\"state99\":\"not hex\"}]}").getBytes(StandardCharsets.UTF_8);
    }

    private static byte[] index(String file, String sha, String address) {
        return ("{\"v\":1,\"address\":\"" + address + "\",\"tip\":1,\"coins\":1,\"pages\":[{\"file\":\"" + file
                + "\",\"from\":1,\"to\":2,\"count\":1,\"bytes\":10,\"sha256\":\"" + sha + "\"}]}").getBytes(StandardCharsets.UTF_8);
    }

    @Test public void pageBecomesCoinsTheScannerReads() throws Exception {
        byte[] body = pageBody();
        JSONArray coins = MailArchive.parsePage(body, sha(body));
        assertEquals("the non-hex blob is dropped", 1, coins.length());
        JSONObject c = coins.getJSONObject(0);
        assertEquals("0xAA", c.getString("coinid"));
        assertEquals("0xDEADBEEF", c.getJSONObject("state").getString("99"));
    }

    @Test(expected = IOException.class) public void pageNotMatchingItsHashIsRefused() throws Exception {
        MailArchive.parsePage(pageBody(), "00".repeat(32));
    }

    @Test public void indexListsContentAddressedPages() throws Exception {
        String sha = sha(pageBody());
        List<MailArchive.Page> pages = MailArchive.parseIndex(index("p-" + sha.substring(0, 16) + ".json", sha, CommsTransport.CHAINMAIL_ADDRESS));
        assertEquals(1, pages.size());
        assertEquals(sha, pages.get(0).sha256);
    }

    @Test(expected = IOException.class) public void indexForAnotherAddressIsRefused() throws Exception {
        String sha = sha(pageBody());
        MailArchive.parseIndex(index("p-" + sha.substring(0, 16) + ".json", sha, "0x00"));
    }

    @Test(expected = IOException.class) public void pageFileMustBeItsOwnHash() throws Exception {
        String sha = sha(pageBody());
        MailArchive.parseIndex(index("p-0000000000000000.json", sha, CommsTransport.CHAINMAIL_ADDRESS));
    }

    @Test(expected = IOException.class) public void pathTraversalNameIsRefused() throws Exception {
        String sha = sha(pageBody());
        MailArchive.parseIndex(index("../../etc/passwd", sha, CommsTransport.CHAINMAIL_ADDRESS));
    }

    /** The live archive's real first page, if this machine is online (skipped offline). */
    @Test public void liveArchiveParses() throws Exception {
        List<MailArchive.Page> pages;
        try { pages = MailArchive.index(); } catch (IOException offline) { return; }
        assertFalse(pages.isEmpty());
        JSONArray coins = MailArchive.page(pages.get(pages.size() - 1));
        assertTrue(coins.length() > 0);
    }
}
