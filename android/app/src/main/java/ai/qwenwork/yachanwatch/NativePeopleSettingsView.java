package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.card.MaterialCardView;
import com.google.android.material.textfield.TextInputEditText;
import com.google.android.material.textfield.TextInputLayout;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Names for people already present in the watch list. */
public final class NativePeopleSettingsView extends ScrollView {
    private final NativeEngineBridge engine;
    private final LinearLayout body;
    private final TextView message;
    private final List<View> controls = new ArrayList<>();
    private int generation;
    private boolean busy;

    public NativePeopleSettingsView(Context context, NativeEngineBridge engine) {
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
        if (busy) return;
        int request = ++generation;
        message.setText("读取监控名单…");
        engine.call("state", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                JSONObject settings = value instanceof JSONObject ? ((JSONObject) value).optJSONObject("settings") : null;
                JSONArray people = settings == null ? null : settings.optJSONArray("talents");
                if (!validPeople(people)) {
                    message.setText("监控名单格式无效。");
                    return;
                }
                body.removeAllViews();
                controls.clear();
                TextView hint = new TextView(getContext());
                hint.setText("修改名称后，点击对应人员的保存按钮。链接可在「监控链接」中管理。");
                body.addView(hint);
                message.setText(people.length() == 0 ? "暂无监控人员。" : "");
                body.addView(message);
                for (int i = 0; i < people.length(); i++) addPerson(people.optJSONObject(i));
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) message.setText("读取监控名单失败；请检查应用状态。");
            }
        });
    }

    private void addPerson(JSONObject person) {
        String key = person.optString("key");
        String[] savedName = {person.optString("name")};
        MaterialCardView card = new MaterialCardView(getContext());
        LinearLayout row = new LinearLayout(getContext());
        row.setOrientation(LinearLayout.VERTICAL);
        int padding = dp(16);
        row.setPadding(padding, padding, padding, padding);
        TextInputLayout box = new TextInputLayout(getContext());
        box.setHint("名称");
        TextInputEditText name = new TextInputEditText(getContext());
        name.setSingleLine(true);
        name.setText(savedName[0]);
        box.addView(name);
        row.addView(box);
        TextView status = new TextView(getContext());
        row.addView(status);
        MaterialButton save = new MaterialButton(getContext());
        save.setText("保存");
        row.addView(save);
        controls.add(name);
        controls.add(save);
        save.setOnClickListener(v -> {
            String raw = name.getText() == null ? "" : name.getText().toString();
            String nextName = raw.trim();
            if (nextName.isEmpty()) {
                status.setText("名称不能为空。");
                return;
            }
            JSONObject edit = new JSONObject();
            try {
                edit.put("key", key);
                if (!raw.equals(savedName[0])) edit.put("name", nextName);
                if (edit.length() == 1) {
                    status.setText("没有需要保存的更改。");
                    return;
                }
                JSONObject patch = new JSONObject().put("talents", new JSONArray().put(edit));
                generation++;
                setBusy(true);
                status.setText("保存中…");
                engine.call("setSettings", new JSONArray().put(patch), new NativeEngineBridge.Callback() {
                    @Override
                    public void onSuccess(Object value) {
                        setBusy(false);
                        JSONArray people = value instanceof JSONObject ? ((JSONObject) value).optJSONArray("talents") : null;
                        JSONObject updated = findPerson(people, key);
                        if (updated == null || !(updated.opt("name") instanceof String)) {
                            status.setText("保存结果格式无效；请重新读取名单。");
                            return;
                        }
                        savedName[0] = updated.optString("name");
                        name.setText(savedName[0]);
                        status.setText("已保存。");
                    }

                    @Override
                    public void onFailure(String error) {
                        setBusy(false);
                        status.setText("保存失败；请检查应用状态。");
                    }
                });
            } catch (JSONException e) {
                status.setText("无法创建监控名单设置。");
            }
        });
        card.addView(row);
        LayoutParams params = new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(12);
        body.addView(card, params);
    }

    private static boolean validPeople(JSONArray people) {
        if (people == null) return false;
        for (int i = 0; i < people.length(); i++) {
            JSONObject person = people.optJSONObject(i);
            if (person == null || person.optString("key").isEmpty()
                || !(person.opt("name") instanceof String)) return false;
        }
        return true;
    }

    private static JSONObject findPerson(JSONArray people, String key) {
        if (people == null) return null;
        for (int i = 0; i < people.length(); i++) {
            JSONObject person = people.optJSONObject(i);
            if (person != null && key.equals(person.optString("key"))) return person;
        }
        return null;
    }

    private void setBusy(boolean value) {
        busy = value;
        for (View control : controls) control.setEnabled(!value);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
