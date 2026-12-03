package ai.qwenwork.yachanwatch;

import java.util.Locale;

final class NativeFeedFilter {
    private NativeFeedFilter() {}

    static boolean matches(String source, String kind, String talent, String query,
                           String itemSource, String itemKind, boolean live, String itemTalent,
                           String title, String text, String author, String topics) {
        if (!"all".equals(source) && !source.equals(itemSource)
            && !("bilibili".equals(source) && ("bilibiliDynamic".equals(itemSource)
            || "bilibiliLive".equals(itemSource)))) return false;
        if ("live".equals(kind) && !itemKind.startsWith("live") && !live) return false;
        if (("post".equals(kind) || "video".equals(kind)) && !kind.equals(itemKind)) return false;
        if (!"all".equals(talent) && !talent.equals(itemTalent)) return false;
        String haystack = (title + " " + text + " " + author + " " + topics).toLowerCase(Locale.ROOT);
        return haystack.contains(query.trim().toLowerCase(Locale.ROOT));
    }
}
