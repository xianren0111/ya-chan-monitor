package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.card.MaterialCardView;

import org.json.JSONArray;
import org.json.JSONObject;

/** Native source status and log view backed by the existing monitoring engine. */
public final class NativeDiagnosticsView extends ScrollView {
    private final NativeEngineBridge engine;
    private final LinearLayout body;
    private final TextView message;
    private int generation;

    public NativeDiagnosticsView(Context context, NativeEngineBridge engine) {
        super(context);
        this.engine = engine;
        setFillViewport(true);
        body = new LinearLayout(context);
        body.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(16);
        body.setPadding(padding, padding, padding, padding);
        addView(body, new ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        message = new TextView(context);
    }

    public void refresh() {
        int request = ++generation;
        body.removeAllViews();
        message.setText("读取诊断信息…");
        body.addView(message);
        engine.call("state", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                if (!(value instanceof JSONObject)) {
                    showError("诊断信息格式无效");
                    return;
                }
                JSONObject state = (JSONObject) value;
                JSONArray statuses = state.optJSONArray("statuses");
                if (statuses == null) {
                    showError("诊断信息缺少来源状态");
                    return;
                }
                renderStatuses(statuses);
                loadLog(request);
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) showError("读取诊断信息失败：" + error);
            }
        });
    }

    private void renderStatuses(JSONArray statuses) {
        body.removeAllViews();
        TextView heading = new TextView(getContext());
        heading.setText("来源健康状态");
        heading.setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleLarge);
        body.addView(heading);
        if (statuses.length() == 0) {
            message.setText("暂无来源状态");
            body.addView(message);
        }
        for (int i = 0; i < statuses.length(); i++) {
            JSONObject status = statuses.optJSONObject(i);
            if (status == null) {
                showError("来源状态格式无效");
                return;
            }
            addStatus(status);
        }
    }

    private void addStatus(JSONObject status) {
        MaterialCardView card = new MaterialCardView(getContext());
        LinearLayout row = new LinearLayout(getContext());
        row.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(16);
        row.setPadding(padding, padding, padding, padding);

        String source = status.optString("source");
        TextView title = new TextView(getContext());
        title.setText(status.optString("label", source));
        title.setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleMedium);
        row.addView(title);

        TextView detail = new TextView(getContext());
        String result = status.isNull("ok") ? "未检查" : status.optBoolean("ok") ? "正常" : "异常";
        long lastCheck = status.optLong("ts", 0);
        long nextCheck = status.optLong("next", 0);
        detail.setText(result + " · " + status.optString("detail", "")
            + "\n上次：" + NativeViewUtils.formatTime(lastCheck, "—")
            + "\n下次：" + NativeViewUtils.formatTime(nextCheck, "—"));
        row.addView(detail);

        MaterialButton check = new MaterialButton(getContext());
        check.setText("检查此来源");
        check.setEnabled(!source.isEmpty());
        check.setOnClickListener(v -> {
            check.setEnabled(false);
            engine.call("check", new JSONArray().put(source), new NativeEngineBridge.Callback() {
                @Override
                public void onSuccess(Object value) {
                    refresh();
                }

                @Override
                public void onFailure(String error) {
                    check.setEnabled(true);
                    showError("检查失败：" + error);
                }
            });
        });
        row.addView(check);
        card.addView(row);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(12);
        body.addView(card, params);
    }

    private void loadLog(int request) {
        engine.call("logTail", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                if (!(value instanceof JSONArray)) {
                    showError("事件日志格式无效");
                    return;
                }
                TextView heading = new TextView(getContext());
                heading.setText("事件日志");
                heading.setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleMedium);
                LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                params.topMargin = dp(16);
                body.addView(heading, params);
                TextView log = new TextView(getContext());
                JSONArray lines = (JSONArray) value;
                StringBuilder text = new StringBuilder();
                for (int i = 0; i < lines.length(); i++) {
                    if (i > 0) text.append('\n');
                    JSONObject line = lines.optJSONObject(i);
                    if (line == null) {
                        showError("事件日志格式无效");
                        return;
                    }
                    text.append(NativeViewUtils.formatTime(line.optLong("ts", 0), "—"))
                        .append(" [").append(line.optString("level", "info")).append("] ")
                        .append(line.optString("msg"));
                }
                log.setText(text.length() == 0 ? "暂无日志" : text.toString());
                log.setTextIsSelectable(true);
                body.addView(log);
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) showError("读取日志失败：" + error);
            }
        });
    }

    private void showError(String error) {
        if (message.getParent() != null) ((ViewGroup) message.getParent()).removeView(message);
        message.setText(error);
        body.addView(message);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
