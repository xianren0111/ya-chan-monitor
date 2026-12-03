package ai.qwenwork.yachanwatch;

import android.content.Context;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import com.google.android.material.button.MaterialButton;
import com.google.android.material.card.MaterialCardView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/** Native live board backed by the existing monitoring engine. */
public final class NativeLiveView extends LinearLayout {
    private final NativeEngineBridge engine;
    private final TextView message;
    private final LiveAdapter adapter = new LiveAdapter();
    private int generation;

    public NativeLiveView(Context context, NativeEngineBridge engine) {
        super(context);
        this.engine = engine;
        setOrientation(VERTICAL);
        int padding = dp(12);
        setPadding(padding, padding, padding, 0);
        message = new TextView(context);
        addView(message);
        RecyclerView board = new RecyclerView(context);
        board.setLayoutManager(new LinearLayoutManager(context));
        board.setAdapter(adapter);
        addView(board, new LayoutParams(LayoutParams.MATCH_PARENT, 0, 1));
    }

    public void refresh() {
        int request = ++generation;
        message.setText("读取直播看板…");
        engine.call("state", new JSONArray(), new NativeEngineBridge.Callback() {
            @Override
            public void onSuccess(Object value) {
                if (request != generation) return;
                JSONArray live = value instanceof JSONObject ? ((JSONObject) value).optJSONArray("live") : null;
                if (live == null) {
                    message.setText("直播看板数据格式无效");
                    return;
                }
                List<JSONObject> rows = new ArrayList<>();
                for (int i = 0; i < live.length(); i++) {
                    JSONObject row = live.optJSONObject(i);
                    if (row == null) {
                        message.setText("直播条目格式无效");
                        return;
                    }
                    rows.add(row);
                }
                adapter.setItems(rows);
                message.setText(rows.isEmpty() ? "直播看板为空" : "直播看板");
            }

            @Override
            public void onFailure(String error) {
                if (request == generation) message.setText("读取直播看板失败：" + error);
            }
        });
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private final class LiveAdapter extends RecyclerView.Adapter<LiveHolder> {
        private final List<JSONObject> rows = new ArrayList<>();

        void setItems(List<JSONObject> items) {
            rows.clear();
            rows.addAll(items);
            notifyDataSetChanged();
        }

        @Override public int getItemCount() { return rows.size(); }

        @Override
        public LiveHolder onCreateViewHolder(ViewGroup parent, int viewType) {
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
            return new LiveHolder(card, body);
        }

        @Override
        public void onBindViewHolder(LiveHolder holder, int position) {
            JSONObject row = rows.get(position);
            holder.body.removeAllViews();
            boolean live = row.optBoolean("live");
            String label = row.optString("label");
            addText(holder.body, (live ? "直播中 · " : "待播 · ") + label,
                com.google.android.material.R.style.TextAppearance_Material3_TitleMedium);
            String title = row.optString("title");
            if (!title.isEmpty()) addText(holder.body, title, com.google.android.material.R.style.TextAppearance_Material3_BodyLarge);
            String detail = row.optString("detail");
            if (!detail.isEmpty()) addText(holder.body, detail, com.google.android.material.R.style.TextAppearance_Material3_BodyMedium);
            long start = row.optLong(live ? "startedAt" : "lastStart", 0);
            long end = row.optLong("lastEnd", 0);
            long lastSeen = row.optLong("lastSeenLiveAt", 0);
            String times;
            if (live) {
                times = "开播：" + NativeViewUtils.formatTime(start, "时间未知");
                if (lastSeen > 0) times += "\n最后确认：" + NativeViewUtils.formatTime(lastSeen, "时间未知");
            } else if (start > 0 || end > 0) {
                String endLabel = "twitch".equals(row.optString("source")) ? "发现结束：" : "上次结束：";
                times = "上次开播：" + NativeViewUtils.formatTime(start, "时间未知")
                    + "\n" + endLabel + NativeViewUtils.formatTime(end, "时间未知");
            } else {
                times = "尚未开播";
            }
            addText(holder.body, times, com.google.android.material.R.style.TextAppearance_Material3_BodyMedium);
            String url = row.optString("url");
            if (!url.isEmpty()) {
                MaterialButton open = new MaterialButton(getContext());
                open.setText("进入");
                open.setOnClickListener(v -> NativeViewUtils.openLink(getContext(), url, message));
                holder.body.addView(open);
            }
        }
    }

    private void addText(LinearLayout body, String text, int style) {
        TextView view = new TextView(getContext());
        view.setText(text);
        view.setTextAppearance(style);
        body.addView(view);
    }

    private static final class LiveHolder extends RecyclerView.ViewHolder {
        final LinearLayout body;

        LiveHolder(MaterialCardView card, LinearLayout body) {
            super(card);
            this.body = body;
        }
    }
}
