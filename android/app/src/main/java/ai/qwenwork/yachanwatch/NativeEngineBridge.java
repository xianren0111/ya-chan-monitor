package ai.qwenwork.yachanwatch;

import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/**
 * Calls the existing engine in the Capacitor WebView from native screens.
 * All callbacks run on the main thread.
 */
public final class NativeEngineBridge {
    public interface Callback {
        void onSuccess(Object value);
        void onFailure(String message);
    }

    private static final long POLL_MS = 100;
    private static final long TIMEOUT_MS = 30 * 60 * 1000;
    private final WebView webView;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Map<String, Callback> pending = new HashMap<>();
    private boolean closed;

    public NativeEngineBridge(WebView webView) {
        this.webView = webView;
    }

    public void call(String method, JSONArray args, Callback callback) {
        handler.post(() -> {
            if (closed) {
                callback.onFailure("Engine bridge is closed");
                return;
            }
            if (!isEnginePage()) {
                callback.onFailure("Engine page is not available");
                return;
            }
            String id = UUID.randomUUID().toString();
            pending.put(id, callback);
            String script = "(function(){try{"
                + "if(!window.YWNativeEngineBridge)throw new Error('Engine bridge is not ready');"
                + "window.YWNativeEngineBridge.start(" + JSONObject.quote(id) + ","
                + JSONObject.quote(method) + "," + (args == null ? "[]" : args.toString()) + ");"
                + "return JSON.stringify({ok:true});"
                + "}catch(e){return JSON.stringify({ok:false,error:String(e.message||e)});}})()";
            webView.evaluateJavascript(script, raw -> {
                if (!pending.containsKey(id)) return;
                try {
                    JSONObject result = readResult(raw);
                    if (!result.getBoolean("ok")) {
                        fail(id, result.optString("error", "Could not start engine request"));
                        return;
                    }
                    poll(id, SystemClock.uptimeMillis() + TIMEOUT_MS);
                } catch (JSONException e) {
                    fail(id, "Invalid engine response: " + e.getMessage());
                }
            });
        });
    }

    public void close() {
        handler.post(() -> {
            closed = true;
            for (String id : pending.keySet().toArray(new String[0])) {
                cancel(id);
                fail(id, "Engine bridge is closed");
            }
        });
    }

    private void poll(String id, long deadline) {
        if (!pending.containsKey(id)) return;
        if (!isEnginePage()) {
            fail(id, "Engine page is no longer available");
            return;
        }
        if (SystemClock.uptimeMillis() >= deadline) {
            cancel(id);
            fail(id, "Engine request timed out");
            return;
        }
        String script = "window.YWNativeEngineBridge ? window.YWNativeEngineBridge.take("
            + JSONObject.quote(id) + ") : null";
        webView.evaluateJavascript(script, raw -> {
            if (!pending.containsKey(id)) return;
            if ("null".equals(raw)) {
                handler.postDelayed(() -> poll(id, deadline), POLL_MS);
                return;
            }
            try {
                JSONObject result = readResult(raw);
                if (!result.getBoolean("ok")) {
                    fail(id, result.optString("error", "Engine request failed"));
                    return;
                }
                Callback callback = pending.remove(id);
                Object value = result.opt("value");
                callback.onSuccess(value == JSONObject.NULL ? null : value);
            } catch (JSONException e) {
                fail(id, "Invalid engine response: " + e.getMessage());
            }
        });
    }

    private JSONObject readResult(String raw) throws JSONException {
        JSONArray wrapper = new JSONArray("[" + raw + "]");
        return new JSONObject(wrapper.getString(0));
    }

    private void cancel(String id) {
        if (isEnginePage()) {
            webView.evaluateJavascript("window.YWNativeEngineBridge && window.YWNativeEngineBridge.cancel("
                + JSONObject.quote(id) + ")", null);
        }
    }

    private void fail(String id, String message) {
        Callback callback = pending.remove(id);
        if (callback != null) callback.onFailure(message);
    }

    private boolean isEnginePage() {
        String url = webView.getUrl();
        if (url == null) return false;
        Uri uri = Uri.parse(url);
        return "https".equals(uri.getScheme()) && "yachan.local".equals(uri.getHost())
            && (uri.getPort() == -1 || uri.getPort() == 443);
    }
}
