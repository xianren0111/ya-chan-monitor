package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.os.Build;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.CheckBox;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Spinner;
import android.widget.TextView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.materialswitch.MaterialSwitch;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Remote notification forwarding settings for the native settings screen. */
public final class NativeForwardSettingsView extends ScrollView {
    private static final String[] PROVIDERS = {"ntfy", "telegram", "pushover", "webhook"};
    private final NativeEngineBridge engine;
    private final LinearLayout body;
    private final TextView message;
    private final TextView stats;
    private final List<View> controls = new ArrayList<>();
    private boolean busy;
    private int generation;

    public NativeForwardSettingsView(Context context, NativeEngineBridge engine) {
        super(context);
        this.engine = engine;
        setFillViewport(true);
        body = new LinearLayout(context);
        body.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(12 * getResources().getDisplayMetrics().density);
        body.setPadding(padding, padding, padding, padding);
        addView(body, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        message = new TextView(context);
        stats = new TextView(context);
        body.addView(message);
    }

    public void refresh() {
        if (busy) return;
        int request = ++generation;
        message.setText("读取推送设置…");
        engine.call("state", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                JSONObject settings = value instanceof JSONObject ? ((JSONObject) value).optJSONObject("settings") : null;
                JSONObject forward = settings == null ? null : settings.optJSONObject("forward");
                if (forward == null || providerIndex(forward.optString("provider")) < 0) {
                    message.setText("推送设置格式无效");
                    return;
                }
                buildForm(forward);
                refreshStats();
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) message.setText("读取推送设置失败；请检查应用状态。");
            }
        });
    }

    private void buildForm(JSONObject forward) {
        body.removeAllViews();
        controls.clear();
        List<Field> fields = new ArrayList<>();
        List<Toggle> toggles = new ArrayList<>();
        TextView heading = new TextView(getContext());
        heading.setText("远程推送");
        heading.setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleLarge);
        body.addView(heading);
        TextView hint = new TextView(getContext());
        hint.setText("修改后点击保存。密钥留空时保留原值；测试使用已保存的设置。");
        body.addView(hint);

        addToggle(toggles, forward, "enabled", "启用远程推送", false);
        TextView providerLabel = new TextView(getContext());
        providerLabel.setText("提供方");
        body.addView(providerLabel);
        Spinner provider = new Spinner(getContext());
        provider.setAdapter(new ArrayAdapter<>(getContext(), android.R.layout.simple_spinner_dropdown_item, PROVIDERS));
        int initialProvider = providerIndex(forward.optString("provider"));
        provider.setSelection(initialProvider);
        body.addView(provider);
        controls.add(provider);

        addField(fields, forward, "server", "ntfy 服务器", false, false);
        addField(fields, forward, "topic", "ntfy topic", false, false);
        addField(fields, forward, "ntfyToken", "ntfy Token", true, false);
        addField(fields, forward, "telegramToken", "Telegram Bot Token", true, false);
        addField(fields, forward, "telegramChat", "Telegram Chat ID", false, false);
        addToggle(toggles, forward, "telegramPhoto", "Telegram 图片卡片", true);
        addToggle(toggles, forward, "telegramLink", "Telegram 链接文字消息", false);
        addToggle(toggles, forward, "telegramPreview", "Telegram 链接预览", true);
        addField(fields, forward, "pushoverApp", "Pushover App Token", true, false);
        addField(fields, forward, "pushoverUser", "Pushover User Key", true, false);
        addField(fields, forward, "webhookUrl", "Webhook URL", false, false);
        addField(fields, forward, "webhookToken", "Webhook Token", true, false);
        addField(fields, forward, "maxPerMinute", "普通动态限速（条 / 分钟，1–60）", false, true);
        addToggle(toggles, forward, "sendLive", "推送开播 / 下播", true);
        addToggle(toggles, forward, "sendVideos", "推送新视频", true);
        addToggle(toggles, forward, "sendPosts", "推送图文动态", true);
        body.addView(message);
        body.addView(stats);

        MaterialButton save = button("保存推送设置");
        save.setOnClickListener(v -> {
            JSONObject changed = new JSONObject();
            try {
                int selected = provider.getSelectedItemPosition();
                if (selected < 0 || selected >= PROVIDERS.length) throw new IllegalArgumentException("请选择推送提供方");
                if (selected != initialProvider) changed.put("provider", PROVIDERS[selected]);
                for (Field field : fields) field.addChange(changed);
                for (Toggle toggle : toggles) {
                    if (toggle.input.isChecked() != toggle.initial) changed.put(toggle.key, toggle.input.isChecked());
                }
                if (changed.length() == 0) {
                    message.setText("没有需要保存的更改。");
                    return;
                }
                JSONObject patch = new JSONObject().put("forward", changed);
                generation++;
                setBusy(true);
                message.setText("保存中…");
                engine.call("setSettings", new JSONArray().put(patch), new NativeEngineBridge.Callback() {
                    @Override
                    public void onSuccess(Object value) {
                        setBusy(false);
                        JSONObject updated = value instanceof JSONObject ? ((JSONObject) value).optJSONObject("forward") : null;
                        if (updated == null || providerIndex(updated.optString("provider")) < 0) {
                            message.setText("保存结果格式无效；请重新读取设置。");
                            return;
                        }
                        buildForm(updated);
                        message.setText("已保存。");
                        refreshStats();
                    }

                    @Override
                    public void onFailure(String error) {
                        setBusy(false);
                        message.setText("保存失败；请检查设置和应用状态。");
                    }
                });
            } catch (IllegalArgumentException e) {
                message.setText(e.getMessage());
            } catch (JSONException e) {
                message.setText("无法创建推送设置。");
            }
        });
        button("发送测试推送（已保存的设置）").setOnClickListener(v -> testForward());
    }

    private void testForward() {
        if (busy) return;
        setBusy(true);
        message.setText("发送测试推送中…");
        engine.call("testForward", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                setBusy(false);
                if (!(value instanceof JSONObject)) {
                    message.setText("测试结果格式无效。");
                } else if (((JSONObject) value).optBoolean("ok")) {
                    message.setText("测试推送已发送。");
                } else if ("disabled".equals(((JSONObject) value).optString("skipped"))) {
                    message.setText("测试未发送：请先启用并保存远程推送。");
                } else {
                    int status = ((JSONObject) value).optInt("status", 0);
                    message.setText(status > 0 ? "测试推送失败（HTTP " + status + "）；请检查配置和网络。"
                        : "测试推送失败；请检查提供方配置和网络。");
                }
                refreshStats();
            }

            @Override
            public void onFailure(String error) {
                setBusy(false);
                message.setText("测试推送失败；请检查配置和网络。");
            }
        });
    }

    private void refreshStats() {
        engine.call("forwardStats", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (!(value instanceof JSONObject)) {
                    stats.setText("推送状态格式无效。");
                    return;
                }
                JSONObject result = (JSONObject) value;
                stats.setText((result.optBoolean("enabled") ? "推送已启用" : "推送已停用")
                    + " · 成功 " + result.optInt("sent") + " · 失败 " + result.optInt("failed"));
            }

            @Override
            public void onFailure(String error) {
                stats.setText("读取推送状态失败。");
            }
        });
    }

    private void addField(List<Field> fields, JSONObject forward, String key, String label, boolean secret, boolean number) {
        String initial = secret ? "" : forward.optString(key, "");
        TextInputLayout box = new TextInputLayout(getContext());
        box.setHint(secret && "__SET__".equals(forward.optString(key)) ? label + "（已保存，留空保留）" : label);
        TextInputEditText input = new TextInputEditText(getContext());
        input.setInputType(number ? InputType.TYPE_CLASS_NUMBER
            : secret ? InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD : InputType.TYPE_CLASS_TEXT);
        input.setSingleLine(true);
        input.setText(initial);
        if (secret) {
            input.setSaveEnabled(false);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        }
        box.addView(input);
        body.addView(box);
        controls.add(input);
        CheckBox clear = null;
        if (secret && "__SET__".equals(forward.optString(key))) {
            clear = new CheckBox(getContext());
            clear.setText("清除已保存的 " + label);
            body.addView(clear);
            controls.add(clear);
        }
        fields.add(new Field(key, input, initial, secret, number, clear));
    }

    private void addToggle(List<Toggle> toggles, JSONObject forward, String key, String label, boolean fallback) {
        boolean initial = forward.optBoolean(key, fallback);
        MaterialSwitch input = new MaterialSwitch(getContext());
        input.setText(label);
        input.setChecked(initial);
        body.addView(input);
        controls.add(input);
        toggles.add(new Toggle(key, input, initial));
    }

    private MaterialButton button(String label) {
        MaterialButton button = new MaterialButton(getContext());
        button.setText(label);
        body.addView(button);
        controls.add(button);
        return button;
    }

    private void setBusy(boolean value) {
        busy = value;
        for (View control : controls) control.setEnabled(!value);
    }

    private static int providerIndex(String provider) {
        for (int i = 0; i < PROVIDERS.length; i++) if (PROVIDERS[i].equals(provider)) return i;
        return -1;
    }

    static int parseRate(String text) {
        try {
            int rate = Integer.parseInt(text);
            if (rate >= 1 && rate <= 60) return rate;
        } catch (NumberFormatException ignored) {
        }
        throw new IllegalArgumentException("限速须为 1–60 的整数");
    }

    private static final class Field {
        final String key;
        final TextInputEditText input;
        final String initial;
        final boolean secret;
        final boolean number;
        final CheckBox clear;

        Field(String key, TextInputEditText input, String initial, boolean secret, boolean number, CheckBox clear) {
            this.key = key;
            this.input = input;
            this.initial = initial;
            this.secret = secret;
            this.number = number;
            this.clear = clear;
        }

        void addChange(JSONObject changed) throws JSONException {
            String raw = input.getText() == null ? "" : input.getText().toString();
            String text = raw.trim();
            if (secret) {
                if (clear != null && clear.isChecked()) {
                    if (!text.isEmpty()) throw new IllegalArgumentException("不能同时输入和清除同一密钥");
                    changed.put(key, "");
                } else if (!text.isEmpty()) {
                    if (text.startsWith("__SET__")) throw new IllegalArgumentException("请输入有效的新密钥，或留空保留原值");
                    changed.put(key, text);
                }
            } else if (!raw.equals(initial)) {
                changed.put(key, number ? parseRate(text) : text);
            }
        }
    }

    private static final class Toggle {
        final String key;
        final MaterialSwitch input;
        final boolean initial;

        Toggle(String key, MaterialSwitch input, boolean initial) {
            this.key = key;
            this.input = input;
            this.initial = initial;
        }
    }
}
