package ai.qwenwork.yachanwatch;

import android.os.Bundle;
import android.content.Intent;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(LanSyncPlugin.class);
        registerPlugin(BackgroundMonitoringPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onDestroy() {
        stopService(new Intent(this, MonitoringService.class));
        super.onDestroy();
    }
}
