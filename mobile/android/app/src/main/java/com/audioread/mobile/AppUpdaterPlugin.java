package com.audioread.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

@CapacitorPlugin(name = "AppUpdater")
public class AppUpdaterPlugin extends Plugin {

    private static final String ALLOWED_URL_PREFIX =
        "https://github.com/bambam1995/audiobook-reader/releases/";
    private static final String APK_FILENAME = "AudioRead-Update.apk";
    private static final String APK_TMP_FILENAME = "AudioRead-Update.apk.tmp";
    private static final OkHttpClient HTTP_CLIENT = new OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build();
    private static final ExecutorService DOWNLOAD_EXEC = Executors.newSingleThreadExecutor();

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        try {
            Context context = getContext();
            PackageManager pm = context.getPackageManager();
            String pkgName = context.getPackageName();
            PackageInfo pInfo = pm.getPackageInfo(pkgName, 0);
            boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O || pm.canRequestPackageInstalls();
            File cachedApk = new File(context.getCacheDir(), APK_FILENAME);

            JSObject ret = new JSObject();
            ret.put("versionName", pInfo.versionName != null ? pInfo.versionName : "1.0.0");
            ret.put("versionCode", PackageInfoCompat.getLongVersionCode(pInfo));
            ret.put("packageName", pkgName);
            ret.put("canInstallPackages", canInstall);
            ret.put("hasCachedApk", cachedApk.exists() && cachedApk.length() > 0);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Unable to read app info: " + e.getMessage());
        }
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        try {
            openUnknownSourcesSettings(getContext());
            JSObject ret = new JSObject();
            ret.put("opened", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Unable to open install permission settings: " + e.getMessage());
        }
    }

    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        String url = call.getString("url", "");
        if (url == null || !url.startsWith(ALLOWED_URL_PREFIX)) {
            call.reject("Invalid release URL.");
            return;
        }

        DOWNLOAD_EXEC.execute(() -> {
            Context context = getContext();
            File tmpFile = new File(context.getCacheDir(), APK_TMP_FILENAME);
            File apkFile = new File(context.getCacheDir(), APK_FILENAME);

            try {
                if (tmpFile.exists()) {
                    tmpFile.delete();
                }

                Request request = new Request.Builder()
                    .url(url)
                    .header("User-Agent", "AudioRead-Android-Updater")
                    .build();

                try (Response response = HTTP_CLIENT.newCall(request).execute()) {
                    if (!response.isSuccessful()) {
                        call.reject("Download failed with HTTP " + response.code());
                        return;
                    }
                    ResponseBody body = response.body();
                    if (body == null) {
                        call.reject("Download failed: empty response body.");
                        return;
                    }

                    long totalBytes = body.contentLength();
                    long downloadedBytes = 0;
                    long lastEmitMs = 0;

                    try (InputStream in = body.byteStream();
                         FileOutputStream out = new FileOutputStream(tmpFile)) {
                        byte[] buf = new byte[16384];
                        int read;
                        while ((read = in.read(buf)) != -1) {
                            out.write(buf, 0, read);
                            downloadedBytes += read;
                            long now = System.currentTimeMillis();
                            if (now - lastEmitMs >= 150) {
                                lastEmitMs = now;
                                emitProgress(downloadedBytes, totalBytes);
                            }
                        }
                        out.flush();
                    }

                    emitProgress(downloadedBytes, totalBytes > 0 ? totalBytes : downloadedBytes);
                }

                if (apkFile.exists() && !apkFile.delete()) {
                    call.reject("Unable to replace previous cached APK.");
                    return;
                }
                if (!tmpFile.renameTo(apkFile)) {
                    call.reject("Unable to finalize downloaded APK.");
                    return;
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                        && !context.getPackageManager().canRequestPackageInstalls()) {
                    openUnknownSourcesSettings(context);
                    JSObject ret = new JSObject();
                    ret.put("installed", false);
                    ret.put("needsPermission", true);
                    ret.put("downloaded", true);
                    call.resolve(ret);
                    return;
                }

                launchApkInstaller(context, apkFile);
                JSObject ret = new JSObject();
                ret.put("installed", true);
                ret.put("needsPermission", false);
                ret.put("downloaded", true);
                call.resolve(ret);
            } catch (Exception e) {
                if (tmpFile.exists()) {
                    tmpFile.delete();
                }
                call.reject("Download failed: " + (e.getMessage() != null ? e.getMessage() : "unknown error"));
            }
        });
    }

    @PluginMethod
    public void installCachedApk(PluginCall call) {
        try {
            Context context = getContext();
            File apkFile = new File(context.getCacheDir(), APK_FILENAME);
            if (!apkFile.exists() || apkFile.length() == 0) {
                call.reject("No downloaded update found.");
                return;
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && !context.getPackageManager().canRequestPackageInstalls()) {
                openUnknownSourcesSettings(context);
                JSObject ret = new JSObject();
                ret.put("installed", false);
                ret.put("needsPermission", true);
                call.resolve(ret);
                return;
            }

            launchApkInstaller(context, apkFile);
            JSObject ret = new JSObject();
            ret.put("installed", true);
            ret.put("needsPermission", false);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Install failed: " + e.getMessage());
        }
    }

    private void emitProgress(long downloadedBytes, long totalBytes) {
        int percent = totalBytes > 0
            ? (int) Math.min(100, Math.round((downloadedBytes * 100.0) / totalBytes))
            : -1;
        JSObject prog = new JSObject();
        prog.put("percent", percent);
        prog.put("downloadedBytes", downloadedBytes);
        prog.put("totalBytes", totalBytes);
        notifyListeners("downloadProgress", prog);
    }

    private void openUnknownSourcesSettings(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent permIntent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + context.getPackageName())
            );
            permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(permIntent);
        }
    }

    private void launchApkInstaller(Context context, File apkFile) {
        Uri apkUri = FileProvider.getUriForFile(
            context,
            context.getPackageName() + ".fileprovider",
            apkFile
        );
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
    }
}
