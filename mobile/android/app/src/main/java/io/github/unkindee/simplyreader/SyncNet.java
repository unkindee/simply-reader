package io.github.unkindee.simplyreader;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Sync's HTTPS calls (src/shared/sync.mjs decides what to send): only to Dropbox's API hosts,
 * redirects refused. A request body is text or a piece of a file in private storage; a response
 * can be streamed into a file there. Also the SHA-256 of a stored file (books are matched by it).
 */
final class SyncNet {

    static final List<String> HOSTS = Arrays.asList("api.dropboxapi.com", "content.dropboxapi.com", "notify.dropboxapi.com");

    static final class Response {
        int status;
        Map<String, String> headers = new HashMap<>();
        String text = "";
    }

    /** The file being sent couldn't be read: that file's failure, not the connection's, so sync
     *  goes on with the next one (rejected as LOCAL_FILE) */
    static final class LocalFileException extends IOException {
        LocalFileException(String message, Throwable cause) { super(message, cause); }
    }

    private SyncNet() {}

    private static RandomAccessFile openLocal(File f, long offset) throws IOException {
        RandomAccessFile in = null;
        try {
            in = new RandomAccessFile(f, "r");
            in.seek(offset);
            return in;
        } catch (IOException e) {
            if (in != null) try { in.close(); } catch (IOException ignored) {}
            throw new LocalFileException(e.getMessage(), e);
        }
    }

    private static int readLocal(RandomAccessFile in, byte[] buf, int len) throws IOException {
        try { return in.read(buf, 0, len); } catch (IOException e) { throw new LocalFileException(e.getMessage(), e); }
    }

    static Response post(String url, Map<String, String> headers, byte[] body, File bodyFile, long offset, long length,
                         File saveTo, int timeoutMs) throws IOException {
        URL u = new URL(url);
        if (!"https".equals(u.getProtocol()) || u.getPort() != -1 || !HOSTS.contains(u.getHost())) throw new IOException("Host not allowed");
        HttpURLConnection c = (HttpURLConnection) u.openConnection();
        try {
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(20000);
            c.setReadTimeout(Math.max(timeoutMs, 60000)); // between two pieces of data
            c.setRequestMethod("POST");
            c.setRequestProperty("User-Agent", Net.UA);
            for (Map.Entry<String, String> h : headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
            c.setDoOutput(true);
            long size = bodyFile != null ? length : body != null ? body.length : 0;
            c.setFixedLengthStreamingMode(size);
            try (OutputStream out = c.getOutputStream()) {
                if (bodyFile != null) {
                    try (RandomAccessFile in = openLocal(bodyFile, offset)) {
                        byte[] buf = new byte[256 * 1024];
                        long left = length;
                        while (left > 0) {
                            int n = readLocal(in, buf, (int) Math.min(buf.length, left));
                            if (n <= 0) throw new LocalFileException("The file changed while it was being sent", null);
                            out.write(buf, 0, n);
                            left -= n;
                        }
                    }
                } else if (body != null) out.write(body);
            }
            Response r = new Response();
            r.status = c.getResponseCode();
            for (Map.Entry<String, List<String>> h : c.getHeaderFields().entrySet()) {
                if (h.getKey() != null && !h.getValue().isEmpty()) r.headers.put(h.getKey().toLowerCase(Locale.ROOT), h.getValue().get(0));
            }
            InputStream in = r.status >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in == null) return r;
            try (InputStream s = in) {
                if (saveTo != null && r.status == 200) {
                    File dir = saveTo.getParentFile();
                    if (dir != null && !dir.isDirectory()) dir.mkdirs();
                    try (FileOutputStream out = new FileOutputStream(saveTo)) {
                        byte[] buf = new byte[256 * 1024];
                        int n;
                        while ((n = s.read(buf)) > 0) out.write(buf, 0, n);
                        out.getFD().sync();
                    } catch (IOException e) {
                        saveTo.delete();
                        throw e;
                    }
                } else {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    long total = 0;
                    while ((n = s.read(buf)) > 0) {
                        total += n;
                        if (total > 64L * 1024 * 1024) throw new IOException("Response too large");
                        out.write(buf, 0, n);
                    }
                    r.text = new String(out.toByteArray(), StandardCharsets.UTF_8);
                }
            }
            return r;
        } finally {
            c.disconnect();
        }
    }

    static String sha256(File f) throws IOException {
        try (InputStream in = new FileInputStream(f)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[256 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
            StringBuilder sb = new StringBuilder();
            for (byte b : md.digest()) sb.append(String.format(Locale.ROOT, "%02x", b));
            return sb.toString();
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }
}
