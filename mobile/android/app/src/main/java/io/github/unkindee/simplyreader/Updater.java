package io.github.unkindee.simplyreader;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.net.Uri;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Updating the app from the library's "Update" button: the release APK of a version is
 * downloaded from GitHub (only from there, see Net.download), checked against the release's
 * SHA256SUMS.txt and against this app (same package, not older, signed with this app's key),
 * then handed to Android's installer, which asks the user and keeps the library. Android also
 * refuses an APK signed with another key; the check here only says so clearly.
 */
final class Updater {

    private static final String RELEASES = "https://github.com/unkindee/simply-reader/releases/download/v";
    private static final Pattern VERSION = Pattern.compile("^\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}$");
    private static final Pattern APK_NAME = Pattern.compile("^SimplyReader-(\\d{1,4}\\.\\d{1,4}\\.\\d{1,4})\\.apk$");
    static final String DIR = "updates"; // in the cache folder; shared with the installer (res/xml/update_paths.xml)

    private Updater() {}

    /** Downloads and checks the APK of a version; returns it, ready for install(). */
    static File fetch(Context ctx, String version, Net.Progress progress) throws Exception {
        if (version == null || !VERSION.matcher(version).matches()) throw new IOException("Not a version number");
        File dir = new File(ctx.getCacheDir(), DIR);
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("Couldn’t make room for the download");
        String name = "SimplyReader-" + version + ".apk";

        File sums = new File(dir, "SHA256SUMS.txt");
        Net.download(RELEASES + version + "/SHA256SUMS.txt", sums, 64 * 1024, null);
        String expected = null;
        for (String line : new String(Files.readAllBytes(sums.toPath()), StandardCharsets.UTF_8).split("\n")) {
            Matcher m = Pattern.compile("^([0-9a-f]{64}) [ *](.+?)\\s*$").matcher(line.trim());
            if (m.matches() && m.group(2).equals(name)) expected = m.group(1);
        }
        sums.delete();
        if (expected == null) throw new IOException("This release has no Android app");

        // a copy already downloaded (an install that was cancelled) is used again
        File apk = new File(dir, name);
        if (!(apk.isFile() && expected.equals(sha256(apk)))) {
            File part = new File(dir, name + ".part");
            Net.download(RELEASES + version + "/" + name, part, 200L * 1024 * 1024, progress);
            if (!expected.equals(sha256(part))) {
                part.delete();
                throw new IOException("The download was damaged. Try again.");
            }
            if (apk.exists()) apk.delete();
            if (!part.renameTo(apk)) throw new IOException("Couldn’t keep the download");
        }
        check(ctx, apk);
        return apk;
    }

    private static void check(Context ctx, File apk) throws Exception {
        PackageManager pm = ctx.getPackageManager();
        PackageInfo got = pm.getPackageArchiveInfo(apk.getPath(), PackageManager.GET_SIGNING_CERTIFICATES);
        if (got == null || !ctx.getPackageName().equals(got.packageName)) throw new IOException("The download isn’t Simply Reader");
        PackageInfo self = pm.getPackageInfo(ctx.getPackageName(), 0);
        if (got.getLongVersionCode() < self.getLongVersionCode()) throw new IOException("The download is an older version");
        SigningInfo si = got.signingInfo;
        if (si != null) {
            Signature[] certs = si.hasMultipleSigners() ? si.getApkContentsSigners() : si.getSigningCertificateHistory();
            // the key it's signed with now: the last of its history
            Signature current = certs != null && certs.length > 0 ? certs[certs.length - 1] : null;
            if (current == null || !pm.hasSigningCertificate(ctx.getPackageName(), current.toByteArray(), PackageManager.CERT_INPUT_RAW_X509))
                throw new IOException("The download isn’t signed with Simply Reader’s key");
        }
    }

    /** Android's installer for a checked APK: it asks the user, then replaces the app. */
    static void install(Context ctx, File apk) {
        Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".updates", apk);
        Intent i = new Intent(Intent.ACTION_VIEW);
        i.setDataAndType(uri, "application/vnd.android.package-archive");
        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(i);
    }

    /** At start: downloads of this version or older are done with; a newer one waits for its install. */
    static void removeOld(Context ctx) {
        File[] kids = new File(ctx.getCacheDir(), DIR).listFiles();
        if (kids == null) return;
        long installed;
        try {
            installed = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).getLongVersionCode();
        } catch (PackageManager.NameNotFoundException e) {
            return;
        }
        for (File k : kids) {
            Matcher m = APK_NAME.matcher(k.getName());
            if (!m.matches() || code(m.group(1)) <= installed) k.delete();
        }
    }

    // versionCode as the build makes it from the version: major*10000 + minor*100 + patch
    private static long code(String version) {
        String[] p = version.split("\\.");
        return Long.parseLong(p[0]) * 10000 + Long.parseLong(p[1]) * 100 + Long.parseLong(p[2]);
    }

    private static String sha256(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format("%02x", b));
        return sb.toString();
    }
}
