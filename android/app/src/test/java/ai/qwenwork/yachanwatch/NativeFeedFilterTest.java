package ai.qwenwork.yachanwatch;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class NativeFeedFilterTest {
    private boolean matches(String source, String kind, String talent, String query,
                            String itemSource, String itemKind, boolean live, String itemTalent) {
        return NativeFeedFilter.matches(source, kind, talent, query, itemSource, itemKind, live,
            itemTalent, "Stream title", "Body", "Kanoa", "TestTopic");
    }

    @Test
    public void bilibiliFilterIncludesDynamicAndLiveButNotOtherPlatforms() {
        assertTrue(matches("bilibili", "all", "all", "", "bilibiliDynamic", "post", false, ""));
        assertTrue(matches("bilibili", "all", "all", "", "bilibiliLive", "live_start", true, ""));
        assertFalse(matches("bilibili", "all", "all", "", "youtube", "video", false, ""));
    }

    @Test
    public void liveFilterIncludesEventsAndItemsMarkedLive() {
        assertTrue(matches("all", "live", "all", "", "youtube", "live_end", false, ""));
        assertTrue(matches("all", "live", "all", "", "youtube", "video", true, ""));
        assertFalse(matches("all", "live", "all", "", "youtube", "video", false, ""));
    }

    @Test
    public void filtersCombineTalentKindAndCaseInsensitiveTopicSearch() {
        assertTrue(matches("all", "post", "kanoa", "  TESTtopic  ", "twitter", "post", false, "kanoa"));
        assertFalse(matches("all", "video", "kanoa", "testtopic", "twitter", "post", false, "kanoa"));
        assertFalse(matches("all", "post", "other", "testtopic", "twitter", "post", false, "kanoa"));
        assertFalse(matches("all", "post", "kanoa", "missing", "twitter", "post", false, "kanoa"));
    }
}
