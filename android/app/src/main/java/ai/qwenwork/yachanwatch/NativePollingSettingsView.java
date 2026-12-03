package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.text.InputType;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.materialswitch.MaterialSwitch;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Source enablement and polling intervals for the native settings screen. */
public final class NativePollingSettingsView extends ScrollView {
    private static final String[] KEYS = {
        "twitter", "bilibiliDynamic", "bilibiliLive", "youtube", "twitch", "missevan"
    };
    private static final String[] LABELS = {
        "X", "B站动态", "B站直播", "YouTube", "Twitch", "猫耳FM"
    };
    private static final int[] MIN_SECONDS = {20, 30, 15, 30, 30, 30};

    private final NativeEngineBridge engine;
    private final LinearLayout body;
    private final TextView message;
    private int generation;
    private int saving;

    public NativePollingSettingsView(Context context, NativeEngineBridge engine) {
        super(context);
        this.engine = engine;
        setFillViewport(true);
        body = new LinearLayout(context);
        body.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(12);
        body.setPadding(padding, padding, padding, padding);
        addView(body, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        message = new TextView(context);
        body.addView(message);
    }

    public void refresh() {
        if (saving > 0) return;
        int request = ++generation;
        message.setText("读取来源设置…");
        engine.call("state", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                JSONObject settings = value instanceof JSONObject ? ((JSONObject) value).optJSONObject("settings") : null;
                if (settings == null) {
                    message.setText("来源设置格式无效");
                    return;
                }
                for (String key : KEYS) {
                    JSONObject source = settings.optJSONObject(key);
                    if (source == null || !(source.opt("enabled") instanceof Boolean)
                        || !(source.opt("intervalMs") instanceof Number)) {
                        message.setText("来源设置缺失：" + key);
                        return;
                    }
                }
                body.removeAllViews();
                message.setText("修改后点击对应来源的保存按钮。");
                body.addView(message);
                for (int i = 0; i < KEYS.length; i++) {
                    addSource(KEYS[i], LABELS[i], MIN_SECONDS[i], settings.optJSONObject(KEYS[i]));
                }
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) message.setText("读取来源设置失败：" + error);
            }
        });
    }

    private void addSource(String key, String label, int minSeconds, JSONObject source) {
        MaterialCardView card = new MaterialCardView(getContext());
        LinearLayout row = new LinearLayout(getContext());
        row.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(16);
        row.setPadding(padding, padding, padding, padding);

        MaterialSwitch enabled = new MaterialSwitch(getContext());
        enabled.setText(label);
        enabled.setChecked(source.optBoolean("enabled"));
        row.addView(enabled);

        TextInputLayout inputBox = new TextInputLayout(getContext());
        inputBox.setHint("检查间隔（秒，最小 " + minSeconds + "）");
        TextInputEditText input = new TextInputEditText(getContext());
        input.setInputType(InputType.TYPE_CLASS_NUMBER);
        String initialText = Long.toString(Math.round(source.optLong("intervalMs") / 1000.0));
        input.setText(initialText);
        inputBox.addView(input);
        row.addView(inputBox);

        TextView status = new TextView(getContext());
        row.addView(status);
        MaterialButton save = new MaterialButton(getContext());
        save.setText("保存");
        String[] savedText = {initialText};
        save.setOnClickListener(v -> {
            String text = input.getText() == null ? "" : input.getText().toString().trim();
            JSONObject group = new JSONObject();
            JSONObject patch = new JSONObject();
            try {
                group.put("enabled", enabled.isChecked());
                if (!text.equals(savedText[0])) group.put("intervalMs", parseInterval(text, minSeconds));
                patch.put(key, group);
            } catch (IllegalArgumentException e) {
                status.setText(e.getMessage());
                return;
            } catch (JSONException e) {
                status.setText("无法创建设置：" + e.getMessage());
                return;
            }
            save.setEnabled(false);
            enabled.setEnabled(false);
            input.setEnabled(false);
            generation++;
            saving++;
            status.setText("保存中…");
            engine.call("setSettings", new JSONArray().put(patch), new NativeEngineBridge.Callback() {
                @Override
                public void onSuccess(Object value) {
                    saving--;
                    save.setEnabled(true);
                    enabled.setEnabled(true);
                    input.setEnabled(true);
                    if (!(value instanceof JSONObject) || ((JSONObject) value).optJSONObject(key) == null) {
                        status.setText("保存结果格式无效");
                        return;
                    }
                    savedText[0] = text;
                    status.setText("已保存");
                }

                @Override
                public void onFailure(String error) {
                    saving--;
                    save.setEnabled(true);
                    enabled.setEnabled(true);
                    input.setEnabled(true);
                    status.setText("保存失败：" + error);
                }
            });
        });
        row.addView(save);
        card.addView(row);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(12);
        body.addView(card, params);
    }

    static int parseInterval(String text, int minSeconds) {
        long seconds;
        try {
            seconds = Long.parseLong(text);
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("请输入整数秒数");
        }
        if (seconds < minSeconds || seconds > Integer.MAX_VALUE / 1000) {
            throw new IllegalArgumentException("间隔须在 " + minSeconds + " 至 " + (Integer.MAX_VALUE / 1000) + " 秒之间");
        }
        return (int) (seconds * 1000);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
