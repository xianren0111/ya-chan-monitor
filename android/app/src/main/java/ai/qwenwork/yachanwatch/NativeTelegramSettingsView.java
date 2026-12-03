package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.os.Build;
import android.text.InputType;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.materialswitch.MaterialSwitch;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.List;

/** Telegram credentials and bot controls for the native settings screen. */
public final class NativeTelegramSettingsView extends ScrollView {
    private final NativeEngineBridge engine;
    private final LinearLayout body;
    private final TextView message;
    private final TextView botStatus;
    private final List<View> controls = new ArrayList<>();
    private boolean busy;
    private int generation;

    public NativeTelegramSettingsView(Context context, NativeEngineBridge engine) {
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
        botStatus = new TextView(context);
        body.addView(message);
    }

    public void refresh() {
        if (busy) return;
        int request = ++generation;
        message.setText("读取 Telegram 设置…");
        engine.call("state", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                JSONObject settings = value instanceof JSONObject ? ((JSONObject) value).optJSONObject("settings") : null;
                JSONObject forward = settings == null ? null : settings.optJSONObject("forward");
                JSONObject telegram = settings == null ? null : settings.optJSONObject("telegram");
                if (forward == null || telegram == null) {
                    message.setText("Telegram 设置格式无效");
                    return;
                }
                buildForm(forward, telegram);
                refreshStatus();
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) message.setText("读取 Telegram 设置失败；请检查应用状态。");
            }
        });
    }

    private void buildForm(JSONObject forward, JSONObject telegram) {
        body.removeAllViews();
        controls.clear();
        TextView heading = new TextView(getContext());
        heading.setText("Telegram 机器人");
        heading.setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleLarge);
        body.addView(heading);
        TextView hint = new TextView(getContext());
        hint.setText("Token 和 Chat ID 与转发设置共用。未填写新 Token 时保留已保存的值。");
        body.addView(hint);

        TextInputEditText token = textField(
            "__SET__".equals(forward.optString("telegramToken")) ? "Bot Token（已保存，留空保留）" : "Bot Token",
            "", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD, false);
        token.setSaveEnabled(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) token.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        TextInputEditText chat = textField("Chat ID", forward.optString("telegramChat"), InputType.TYPE_CLASS_TEXT, false);
        MaterialSwitch alerts = switchField("通过机器人推送提醒", telegram.optBoolean("alerts"));
        MaterialSwitch commands = switchField("允许远程指令", telegram.optBoolean("commands", true));
        MaterialSwitch urgent = switchField("只推高优先级", telegram.optBoolean("urgentOnly", true));
        MaterialSwitch silent = switchField("静音送达", telegram.optBoolean("silent"));
        MaterialSwitch preview = switchField("链接预览", telegram.optBoolean("preview"));
        MaterialSwitch bootstrap = switchField("未配置 Chat ID 时允许首次 /start", telegram.optBoolean("bootstrap", true));
        TextView security = new TextView(getContext());
        security.setText("添加或移除监控链接需要明确配置 Chat ID 或允许的会话；首次认领不授予管理权限。");
        body.addView(security);

        String oldBase = telegram.optString("apiBase");
        TextInputEditText apiBase = textField("API 基址（HTTPS）", oldBase,
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI, false);
        TextInputEditText timeout = textField("长轮询超时（0–50 秒）",
            Integer.toString(telegram.optInt("pollTimeout", 25)), InputType.TYPE_CLASS_NUMBER, false);
        JSONArray initialChats = telegram.optJSONArray("allowChats");
        StringBuilder chatList = new StringBuilder();
        if (initialChats != null) {
            for (int i = 0; i < initialChats.length(); i++) {
                if (i > 0) chatList.append('\n');
                chatList.append(initialChats.optString(i));
            }
        }
        TextInputEditText allowChats = textField("额外允许的 Chat ID（每行一个）", chatList.toString(),
            InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE, true);

        body.addView(message);
        body.addView(botStatus);
        MaterialButton save = button("保存 Telegram 设置");
        save.setOnClickListener(v -> {
            JSONObject telegramPatch = new JSONObject();
            JSONObject forwardPatch = new JSONObject();
            JSONObject patch = new JSONObject();
            String newToken = value(token).trim();
            String newBase = value(apiBase).trim();
            try {
                if (newToken.startsWith("__SET__")) throw new IllegalArgumentException("请输入有效的新 Token，或留空保留原值");
                if (!newToken.isEmpty()) forwardPatch.put("telegramToken", newToken);
                forwardPatch.put("telegramChat", value(chat).trim());
                telegramPatch.put("alerts", alerts.isChecked());
                telegramPatch.put("commands", commands.isChecked());
                telegramPatch.put("urgentOnly", urgent.isChecked());
                telegramPatch.put("silent", silent.isChecked());
                telegramPatch.put("preview", preview.isChecked());
                telegramPatch.put("bootstrap", bootstrap.isChecked());
                telegramPatch.put("pollTimeout", parsePollTimeout(value(timeout)));
                if (!newBase.equals(oldBase)) telegramPatch.put("apiBase", validateApiBase(newBase));
                JSONArray allowed = new JSONArray();
                for (String id : value(allowChats).split("[,，\\s]+")) {
                    if (!id.isEmpty()) allowed.put(id);
                }
                telegramPatch.put("allowChats", allowed);
                patch.put("forward", forwardPatch);
                patch.put("telegram", telegramPatch);
            } catch (IllegalArgumentException e) {
                message.setText(e.getMessage());
                return;
            } catch (JSONException e) {
                message.setText("无法创建 Telegram 设置");
                return;
            }
            generation++;
            setBusy(true);
            message.setText("保存中…");
            engine.call("setSettings", new JSONArray().put(patch), new NativeEngineBridge.Callback() {
                @Override
                public void onSuccess(Object value) {
                    JSONObject result = value instanceof JSONObject ? (JSONObject) value : null;
                    if (result == null || result.optJSONObject("telegram") == null || result.optJSONObject("forward") == null) {
                        setBusy(false);
                        message.setText("保存结果格式无效；请重新读取设置。");
                        return;
                    }
                    token.setText("");
                    if (!commands.isChecked()) {
                        stopAfterSave();
                    } else {
                        setBusy(false);
                        message.setText("已保存；需要接收指令时请启动轮询。");
                        refreshStatus();
                    }
                }

                @Override
                public void onFailure(String error) {
                    setBusy(false);
                    message.setText("保存失败；请检查设置和应用状态。");
                }
            });
        });
        button("检查 Token").setOnClickListener(v -> runAction("tgTest", new JSONArray(), "Token 有效"));
        button("发送测试消息").setOnClickListener(v -> runAction("tgSend", new JSONArray().put(""), "测试消息已发送"));
        button("启动指令轮询").setOnClickListener(v -> runAction("tgStart", new JSONArray(), "指令轮询已启动"));
        button("停止轮询").setOnClickListener(v -> runAction("tgStop", new JSONArray(), "指令轮询已停止"));
    }

    private void stopAfterSave() {
        engine.call("tgStop", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                setBusy(false);
                if (!successful(value)) {
                    message.setText("设置已保存，但停止轮询失败；请手动停止轮询。");
                } else {
                    message.setText("已保存，指令轮询已停止。");
                }
                refreshStatus();
            }

            @Override
            public void onFailure(String error) {
                setBusy(false);
                message.setText("设置已保存，但停止轮询失败；请手动停止轮询。");
            }
        });
    }

    private void runAction(String method, JSONArray args, String success) {
        if (busy) return;
        setBusy(true);
        message.setText("处理中…");
        engine.call(method, args, new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                setBusy(false);
                if (successful(value)) {
                    message.setText(success);
                } else {
                    int status = value instanceof JSONObject ? ((JSONObject) value).optInt("status", 0) : 0;
                    message.setText(actionFailure(status));
                }
                refreshStatus();
            }

            @Override
            public void onFailure(String error) {
                setBusy(false);
                message.setText("操作失败；请检查 Token、Chat ID 和网络。");
            }
        });
    }

    private void refreshStatus() {
        engine.call("tgStatus", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (!(value instanceof JSONObject)) {
                    botStatus.setText("机器人状态格式无效");
                    return;
                }
                JSONObject status = (JSONObject) value;
                String state = status.optBoolean("running") ? "运行中" : "已停止";
                String configured = status.optBoolean("configured") ? "凭据已配置" : "凭据未配置完整";
                boolean error = !status.optString("fatal").isEmpty() || !status.optString("lastPollError").isEmpty();
                botStatus.setText(state + " · " + configured + (error ? " · 轮询存在错误，请检查连接" : ""));
            }

            @Override
            public void onFailure(String error) {
                botStatus.setText("读取机器人状态失败；请检查应用状态。");
            }
        });
    }

    private TextInputEditText textField(String label, String initial, int inputType, boolean multiline) {
        TextInputLayout box = new TextInputLayout(getContext());
        box.setHint(label);
        TextInputEditText input = new TextInputEditText(getContext());
        input.setInputType(inputType);
        input.setSingleLine(!multiline);
        input.setText(initial);
        box.addView(input);
        body.addView(box);
        controls.add(input);
        return input;
    }

    private MaterialSwitch switchField(String label, boolean checked) {
        MaterialSwitch toggle = new MaterialSwitch(getContext());
        toggle.setText(label);
        toggle.setChecked(checked);
        body.addView(toggle);
        controls.add(toggle);
        return toggle;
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

    private static String value(TextInputEditText input) {
        return input.getText() == null ? "" : input.getText().toString();
    }

    private static boolean successful(Object value) {
        return value instanceof JSONObject && ((JSONObject) value).optBoolean("ok", false);
    }

    static int parsePollTimeout(String text) {
        int seconds;
        try {
            seconds = Integer.parseInt(text.trim());
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("长轮询超时必须是 0–50 的整数");
        }
        if (seconds < 0 || seconds > 50) throw new IllegalArgumentException("长轮询超时必须是 0–50 的整数");
        return seconds;
    }

    static String validateApiBase(String text) {
        try {
            URI uri = new URI(text);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null
                || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null) {
                throw new IllegalArgumentException("API 基址必须是 HTTPS 地址，不能包含凭据、查询参数或片段");
            }
            return text;
        } catch (URISyntaxException e) {
            throw new IllegalArgumentException("API 基址格式无效");
        }
    }

    static String actionFailure(int status) {
        if (status == 401) return "操作失败（HTTP 401）：请检查 Token。";
        if (status == 403) return "操作失败（HTTP 403）：请检查机器人权限。";
        if (status == 429) return "操作失败（HTTP 429）：请求过于频繁，请稍后重试。";
        if (status > 0) return "操作失败（HTTP " + status + "）：请检查 Token、Chat ID 和网络。";
        return "操作失败：请检查 Token、Chat ID、指令设置和网络。";
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
