package ai.qwenwork.yachanwatch;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

public class NativeTelegramSettingsViewTest {
    @Test
    public void pollTimeoutAcceptsOnlyWholeSecondsInSupportedRange() {
        assertEquals(0, NativeTelegramSettingsView.parsePollTimeout("0"));
        assertEquals(50, NativeTelegramSettingsView.parsePollTimeout("50"));
        assertThrows(IllegalArgumentException.class, () -> NativeTelegramSettingsView.parsePollTimeout("-1"));
        assertThrows(IllegalArgumentException.class, () -> NativeTelegramSettingsView.parsePollTimeout("51"));
        assertThrows(IllegalArgumentException.class, () -> NativeTelegramSettingsView.parsePollTimeout("2.5"));
    }

    @Test
    public void apiBaseRequiresHttpsAndRejectsEmbeddedCredentials() {
        assertEquals("https://example.com/api", NativeTelegramSettingsView.validateApiBase("https://example.com/api"));
        assertThrows(IllegalArgumentException.class, () -> NativeTelegramSettingsView.validateApiBase("http://example.com"));
        assertThrows(IllegalArgumentException.class, () -> NativeTelegramSettingsView.validateApiBase("https://user:pass@example.com"));
        assertThrows(IllegalArgumentException.class, () -> NativeTelegramSettingsView.validateApiBase("https://example.com/?token=secret"));
        assertThrows(IllegalArgumentException.class, () -> NativeTelegramSettingsView.validateApiBase("https://"));
    }

    @Test
    public void actionErrorsReportStatusWithoutEchoingCredentials() {
        assertEquals("操作失败（HTTP 401）：请检查 Token。", NativeTelegramSettingsView.actionFailure(401));
        assertEquals("操作失败：请检查 Token、Chat ID、指令设置和网络。", NativeTelegramSettingsView.actionFailure(0));
    }
}
