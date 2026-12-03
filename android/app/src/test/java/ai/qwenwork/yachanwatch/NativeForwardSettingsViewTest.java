package ai.qwenwork.yachanwatch;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

public class NativeForwardSettingsViewTest {
    @Test
    public void rateMustBeAnIntegerInSupportedRange() {
        assertEquals(1, NativeForwardSettingsView.parseRate("1"));
        assertEquals(60, NativeForwardSettingsView.parseRate("60"));
        assertThrows(IllegalArgumentException.class, () -> NativeForwardSettingsView.parseRate("0"));
        assertThrows(IllegalArgumentException.class, () -> NativeForwardSettingsView.parseRate("61"));
        assertThrows(IllegalArgumentException.class, () -> NativeForwardSettingsView.parseRate("2.5"));
    }
}
