package com.eurobuddha.comms;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * Mail history older than the phone node's ~1,024-block tree, from the archive eurobuddha.com builds out of its
 * UNPRUNED MegaMMR (server/mailarchive/mailarchive.py). Every app downloads the same pages, so the server never learns
 * whose mail is whose; each blob is still trial-decrypted and signature-checked here like a coin from the node.
 *
 * The ONLY network access in Mail: HTTPS GET to {@link #HOST}, a fixed set of file names, no redirects followed,
 * size-capped, and every page checked against the sha256 the index gives for it.
 */
public final class MailArchive {
    public static final String HOST = "eurobuddha.com";
    static final String BASE = "https://" + HOST + "/mailarchive/";
    static final int INDEX_MAX = 256 * 1024;
    static final int PAGE_MAX = 1024 * 1024;
    private static final Pattern PAGE_FILE = Pattern.compile("p-[0-9a-f]{16}\\.json");
    private static final Pattern SHA = Pattern.compile("[0-9a-f]{64}");
    private static final Pattern BLOB = Pattern.compile("0x[0-9a-fA-F]+");

    public static final class Page {
        public final String file, sha256; public final int from, to, count;
        Page(String file, String sha256, int from, int to, int count) {
            this.file = file; this.sha256 = sha256; this.from = from; this.to = to; this.count = count;
        }
    }

    /** The archive's page list, oldest first. Throws on a network error or a malformed index. */
    public static List<Page> index() throws IOException {
        return parseIndex(get("index.json", INDEX_MAX));
    }

    /** One page as coins shaped like a `coins` reply ({coinid, created, state:{"99":blob}}), ready for the scanner. */
    public static JSONArray page(Page p) throws IOException {
        return parsePage(get(p.file, PAGE_MAX), p.sha256);
    }

    static List<Page> parseIndex(byte[] body) throws IOException {
        try {
            JSONObject o = new JSONObject(new String(body, StandardCharsets.UTF_8));
            if (o.optInt("v") != 1 || !CommsTransport.CHAINMAIL_ADDRESS.equalsIgnoreCase(o.optString("address")))
                throw new IOException("Not a Mail archive index");
            JSONArray a = o.getJSONArray("pages");
            List<Page> out = new ArrayList<>();
            for (int i = 0; i < a.length(); i++) {
                JSONObject p = a.getJSONObject(i);
                String file = p.getString("file"), sha = p.getString("sha256");
                if (!PAGE_FILE.matcher(file).matches() || !SHA.matcher(sha).matches() || !file.equals("p-" + sha.substring(0, 16) + ".json"))
                    throw new IOException("Bad page entry");
                out.add(new Page(file, sha, p.optInt("from"), p.optInt("to"), p.optInt("count")));
            }
            return out;
        } catch (IOException e) { throw e; } catch (Exception e) { throw new IOException("Malformed archive index", e); }
    }

    static JSONArray parsePage(byte[] body, String sha256) throws IOException {
        if (!sha256.equals(Hex.to(sha(body)).toLowerCase())) throw new IOException("Archive page does not match its index");
        try {
            JSONArray in = new JSONObject(new String(body, StandardCharsets.UTF_8)).getJSONArray("coins");
            JSONArray out = new JSONArray();
            for (int i = 0; i < in.length(); i++) {
                JSONObject c = in.getJSONObject(i);
                String blob = c.optString("state99", "");
                if (!BLOB.matcher(blob).matches()) continue;
                JSONObject coin = new JSONObject();
                coin.put("coinid", c.optString("coinid", ""));
                coin.put("created", c.optString("created", "0"));
                coin.put("state", new JSONObject().put("99", blob));
                out.put(coin);
            }
            return out;
        } catch (Exception e) { throw new IOException("Malformed archive page", e); }
    }

    private static byte[] sha(byte[] b) {
        try { return MessageDigest.getInstance("SHA-256").digest(b); } catch (Exception e) { throw new IllegalStateException(e); }
    }

    /** HTTPS GET of one archive file on {@link #HOST}; never follows a redirect, refuses more than {@code max} bytes. */
    private static byte[] get(String file, int max) throws IOException {
        if (!file.equals("index.json") && !PAGE_FILE.matcher(file).matches()) throw new IOException("Not an archive file");
        URL url = new URL(BASE + file);
        if (!"https".equals(url.getProtocol()) || !HOST.equals(url.getHost())) throw new IOException("Archive host not allowed");
        HttpURLConnection c = (HttpURLConnection) url.openConnection();
        c.setInstanceFollowRedirects(false);
        c.setConnectTimeout(15000); c.setReadTimeout(30000);
        c.setUseCaches(false);
        try {
            int code = c.getResponseCode();
            if (code != 200) throw new IOException("Archive replied " + code);
            if (c.getContentLength() > max) throw new IOException("Archive file too large");
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > max) throw new IOException("Archive file too large");
                }
                return out.toByteArray();
            }
        } finally { c.disconnect(); }
    }

    private MailArchive() {}
}
