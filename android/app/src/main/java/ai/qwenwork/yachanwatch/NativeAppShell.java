package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.view.Menu;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;

import androidx.appcompat.view.ContextThemeWrapper;

import com.google.android.material.appbar.MaterialToolbar;
import com.google.android.material.bottomnavigation.BottomNavigationView;

/**
 * Material navigation shell for native pages. The existing WebView remains the
 * active UI until all pages are implemented.
 */
public final class NativeAppShell extends LinearLayout {
    public interface NavigationListener {
        void onDestinationSelected(int destination);
        void onCheckRequested();
    }

    public static final int FEED = 1;
    public static final int LIVE = 2;
    public static final int DIAGNOSTICS = 3;
    public static final int SETTINGS = 4;

    private final FrameLayout content;
    private final BottomNavigationView navigation;
    private final android.view.MenuItem check;

    public NativeAppShell(Context context, NavigationListener listener) {
        super(new ContextThemeWrapper(context, R.style.NativeMaterialTheme));
        Context themed = getContext();
        setOrientation(VERTICAL);

        MaterialToolbar toolbar = new MaterialToolbar(themed);
        toolbar.setTitle(R.string.app_name);
        check = toolbar.getMenu().add("立即检查");
        check.setShowAsAction(android.view.MenuItem.SHOW_AS_ACTION_ALWAYS);
        check.setOnMenuItemClickListener(item -> {
            listener.onCheckRequested();
            return true;
        });
        addView(toolbar, new LayoutParams(LayoutParams.MATCH_PARENT, dp(64)));

        content = new FrameLayout(themed);
        addView(content, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));

        navigation = new BottomNavigationView(themed);
        Menu menu = navigation.getMenu();
        menu.add(Menu.NONE, FEED, Menu.NONE, "信息流").setIcon(android.R.drawable.ic_menu_agenda);
        menu.add(Menu.NONE, LIVE, Menu.NONE, "直播").setIcon(android.R.drawable.ic_media_play);
        menu.add(Menu.NONE, DIAGNOSTICS, Menu.NONE, "诊断").setIcon(android.R.drawable.ic_menu_info_details);
        menu.add(Menu.NONE, SETTINGS, Menu.NONE, "设置").setIcon(android.R.drawable.ic_menu_preferences);
        navigation.setLabelVisibilityMode(BottomNavigationView.LABEL_VISIBILITY_LABELED);
        navigation.setOnItemSelectedListener(item -> {
            listener.onDestinationSelected(item.getItemId());
            return true;
        });
        addView(navigation, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
    }

    public void showPage(View page) {
        if (page.getParent() != null && page.getParent() != content) {
            throw new IllegalArgumentException("Page already has a parent");
        }
        content.removeAllViews();
        content.addView(page, new FrameLayout.LayoutParams(
            LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    }

    public void selectDestination(int destination) {
        if (navigation.getMenu().findItem(destination) == null) {
            throw new IllegalArgumentException("Unknown destination");
        }
        navigation.setSelectedItemId(destination);
    }

    public void setChecking(boolean checking) {
        check.setEnabled(!checking);
        check.setTitle(checking ? "检查中…" : "立即检查");
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
