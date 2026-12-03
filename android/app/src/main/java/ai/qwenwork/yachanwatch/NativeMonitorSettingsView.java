package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.dialog.MaterialAlertDialogBuilder;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Native monitor link controls for the future settings screen. */
public final class NativeMonitorSettingsView extends LinearLayout {
    private final NativeEngineBridge engine;
    private final TextInputEditText linkInput;
    private final MaterialButton add;
    private final TextView message;
    private final MonitorAdapter adapter = new MonitorAdapter();
    private boolean busy;
    private int generation;

    public NativeMonitorSettingsView(Context context, NativeEngineBridge engine) {
        super(context);
        this.engine = engine;
        setOrientation(VERTICAL);
        int padding = dp(12);
        setPadding(padding, padding, padding, 0);

        TextInputLayout inputBox = new TextInputLayout(context);
        inputBox.setHint("频道或主页链接");
        linkInput = new TextInputEditText(context);
        linkInput.setSingleLine(true);
        inputBox.addView(linkInput);
        addView(inputBox);

        add = new MaterialButton(context);
        add.setText("添加监控链接");
        add.setOnClickListener(v -> addLink());
        addView(add);

        TextView hint = new TextView(context);
        hint.setText("支持 B站、X、YouTube、Twitch 和猫耳FM；QQ 频道在其他设置中配置。");
        addView(hint);
        message = new TextView(context);
        addView(message);
        RecyclerView list = new RecyclerView(context);
        list.setLayoutManager(new LinearLayoutManager(context));
        list.setAdapter(adapter);
        addView(list, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));
    }

    public void refresh() {
        if (busy) return;
        int request = ++generation;
        setBusy(true);
        message.setText("读取监控链接…");
        engine.call("monitors", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                if (!(value instanceof JSONArray)) {
                    setBusy(false);
                    message.setText("监控列表格式无效");
                    return;
                }
                JSONArray entries = (JSONArray) value;
                List<JSONObject> rows = new ArrayList<>();
                for (int i = 0; i < entries.length(); i++) {
                    JSONObject entry = entries.optJSONObject(i);
                    if (entry == null || entry.optString("selector").isEmpty() || entry.optString("link").isEmpty()) {
                        setBusy(false);
                        message.setText("监控链接格式无效");
                        return;
                    }
                    rows.add(entry);
                }
                adapter.setItems(rows);
                setBusy(false);
                message.setText(rows.isEmpty() ? "暂无监控链接" : "监控链接：" + rows.size());
            }

            @Override
            public void onFailure(String error) {
                if (request != generation) return;
                setBusy(false);
                message.setText("读取监控链接失败：" + error);
            }
        });
    }

    private void addLink() {
        if (busy) return;
        String link = linkInput.getText() == null ? "" : linkInput.getText().toString().trim();
        if (link.isEmpty()) {
            message.setText("请先输入链接");
            return;
        }
        setBusy(true);
        message.setText("识别链接中…");
        engine.call("monitorAdd", new JSONArray().put(link), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (!validResult(value, "添加失败", "row")) return;
                linkInput.setText("");
                setBusy(false);
                refresh();
            }

            @Override
            public void onFailure(String error) {
                setBusy(false);
                message.setText("添加失败：" + error);
            }
        });
    }

    private void removeLink(JSONObject entry) {
        if (busy) return;
        String selector = entry.optString("selector");
        String link = entry.optString("link");
        new MaterialAlertDialogBuilder(getContext())
            .setTitle("移除此监控链接？")
            .setMessage(link + "\n其他链接将保留。")
            .setNegativeButton("取消", null)
            .setPositiveButton("移除", (dialog, which) -> {
                if (busy) return;
                setBusy(true);
                message.setText("移除链接中…");
                engine.call("monitorRemove", new JSONArray().put(selector), new NativeEngineBridge.Callback() {
                    @Override
                    public void onSuccess(Object value) {
                        if (validResult(value, "移除失败", "entry")) {
                            setBusy(false);
                            refresh();
                        }
                    }

                    @Override
                    public void onFailure(String error) {
                        setBusy(false);
                        message.setText("移除失败：" + error);
                    }
                });
            }).show();
    }

    private boolean validResult(Object value, String prefix, String expected) {
        if (!(value instanceof JSONObject)) {
            setBusy(false);
            message.setText(prefix + "：结果格式无效");
            return false;
        }
        JSONObject result = (JSONObject) value;
        if (result.has("error")) {
            setBusy(false);
            message.setText(prefix + "：" + result.optString("error"));
            return false;
        }
        if (result.optJSONObject(expected) == null) {
            setBusy(false);
            message.setText(prefix + "：结果缺少监控信息");
            return false;
        }
        return true;
    }

    private void setBusy(boolean value) {
        busy = value;
        add.setEnabled(!value);
        linkInput.setEnabled(!value);
        adapter.notifyDataSetChanged();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private final class MonitorAdapter extends RecyclerView.Adapter<MonitorHolder> {
        private final List<JSONObject> rows = new ArrayList<>();

        void setItems(List<JSONObject> items) {
            rows.clear();
            rows.addAll(items);
            notifyDataSetChanged();
        }

        @Override public int getItemCount() { return rows.size(); }

        @Override
        public MonitorHolder onCreateViewHolder(ViewGroup parent, int viewType) {
            MaterialCardView card = new MaterialCardView(parent.getContext());
            LinearLayout body = new LinearLayout(parent.getContext());
            body.setOrientation(VERTICAL);
            int padding = dp(16);
            body.setPadding(padding, padding, padding, padding);
            card.addView(body);
            RecyclerView.LayoutParams params = new RecyclerView.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
            params.bottomMargin = dp(10);
            card.setLayoutParams(params);
            return new MonitorHolder(card, body);
        }

        @Override
        public void onBindViewHolder(MonitorHolder holder, int position) {
            JSONObject row = rows.get(position);
            holder.body.removeAllViews();
            TextView title = new TextView(getContext());
            title.setText(row.optString("label") + (row.optBoolean("enabled", true) ? "" : " · 来源已停用"));
            title.setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleMedium);
            holder.body.addView(title);
            TextView link = new TextView(getContext());
            link.setText(row.optString("link"));
            link.setTextIsSelectable(true);
            holder.body.addView(link);
            MaterialButton remove = new MaterialButton(getContext());
            remove.setText("移除此链接");
            remove.setEnabled(!busy);
            remove.setOnClickListener(v -> removeLink(row));
            holder.body.addView(remove);
        }
    }

    private static final class MonitorHolder extends RecyclerView.ViewHolder {
        final LinearLayout body;

        MonitorHolder(MaterialCardView card, LinearLayout body) {
            super(card);
            this.body = body;
        }
    }
}
