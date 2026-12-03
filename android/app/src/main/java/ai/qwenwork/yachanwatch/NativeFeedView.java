package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.View;
import android.view.ViewGroup;
import android.widget.AdapterView;
import android.widget.ArrayAdapter;
import android.widget.LinearLayout;
import android.widget.Spinner;
import android.widget.TextView;

import androidx.appcompat.app.AlertDialog;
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

/** Native feed, kept separate from the active WebView UI during migration. */
public final class NativeFeedView extends LinearLayout {
    private static final String[] SOURCE_KEYS = {
        "all", "bilibili", "twitter", "youtube", "twitch", "qq", "missevan"
    };
    private static final String[] SOURCE_LABELS = {
        "全部来源", "Bilibili", "X", "YouTube", "Twitch", "QQ", "猫耳FM"
    };
    private static final String[] KIND_KEYS = {"all", "live", "post", "video"};
    private static final String[] KIND_LABELS = {"全部类型", "开播/下播", "图文动态", "视频"};

    private final NativeEngineBridge engine;
    private final Spinner sourcePicker;
    private final Spinner kindPicker;
    private final Spinner talentPicker;
    private final TextInputEditText search;
    private final TextView message;
    private final TextView syncMessage;
    private final MaterialButton sync;
    private final FeedAdapter adapter = new FeedAdapter();
    private final List<JSONObject> items = new ArrayList<>();
    private final List<String> talentKeys = new ArrayList<>();
    private int generation;
    private int backfillDays = 7;
    private boolean updatingFilters;

    public NativeFeedView(Context context, NativeEngineBridge engine) {
        super(context);
        this.engine = engine;
        setOrientation(VERTICAL);
        int padding = dp(12);
        setPadding(padding, padding, padding, 0);

        TextInputLayout searchBox = new TextInputLayout(context);
        searchBox.setHint("搜索标题、正文或话题");
        searchBox.setEndIconMode(TextInputLayout.END_ICON_CLEAR_TEXT);
        search = new TextInputEditText(context);
        search.setSingleLine(true);
        searchBox.addView(search);
        addView(searchBox);

        LinearLayout filters = new LinearLayout(context);
        sourcePicker = picker(SOURCE_LABELS);
        kindPicker = picker(KIND_LABELS);
        talentPicker = picker(new String[]{"全部人员"});
        filters.addView(sourcePicker, new LayoutParams(0, dp(48), 1));
        filters.addView(kindPicker, new LayoutParams(0, dp(48), 1));
        filters.addView(talentPicker, new LayoutParams(0, dp(48), 1));
        addView(filters);

        LinearLayout actions = new LinearLayout(context);
        MaterialButton readAll = new MaterialButton(context);
        readAll.setText("全部标为已读");
        readAll.setOnClickListener(v -> markRead(new JSONArray(), readAll));
        actions.addView(readAll, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        sync = new MaterialButton(context);
        sync.setText("同步历史");
        sync.setOnClickListener(v -> showSyncDialog());
        actions.addView(sync, new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1));
        addView(actions);

        message = new TextView(context);
        addView(message);
        syncMessage = new TextView(context);
        addView(syncMessage);
        RecyclerView feed = new RecyclerView(context);
        feed.setLayoutManager(new LinearLayoutManager(context));
        feed.setAdapter(adapter);
        addView(feed, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));

