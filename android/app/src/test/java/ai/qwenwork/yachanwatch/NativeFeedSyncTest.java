package ai.qwenwork.yachanwatch;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

public class NativeFeedSyncTest {
    @Test
    public void syncDaysMustBeWholeDaysWithinEngineLimit() {
        assertEquals(1, NativeFeedView.parseSyncDays("1"));
        assertEquals(365, NativeFeedView.parseSyncDays("365"));
        assertThrows(IllegalArgumentException.class, () -> NativeFeedView.parseSyncDays("0"));
        assertThrows(IllegalArgumentException.class, () -> NativeFeedView.parseSyncDays("366"));
        assertThrows(IllegalArgumentException.class, () -> NativeFeedView.parseSyncDays("1.5"));
    }
}
