package ai.qwenwork.yachanwatch;

import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ResultReceiver;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "BackgroundMonitoring")
public final class BackgroundMonitoringPlugin extends Plugin {
    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(new JSObject().put("running", MonitoringService.isRunning()));
    }

    @PluginMethod
    public void start(PluginCall call) {
        sendCommand(call, true);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (!MonitoringService.isRunning()) {
            call.resolve(new JSObject().put("running", false));
            return;
        }
        sendCommand(call, false);
    }

    private void sendCommand(PluginCall call, boolean start) {
        Intent intent = new Intent(getContext(), MonitoringService.class);
        if (!start) intent.setAction(MonitoringService.ACTION_STOP);
        Handler handler = new Handler(Looper.getMainLooper());
        AtomicBoolean completed = new AtomicBoolean(false);
        Runnable timeout = () -> {
            if (!completed.compareAndSet(false, true)) return;
            getContext().stopService(new Intent(getContext(), MonitoringService.class));
            call.reject("Background monitoring service did not respond");
        };
        intent.putExtra(MonitoringService.RESULT, new ResultReceiver(handler) {
            @Override
            protected void onReceiveResult(int code, Bundle result) {
                if (!completed.compareAndSet(false, true)) return;
                handler.removeCallbacks(timeout);
                if (code == 0) {
                    call.resolve(new JSObject().put("running", start));
                } else {
                    String message = result == null ? null : result.getString(MonitoringService.ERROR);
                    call.reject(message == null ? "Could not start background monitoring" : message);
                }
            }
        });
        handler.postDelayed(timeout, 10000);
        try {
            ContextCompat.startForegroundService(getContext(), intent);
        } catch (RuntimeException error) {
            if (completed.compareAndSet(false, true)) {
                handler.removeCallbacks(timeout);
                call.reject("Could not change background monitoring: " + error.getMessage(), error);
            }
        }
    }
}
