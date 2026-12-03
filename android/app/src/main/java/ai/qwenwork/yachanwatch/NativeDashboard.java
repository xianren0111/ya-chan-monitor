package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.widget.LinearLayout;

import com.google.android.material.snackbar.Snackbar;

import org.json.JSONArray;
import org.json.JSONObject;

/** Connects native pages while retaining the existing WebView engine. */
public final class NativeDashboard extends LinearLayout {
    private static final long REFRESH_MS = 30000;
    private final NativeEngineBridge engine;
    private final NativeAppShell shell;
    private final NativeFeedView feed;
    private final NativeLiveView live;
    private final NativeDiagnosticsView diagnostics;
    private final NativeSettingsView settings;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private int destination = NativeAppShell.FEED;
    private boolean started;
    private boolean checking;
    private final Runnable refreshTask = new Runnable() {
        @Override public void run() {
            if (!started) return;
            refreshCurrent();
            handler.postDelayed(this, REFRESH_MS);
        }
    };

    public NativeDashboard(Context context, NativeEngineBridge engine) {
        super(context);
        this.engine = engine;
        setOrientation(VERTICAL);
        shell = new NativeAppShell(context, new NativeAppShell.NavigationListener() {
            @Override public void onDestinationSelected(int selected) { showDestination(selected); }
            @Override public void onCheckRequested() { checkAll(); }
        });
        Context themed = shell.getContext();
        feed = new NativeFeedView(themed, engine);
        live = new NativeLiveView(themed, engine);
        diagnostics = new NativeDiagnosticsView(themed, engine);
        settings = new NativeSettingsView(themed, engine);
        addView(shell, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
        shell.showPage(feed);
    }

    public void start() {
        if (started) return;
        started = true;
        refreshCurrent();
        handler.postDelayed(refreshTask, REFRESH_MS);
    }

    public void stop() {
        started = false;
        handler.removeCallbacks(refreshTask);
    }

    public boolean back() {
        if (destination == NativeAppShell.SETTINGS && settings.back()) return true;
        if (destination != NativeAppShell.FEED) {
            shell.selectDestination(NativeAppShell.FEED);
            return true;
        }
        return false;
    }

    private void showDestination(int selected) {
        destination = selected;
        switch (selected) {
            case NativeAppShell.FEED: shell.showPage(feed); break;
            case NativeAppShell.LIVE: shell.showPage(live); break;
            case NativeAppShell.DIAGNOSTICS: shell.showPage(diagnostics); break;
            case NativeAppShell.SETTINGS: shell.showPage(settings); break;
            default: throw new IllegalArgumentException("Unknown destination");
        }
        if (started) refreshCurrent();
    }

    private void refreshCurrent() {
        switch (destination) {
            case NativeAppShell.FEED: feed.refresh(); break;
            case NativeAppShell.LIVE: live.refresh(); break;
            case NativeAppShell.DIAGNOSTICS: diagnostics.refresh(); break;
            case NativeAppShell.SETTINGS: break;
            default: throw new IllegalStateException("Unknown destination");
        }
    }

    private void checkAll() {
        if (checking) return;
        checking = true;
        shell.setChecking(true);
        engine.call("check", new JSONArray().put("all"), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                checking = false;
                shell.setChecking(false);
                if (!(value instanceof JSONObject)) {
                    Snackbar.make(shell, "检查结果格式无效", Snackbar.LENGTH_LONG).show();
                    return;
                }
                Snackbar.make(shell, "检查完成；来源状态请查看诊断。", Snackbar.LENGTH_LONG).show();
                if (started) refreshCurrent();
            }

            @Override
            public void onFailure(String error) {
                checking = false;
                shell.setChecking(false);
                Snackbar.make(shell, "检查失败：" + error, Snackbar.LENGTH_LONG).show();
            }
        });
    }
}
