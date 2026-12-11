package com.audioread.mobile;

import android.util.Base64;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

@CapacitorPlugin(name = "EdgeTts")
public class EdgeTtsPlugin extends Plugin {

    private static final byte[] AUDIO_DELIM = "Path:audio\r\n".getBytes(StandardCharsets.US_ASCII);
    private static final OkHttpClient HTTP_CLIENT = new OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .callTimeout(35, TimeUnit.SECONDS)
        .build();
    private static final ScheduledExecutorService TIMEOUT_EXEC = Executors.newSingleThreadScheduledExecutor();

    @PluginMethod
    public void synthesize(PluginCall call) {
        String url = call.getString("url", "");
        String origin = call.getString("origin", "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold");
        String userAgent = call.getString(
            "userAgent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"
        );
        String configMessage = call.getString("configMessage", "");
        String ssmlMessage = call.getString("ssmlMessage", "");

        if (url == null || url.isEmpty() || configMessage == null || ssmlMessage == null) {
            call.reject("Missing Edge TTS synthesis parameters.");
            return;
        }

        Request request = new Request.Builder()
            .url(url)
            .header("Origin", origin)
            .header("User-Agent", userAgent)
            .build();

        ByteArrayOutputStream audioOut = new ByteArrayOutputStream();
        AtomicBoolean settled = new AtomicBoolean(false);
        final WebSocket[] wsRef = new WebSocket[1];

        ScheduledFuture<?> timeoutTask = TIMEOUT_EXEC.schedule(() -> {
            if (settled.compareAndSet(false, true)) {
                WebSocket ws = wsRef[0];
                if (ws != null) {
                    try { ws.cancel(); } catch (Exception ignored) {}
                }
                call.reject("Microsoft Edge TTS timed out after 30s.");
            }
        }, 30, TimeUnit.SECONDS);

        wsRef[0] = HTTP_CLIENT.newWebSocket(request, new WebSocketListener() {
            @Override
            public void onOpen(@NonNull WebSocket webSocket, @NonNull Response response) {
                try {
                    webSocket.send(configMessage);
                    webSocket.send(ssmlMessage);
                } catch (Exception ex) {
                    if (settled.compareAndSet(false, true)) {
                        timeoutTask.cancel(false);
                        call.reject("Failed sending Edge TTS payload: " + ex.getMessage());
                    }
                }
            }

            @Override
            public void onMessage(@NonNull WebSocket webSocket, @NonNull String text) {
                if (text.contains("Path:turn.end")) {
                    if (settled.compareAndSet(false, true)) {
                        timeoutTask.cancel(false);
                        byte[] mp3 = audioOut.toByteArray();
                        try { webSocket.close(1000, "done"); } catch (Exception ignored) {}
                        if (mp3.length < 128) {
                            call.reject("Edge TTS returned empty audio.");
                            return;
                        }
                        JSObject ret = new JSObject();
                        ret.put("audioBase64", Base64.encodeToString(mp3, Base64.NO_WRAP));
                        call.resolve(ret);
                    }
                }
            }

            @Override
            public void onMessage(@NonNull WebSocket webSocket, @NonNull ByteString bytes) {
                byte[] frame = bytes.toByteArray();
                int idx = indexOf(frame, AUDIO_DELIM);
                if (idx >= 0) {
                    int start = idx + AUDIO_DELIM.length;
                    if (start < frame.length) {
                        synchronized (audioOut) {
                            audioOut.write(frame, start, frame.length - start);
                        }
                    }
                }
            }

            @Override
            public void onClosing(@NonNull WebSocket webSocket, int code, @NonNull String reason) {
                if (settled.compareAndSet(false, true)) {
                    timeoutTask.cancel(false);
                    byte[] mp3 = audioOut.toByteArray();
                    if (mp3.length >= 128) {
                        JSObject ret = new JSObject();
                        ret.put("audioBase64", Base64.encodeToString(mp3, Base64.NO_WRAP));
                        call.resolve(ret);
                    } else {
                        call.reject("Edge TTS stream closed early (" + code + "): " + reason);
                    }
                }
            }

            @Override
            public void onClosed(@NonNull WebSocket webSocket, int code, @NonNull String reason) {
                if (settled.compareAndSet(false, true)) {
                    timeoutTask.cancel(false);
                    byte[] mp3 = audioOut.toByteArray();
                    if (mp3.length >= 128) {
                        JSObject ret = new JSObject();
                        ret.put("audioBase64", Base64.encodeToString(mp3, Base64.NO_WRAP));
                        call.resolve(ret);
                    } else {
                        call.reject("Edge TTS connection closed before audio completed.");
                    }
                }
            }

            @Override
            public void onFailure(@NonNull WebSocket webSocket, @NonNull Throwable t, @Nullable Response response) {
                if (settled.compareAndSet(false, true)) {
                    timeoutTask.cancel(false);
                    call.reject("Edge TTS network error: " + (t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName()));
                }
            }
        });
    }

    private static int indexOf(byte[] haystack, byte[] needle) {
        if (needle.length == 0 || haystack.length < needle.length) return -1;
        outer:
        for (int i = 0; i <= haystack.length - needle.length; i++) {
            for (int j = 0; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) continue outer;
            }
            return i;
        }
        return -1;
    }
}
