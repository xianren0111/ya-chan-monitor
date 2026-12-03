package ai.qwenwork.yachanwatch;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

public class NativePollingSettingsViewTest {
    @Test
    public void intervalValidationKeepsSourceMinimumAndTimerMaximum() {
        assertEquals(15000, NativePollingSettingsView.parseInterval("15", 15));
        assertEquals(2147483000, NativePollingSettingsView.parseInterval("2147483", 15));
        assertThrows(IllegalArgumentException.class, () -> NativePollingSettingsView.parseInterval("14", 15));
        assertThrows(IllegalArgumentException.class, () -> NativePollingSettingsView.parseInterval("2147484", 15));
        assertThrows(IllegalArgumentException.class, () -> NativePollingSettingsView.parseInterval("", 15));
        assertThrows(IllegalArgumentException.class, () -> NativePollingSettingsView.parseInterval("1.5", 15));
    }
}
