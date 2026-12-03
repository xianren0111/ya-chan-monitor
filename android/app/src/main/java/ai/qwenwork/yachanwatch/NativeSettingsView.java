package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;

/** Navigation between implemented native settings sections. */
public final class NativeSettingsView extends LinearLayout {
    private final FrameLayout content;
    private final LinearLayout home;
    private final LinearLayout header;
    private final TextView title;
    private final NativeMonitorSettingsView monitors;
    private final NativePeopleSettingsView people;
    private final NativePollingSettingsView polling;
    private final NativeTelegramSettingsView telegram;
    private final NativeForwardSettingsView forward;
    private View page;
    private boolean pollingLoaded;
    private boolean telegramLoaded;
    private boolean forwardLoaded;
    private boolean peopleLoaded;

    public NativeSettingsView(Context context, NativeEngineBridge engine) {
        super(context);
        setOrientation(VERTICAL);
        header = new LinearLayout(context);
        header.setOrientation(HORIZONTAL);
        MaterialButton back = new MaterialButton(context);
        back.setText("返回");
        back.setOnClickListener(v -> showHome());
        header.addView(back);
        title = new TextView(context);
        title.setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleMedium);
        header.addView(title, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        MaterialButton reload = new MaterialButton(context);
        reload.setText("重新读取");
        reload.setOnClickListener(v -> confirmReload());
        header.addView(reload);
        addView(header);

        content = new FrameLayout(context);
        addView(content, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));
        monitors = new NativeMonitorSettingsView(context, engine);
        people = new NativePeopleSettingsView(context, engine);
        polling = new NativePollingSettingsView(context, engine);
        telegram = new NativeTelegramSettingsView(context, engine);
        forward = new NativeForwardSettingsView(context, engine);
        home = new LinearLayout(context);
        home.setOrientation(VERTICAL);
        int padding = dp(12);
        home.setPadding(padding, padding, padding, padding);
        addSection("监控人员", () -> {
            showPage(people, "监控人员");
            if (!peopleLoaded) {
                peopleLoaded = true;
                people.refresh();
            }
        });
        addSection("监控链接", () -> {
            showPage(monitors, "监控链接");
            monitors.refresh();
        });
        addSection("来源与轮询间隔", () -> {
            showPage(polling, "来源与轮询间隔");
            if (!pollingLoaded) {
                pollingLoaded = true;
                polling.refresh();
            }
        });
        addSection("Telegram 机器人", () -> {
            showPage(telegram, "Telegram 机器人");
            if (!telegramLoaded) {
                telegramLoaded = true;
                telegram.refresh();
            }
        });
        addSection("远程推送", () -> {
            showPage(forward, "远程推送");
            if (!forwardLoaded) {
                forwardLoaded = true;
                forward.refresh();
            }
        });
        TextView notice = new TextView(context);
        notice.setText("其他设置仍在迁移中。");
        home.addView(notice);
        showHome();
    }

    public boolean back() {
        if (page == home) return false;
        showHome();
        return true;
    }

    private void addSection(String name, Runnable open) {
        MaterialButton button = new MaterialButton(getContext());
        button.setText(name);
        button.setOnClickListener(v -> open.run());
        home.addView(button, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
    }

    private void showHome() {
        header.setVisibility(GONE);
        replace(home);
    }

    private void showPage(View view, String name) {
        title.setText(name);
        header.setVisibility(VISIBLE);
        replace(view);
    }

    private void replace(View view) {
        content.removeAllViews();
        if (view.getParent() != null) {
            throw new IllegalStateException("Settings page already has a parent");
        }
        page = view;
        content.addView(view, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private void confirmReload() {
        if (page == monitors) {
            monitors.refresh();
            return;
        }
        new MaterialAlertDialogBuilder(getContext())
            .setTitle("重新读取设置？")
            .setMessage("未保存的更改将被丢弃。")
            .setNegativeButton("取消", null)
            .setPositiveButton("重新读取", (dialog, which) -> {
                if (page == polling) polling.refresh();
                if (page == telegram) telegram.refresh();
                if (page == forward) forward.refresh();
                if (page == people) people.refresh();
            }).show();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