        AdapterView.OnItemSelectedListener onFilter = new AdapterView.OnItemSelectedListener() {
            @Override
            public void onItemSelected(AdapterView<?> parent, View view, int position, long id) {
                if (!updatingFilters) applyFilters();
            }

            @Override
            public void onNothingSelected(AdapterView<?> parent) {}
        };
        sourcePicker.setOnItemSelectedListener(onFilter);
        kindPicker.setOnItemSelectedListener(onFilter);
        talentPicker.setOnItemSelectedListener(onFilter);
        search.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) { applyFilters(); }
            @Override public void afterTextChanged(Editable s) {}
        });
    }

    public void refresh() {
        int request = ++generation;
        message.setText("读取信息流…");
        engine.call("state", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                if (!(value instanceof JSONObject)) {
                    showError("信息流数据格式无效");
                    return;
                }
                JSONObject state = (JSONObject) value;
                JSONArray feed = state.optJSONArray("items");
                JSONObject settings = state.optJSONObject("settings");
                JSONArray talents = settings == null ? null : settings.optJSONArray("talents");
                if (feed == null || talents == null) {
                    showError("信息流数据缺少条目或监控名单");
                    return;
                }
                JSONObject general = settings.optJSONObject("general");
                if (general != null) {
                    int days = general.optInt("backfillDays", 7);
                    if (days >= 1 && days <= 365) backfillDays = days;
                }
                List<JSONObject> loaded = new ArrayList<>();
                for (int i = 0; i < feed.length(); i++) {
                    JSONObject item = feed.optJSONObject(i);
                    if (item == null) {
                        showError("信息流条目格式无效");
                        return;
                    }
                    loaded.add(item);
                }
                if (!updateTalents(talents)) return;
                items.clear();
                items.addAll(loaded);
                applyFilters();
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) showError("读取信息流失败：" + error);
            }
        });
    }

    private boolean updateTalents(JSONArray talents) {
        String selected = talentPicker.getSelectedItemPosition() >= 0
            && talentPicker.getSelectedItemPosition() < talentKeys.size()
            ? talentKeys.get(talentPicker.getSelectedItemPosition()) : "all";
        List<String> keys = new ArrayList<>();
        List<String> labels = new ArrayList<>();
        keys.add("all");
        labels.add("全部人员");
        for (int i = 0; i < talents.length(); i++) {
            JSONObject talent = talents.optJSONObject(i);
            if (talent == null) {
                showError("监控名单格式无效");
                return false;
            }
            if (!talent.optBoolean("enabled", true)) continue;
            keys.add(talent.optString("key"));
            labels.add(talent.optString("name", talent.optString("key")));
        }
        updatingFilters = true;
        talentKeys.clear();
        talentKeys.addAll(keys);
        talentPicker.setAdapter(new ArrayAdapter<>(getContext(), android.R.layout.simple_spinner_dropdown_item, labels));
        int index = talentKeys.indexOf(selected);
        talentPicker.setSelection(index >= 0 ? index : 0);
        updatingFilters = false;
        return true;
    }

    private void applyFilters() {
        if (updatingFilters || talentKeys.isEmpty()) return;
        int sourceIndex = Math.max(0, sourcePicker.getSelectedItemPosition());
        int kindIndex = Math.max(0, kindPicker.getSelectedItemPosition());
        int talentIndex = Math.max(0, talentPicker.getSelectedItemPosition());
        if (sourceIndex >= SOURCE_KEYS.length || kindIndex >= KIND_KEYS.length || talentIndex >= talentKeys.size()) return;
        String source = SOURCE_KEYS[sourceIndex];
        String kind = KIND_KEYS[kindIndex];
        String talent = talentKeys.get(talentIndex);
        String query = search.getText() == null ? "" : search.getText().toString();
        List<JSONObject> visible = new ArrayList<>();
        for (JSONObject item : items) {
            JSONObject extra = item.optJSONObject("extra");
            String itemTalent = item.optString("talent");
            if (itemTalent.isEmpty() && extra != null) itemTalent = extra.optString("talent");
            if (NativeFeedFilter.matches(source, kind, talent, query, item.optString("source"),
                item.optString("kind"), item.optBoolean("live"), itemTalent, item.optString("title"),
                item.optString("text"), item.optString("author"), extra == null ? "" : extra.optString("topics"))) {
                visible.add(item);
            }
        }
        adapter.setItems(visible);
        message.setText(visible.isEmpty() ? "没有符合条件的内容" : "显示 " + visible.size() + " 条");
    }

    private void markRead(JSONArray ids, View control) {
        control.setEnabled(false);
        engine.call("markRead", new JSONArray().put(ids), new NativeEngineBridge.Callback() {
            @Override public void onSuccess(Object value) { control.setEnabled(true); refresh(); }
            @Override public void onFailure(String error) { control.setEnabled(true); showError("标记已读失败：" + error); }
        });
    }

    private void showSyncDialog() {
        int index = sourcePicker.getSelectedItemPosition();
        if (index < 0 || index >= SOURCE_KEYS.length) {
            syncMessage.setText("请选择同步来源。");
            return;
        }
        String source = SOURCE_KEYS[index];
        TextInputLayout box = new TextInputLayout(getContext());
        box.setHint("同步天数（1–365）");
        TextInputEditText input = new TextInputEditText(getContext());
        input.setInputType(android.text.InputType.TYPE_CLASS_NUMBER);
        input.setSingleLine(true);
        input.setText(Integer.toString(backfillDays));
        box.addView(input);
        AlertDialog dialog = new MaterialAlertDialogBuilder(getContext())
            .setTitle("同步历史：" + SOURCE_LABELS[index])
            .setMessage("重新获取选定来源的近期内容；历史不会产生普通提醒。天数仅对本次同步生效。")
            .setView(box)
            .setNegativeButton("取消", null)
            .setPositiveButton("同步", null)
            .create();
        dialog.setOnShowListener(ignored -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String text = input.getText() == null ? "" : input.getText().toString();
            try {
                int days = parseSyncDays(text);
                dialog.dismiss();
                resync(source, days);
            } catch (IllegalArgumentException e) {
                box.setError(e.getMessage());
            }
        }));
        dialog.show();
    }

    private void resync(String source, int days) {
        sync.setEnabled(false);
        syncMessage.setText("同步中；这可能需要几分钟…");
        engine.call("resync", new JSONArray().put(source).put(days), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                sync.setEnabled(true);
                if (!(value instanceof JSONObject)) {
                    syncMessage.setText("同步结果格式无效。");
                    return;
                }
                JSONObject report = (JSONObject) value;
                if (report.optBoolean("pending")) {
                    syncMessage.setText("该来源已有同步任务正在运行。");
                    return;
                }
                JSONArray results = report.optJSONArray("results");
                if (results == null || !(report.opt("added") instanceof Number)
                    || !(report.opt("refreshed") instanceof Number) || !(report.opt("fetched") instanceof Number)) {
                    syncMessage.setText("同步结果格式无效；请查看诊断。");
                    return;
                }
                int failures = 0;
                for (int i = 0; i < results.length(); i++) {
                    JSONObject result = results.optJSONObject(i);
                    if (result == null || !(result.opt("ok") instanceof Boolean)
                        || result.optJSONArray("accounts") == null || result.optJSONArray("errors") == null) {
                        syncMessage.setText("同步结果格式无效；请查看诊断。");
                        refresh();
                        return;
                    }
                    boolean failed = !result.optBoolean("ok") || result.optJSONArray("errors").length() > 0;
                    JSONArray accounts = result.optJSONArray("accounts");
                    for (int j = 0; j < accounts.length(); j++) {
                        JSONObject account = accounts.optJSONObject(j);
                        if (account == null || !(account.opt("ok") instanceof Boolean)) {
                            syncMessage.setText("同步结果格式无效；请查看诊断。");
                            refresh();
                            return;
                        }
                        if (!account.optBoolean("ok")) failed = true;
                    }
                    if (failed) failures++;
                }
                String outcome = !report.optBoolean("ok") ? "同步失败或没有可同步的来源"
                    : failures > 0 ? "同步部分完成" : "同步完成";
                syncMessage.setText(outcome + " · 获取 " + report.optInt("fetched")
                    + " · 新增 " + report.optInt("added") + " · 更新 " + report.optInt("refreshed")
                    + (failures > 0 ? " · 失败来源 " + failures + "，请查看诊断" : ""));
                refresh();
            }

            @Override
            public void onFailure(String error) {
                sync.setEnabled(true);
                syncMessage.setText("同步失败：" + error);
            }
        });
    }

    static int parseSyncDays(String text) {
        try {
            int days = Integer.parseInt(text.trim());
            if (days >= 1 && days <= 365) return days;
        } catch (NumberFormatException ignored) {
        }
        throw new IllegalArgumentException("请输入 1–365 的整数天数");
    }

    private Spinner picker(String[] labels) {
        Spinner picker = new Spinner(getContext());
        picker.setAdapter(new ArrayAdapter<>(getContext(), android.R.layout.simple_spinner_dropdown_item, labels));
        return picker;
    }

    private void showError(String error) {
        message.setText(error);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private final class FeedAdapter extends RecyclerView.Adapter<FeedHolder> {
        private final List<JSONObject> visible = new ArrayList<>();

        void setItems(List<JSONObject> rows) {
            visible.clear();
            visible.addAll(rows);
            notifyDataSetChanged();
        }

        @Override public int getItemCount() { return visible.size(); }

        @Override
        public FeedHolder onCreateViewHolder(ViewGroup parent, int viewType) {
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
            return new FeedHolder(card, body);
        }

        @Override
        public void onBindViewHolder(FeedHolder holder, int position) {
            JSONObject item = visible.get(position);
            holder.body.removeAllViews();
            JSONObject extra = item.optJSONObject("extra");
            String when = extra != null && extra.optBoolean("timeUnknown") ? "时间未知"
                : NativeViewUtils.formatTime(item.optLong("ts"), "时间未知");
            if (extra != null && extra.optBoolean("tsApprox")) when = "≈" + when;
            String header = item.optString("source") + " · " + item.optString("kind") + " · "
                + item.optString("accountLabel", item.optString("author")) + "\n" + when
                + (item.optBoolean("read") ? "" : " · 未读");
            addText(holder.body, header, com.google.android.material.R.style.TextAppearance_Material3_LabelMedium);
            String title = item.optString("title");
            if (!title.isEmpty()) addText(holder.body, title, com.google.android.material.R.style.TextAppearance_Material3_TitleMedium);
            String text = item.optString("text");
            if (!text.isEmpty()) addText(holder.body, text, com.google.android.material.R.style.TextAppearance_Material3_BodyMedium);
            JSONArray images = item.optJSONArray("images");
            if (images != null) {
                for (int i = 0; i < images.length(); i++) {
                    String imageUrl = images.optString(i);
                    if (imageUrl.isEmpty()) continue;
                    MaterialButton image = new MaterialButton(getContext());
                    image.setText("打开图片 " + (i + 1));
                    image.setOnClickListener(v -> NativeViewUtils.openLink(getContext(), imageUrl, message));
                    holder.body.addView(image);
                }
            }
            String url = item.optString("url");
            if (!url.isEmpty()) {
                MaterialButton open = new MaterialButton(getContext());
                open.setText("打开原文");
                open.setOnClickListener(v -> NativeViewUtils.openLink(getContext(), url, message));
                holder.body.addView(open);
            }
            if (!item.optBoolean("read")) {
                String id = item.optString("id");
                MaterialButton read = new MaterialButton(getContext());
                read.setText("标为已读");
                read.setEnabled(!id.isEmpty());
                read.setOnClickListener(v -> markRead(new JSONArray().put(id), read));
                holder.body.addView(read);
            }
        }
    }

    private void addText(LinearLayout body, String text, int style) {
        TextView view = new TextView(getContext());
        view.setText(text);
        view.setTextAppearance(style);
        body.addView(view);
    }

    private static final class FeedHolder extends RecyclerView.ViewHolder {
        final LinearLayout body;

        FeedHolder(MaterialCardView card, LinearLayout body) {
            super(card);
            this.body = body;
        }
    }
}
