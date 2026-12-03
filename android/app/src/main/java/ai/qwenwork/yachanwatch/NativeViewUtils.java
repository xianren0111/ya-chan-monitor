package ai.qwenwork.yachanwatch;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.widget.TextView;

import java.text.DateFormat;
import java.util.Date;

final class NativeViewUtils {
    private NativeViewUtils() {}

    static String formatTime(long time, String unknown) {
        return time > 0 ? DateFormat.getDateTimeInstance().format(new Date(time)) : unknown;
    }

    static void openLink(Context context, String url, TextView message) {
        Uri uri = Uri.parse(url);
        if (!"https".equalsIgnoreCase(uri.getScheme()) && !"http".equalsIgnoreCase(uri.getScheme())) {
            message.setText("无法打开非 HTTP 链接");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (ActivityNotFoundException e) {
            message.setText("没有可打开链接的应用");
        }
    }
}
