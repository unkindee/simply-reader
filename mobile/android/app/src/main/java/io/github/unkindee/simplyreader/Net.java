package io.github.unkindee.simplyreader;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.regex.Pattern;

/**
 * The only network access the app has, the same as on desktop: dictionary and Wikipedia
 * look-ups, book details and cover images, each from a fixed list of hosts over HTTPS. The
 * window itself can't reach the network (its content policy has no remote hosts), so it asks
 * here. Redirects are followed by hand and every hop must stay on the list.
 */
final class Net {

    static final String UA = "SimplyReader/1.0 (e-book reader; Android)";

    // look-ups and book details (JSON)
    private static final Pattern JSON_HOSTS = Pattern.compile("^(en\\.wiktionary\\.org|[a-z]{2,3}\\.wikipedia\\.org|itunes\\.apple\\.com|openlibrary\\.org|api\\.github\\.com)$");
    // cover images; Open Library's covers are served from the Internet Archive
    private static final Pattern IMAGE_HOSTS = Pattern.compile("^(is\\d+-ssl\\.mzstatic\\.com|covers\\.openlibrary\\.org)$");
    private static final Pattern IMAGE_REDIRECT_HOSTS = Pattern.compile("^(is\\d+-ssl\\.mzstatic\\.com|covers\\.openlibrary\\.org|archive\\.org|ia\\d+\\.us\\.archive\\.org)$");

    // app updates (Updater.java): a release file starts on github.com and is served from GitHub's
    // file hosts
    private static final Pattern DOWNLOAD_START = Pattern.compile("^github\\.com$");
    private static final Pattern DOWNLOAD_HOSTS = Pattern.compile("^(github\\.com|objects\\.githubusercontent\\.com|release-assets\\.githubusercontent\\.com)$");

    interface Progress { void at(long done, long total); }

    static final class Response {
        int status;
        String type;
        byte[] body;
    }

    private Net() {}

    static boolean allowed(String url, boolean image) {
        try {
            URL u = new URL(url);
            return "https".equals(u.getProtocol()) && u.getPort() == -1 && (image ? IMAGE_HOSTS : JSON_HOSTS).matcher(u.getHost()).matches();
        } catch (Exception e) {
            return false;
        }
    }

    static Response get(String url, boolean image) throws IOException {
        if (!allowed(url, image)) throw new IOException("Host not allowed");
        Pattern hops = image ? IMAGE_REDIRECT_HOSTS : JSON_HOSTS;
        long max = image ? 20L * 1024 * 1024 : 5L * 1024 * 1024;
        URL u = new URL(url);
        // 20 s in all, as on desktop: across redirects, and for a response that trickles in
        long deadline = System.currentTimeMillis() + 20000;
        for (int hop = 0; hop < 6; hop++) {
            int left = (int) (deadline - System.currentTimeMillis());
            if (left <= 0) throw new IOException("The request took too long");
            HttpURLConnection c = (HttpURLConnection) u.openConnection();
            try {
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(Math.min(15000, left));
                c.setReadTimeout(left);
                c.setRequestProperty("User-Agent", UA);
                c.setRequestProperty("Api-User-Agent", UA);
                c.setRequestProperty("Accept", image ? "image/*" : "application/json");
                int status = c.getResponseCode();
                if (status >= 300 && status < 400) {
                    String loc = c.getHeaderField("Location");
                    if (loc == null) throw new IOException("Redirect without a location");
                    URL next = new URL(u, loc);
                    if (!"https".equals(next.getProtocol()) || next.getPort() != -1 || !hops.matcher(next.getHost()).matches())
                        throw new IOException("Redirect to a host that isn’t allowed");
                    u = next;
                    continue;
                }
                Response r = new Response();
                r.status = status;
                r.type = c.getContentType();
                if (status >= 200 && status < 300) {
                    long len = c.getContentLengthLong();
                    if (len > max) throw new IOException("Response too large");
                    try (InputStream in = c.getInputStream()) {
                        ByteArrayOutputStream out = new ByteArrayOutputStream();
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        long total = 0;
                        while ((n = in.read(buf)) > 0) {
                            total += n;
                            if (total > max) throw new IOException("Response too large");
                            if (System.currentTimeMillis() > deadline) throw new IOException("The request took too long");
                            out.write(buf, 0, n);
                        }
                        r.body = out.toByteArray();
                    }
                }
                return r;
            } finally {
                c.disconnect();
            }
        }
        throw new IOException("Too many redirects");
    }

    /**
     * A file from a GitHub release into dest, at most max bytes, followed across redirects that
     * stay on GitHub's hosts. Up to 10 minutes in all, and 30 s without a byte.
     */
    static void download(String url, File dest, long max, Progress progress) throws IOException {
        URL u = new URL(url);
        if (!"https".equals(u.getProtocol()) || u.getPort() != -1 || !DOWNLOAD_START.matcher(u.getHost()).matches())
            throw new IOException("Host not allowed");
        long deadline = System.currentTimeMillis() + 10 * 60 * 1000;
        for (int hop = 0; hop < 6; hop++) {
            HttpURLConnection c = (HttpURLConnection) u.openConnection();
            try {
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(15000);
                c.setReadTimeout(30000);
                c.setRequestProperty("User-Agent", UA);
                int status = c.getResponseCode();
                if (status >= 300 && status < 400) {
                    String loc = c.getHeaderField("Location");
                    if (loc == null) throw new IOException("Redirect without a location");
                    URL next = new URL(u, loc);
                    if (!"https".equals(next.getProtocol()) || next.getPort() != -1 || !DOWNLOAD_HOSTS.matcher(next.getHost()).matches())
                        throw new IOException("Redirect to a host that isn’t allowed");
                    u = next;
                    continue;
                }
                if (status == 404) throw new IOException("That version isn’t on GitHub");
                if (status < 200 || status >= 300) throw new IOException("GitHub answered " + status);
                long len = c.getContentLengthLong();
                if (len > max) throw new IOException("The download is too large");
                try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(dest)) {
                    byte[] buf = new byte[64 * 1024];
                    long total = 0;
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        total += n;
                        if (total > max) throw new IOException("The download is too large");
                        if (System.currentTimeMillis() > deadline) throw new IOException("The download took too long");
                        out.write(buf, 0, n);
                        if (progress != null) progress.at(total, len);
                    }
                    out.getFD().sync();
                }
                return;
            } finally {
                c.disconnect();
            }
        }
        throw new IOException("Too many redirects");
    }
}
