package ai.qwenwork.yachanwatch;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.ResultReceiver;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

public final class MonitoringService extends Service {
    static final String CHANNEL_ID = "background_monitoring";
    static final String RESULT = "result";
    static final String ERROR = "error";
    static final String ACTION_STOP = "ai.qwenwork.yachanwatch.STOP_MONITORING";
    private static final String TAG = "MonitoringService";
    private static final int NOTIFICATION_ID = 4211;
    private static volatile boolean running;
    private PowerManager.WakeLock wakeLock;

    static boolean isRunning() {
        return running;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ResultReceiver receiver = intent == null ? null : intent.getParcelableExtra(RESULT);
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            releaseResources();
            stopForeground(true);
            stopSelf(startId);
            if (receiver != null) receiver.send(0, null);
            return START_NOT_STICKY;
        }
        try {
            if (!running) {
                NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    manager.createNotificationChannel(new NotificationChannel(
                        CHANNEL_ID, getString(R.string.monitoring_channel), NotificationManager.IMPORTANCE_LOW));
                    NotificationChannel channel = manager.getNotificationChannel(CHANNEL_ID);
                    if (channel == null || channel.getImportance() == NotificationManager.IMPORTANCE_NONE) {
                        throw new IllegalStateException(getString(R.string.monitoring_notifications_disabled));
                    }
                }
                if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
                    throw new IllegalStateException(getString(R.string.monitoring_notifications_disabled));
                }
                Intent open = new Intent(this, MainActivity.class);
                PendingIntent pending = PendingIntent.getActivity(this, 0, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                    .setSmallIcon(android.R.drawable.ic_popup_sync)
                    .setContentTitle(getString(R.string.monitoring_notification_title))
                    .setContentText(getString(R.string.monitoring_notification_text))
                    .setContentIntent(pending)
                    .setOngoing(true)
                    .setPriority(NotificationCompat.PRIORITY_LOW)
                    .build();
                startForeground(NOTIFICATION_ID, notification);
                PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, getPackageName() + ":monitoring");
                wakeLock.acquire();
                running = true;
            }
            if (receiver != null) receiver.send(0, null);
        } catch (RuntimeException error) {
            Log.e(TAG, "Could not start background monitoring", error);
            Bundle result = new Bundle();
            result.putString(ERROR, error.getMessage());
            if (receiver != null) receiver.send(1, result);
            stopSelf(startId);
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        releaseResources();
        super.onDestroy();
    }

    private void releaseResources() {
        running = false;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
