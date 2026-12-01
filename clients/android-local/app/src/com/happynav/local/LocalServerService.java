package com.happynav.local;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 常驻前台服务：
 * 1. 让本机 Node 进程在退到后台后不被轻易回收；进程被杀后按 START_STICKY 重建并重新拉起 Node。
 * 2. 轮询 Node 的 /api/notifications，把小鱼发来的新消息发成系统通知。
 *
 * 为什么用轮询而不是 Node→Android 的 JNI 回调：
 * libnode 是预编译的 nodejs-mobile，加原生 addon 要为 3 个 ABI 分别编译并注入，
 * 还要在 Node 线程里 AttachCurrentThread 调 Java，失败面大且会动到已经稳定的启动链。
 * 本机回环 HTTP 每 4 秒一次，开销可以忽略；进程重建后轮询线程也会自动恢复，
 * 而且消息本身已经落在 data/notifications.jsonl 里，不会因为一次轮询失败就丢。
 */
public class LocalServerService extends Service {

    private static final String TAG = "NodeSpike";
    private static final String CHANNEL_ID = "local-server";
    private static final String MSG_CHANNEL_ID = "messages";
    private static final int NOTIF_ID = 3001;

    private static final String PREFS = "notify";
    private static final String KEY_SINCE = "since";
    private static final long POLL_MS = 4000;

    private volatile boolean running = false;
    private Thread pollThread;

    public static void start(Context ctx) {
        Intent i = new Intent(ctx, LocalServerService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable t) {
            Log.e(TAG, "start foreground service failed", t);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannels();
        // startForegroundService 要求 5 秒内进入前台，这里先挂通知
        startForeground(NOTIF_ID, buildNotification("本地服务运行中"));
        startPolling();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            NodeRunner.ensureStarted(this);
            startForeground(NOTIF_ID, buildNotification("本地服务运行中"));
        } catch (Throwable t) {
            Log.e(TAG, "ensure node from service failed", t);
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (pollThread != null) pollThread.interrupt();
        super.onDestroy();
    }

    /* ---------------- 消息轮询 ---------------- */

    private void startPolling() {
        if (running) return;
        running = true;
        pollThread = new Thread(new Runnable() {
            @Override
            public void run() {
                while (running) {
                    try {
                        pollOnce();
                    } catch (Throwable t) {
                        Log.w(TAG, "notify poll failed: " + t.getMessage());
                    }
                    try {
                        Thread.sleep(POLL_MS);
                    } catch (InterruptedException e) {
                        return;
                    }
                }
            }
        }, "notify-poll");
        pollThread.start();
    }

    private void pollOnce() throws Exception {
        SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
        long since = sp.getLong(KEY_SINCE, 0L);
        if (since <= 0L) {
            /* 第一次运行（含从 1.6 升级）：从现在开始，不补发历史消息 */
            sp.edit().putLong(KEY_SINCE, System.currentTimeMillis()).apply();
            return;
        }

        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://127.0.0.1:" + NodeRunner.PORT + "/api/notifications?since=" + since);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(2000);
            conn.setReadTimeout(3000);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) return;

            StringBuilder sb = new StringBuilder();
            BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), "UTF-8"));
            try {
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
            } finally {
                r.close();
            }

            JSONObject obj = new JSONObject(sb.toString());
            JSONArray items = obj.optJSONArray("items");
            if (items == null || items.length() == 0) return;

            long max = since;
            boolean foreground = MainActivity.isForeground();
            for (int i = 0; i < items.length(); i++) {
                JSONObject it = items.optJSONObject(i);
                if (it == null) continue;
                long ts = it.optLong("ts", 0L);
                if (ts <= since) continue;
                if (ts > max) max = ts;
                /* 应用在前台时不打扰：消息在页面上本来就能看到 */
                if (foreground) continue;
                postMessage(it);
            }
            if (max > since) sp.edit().putLong(KEY_SINCE, max).apply();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void postMessage(JSONObject it) {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        String title = it.optString("title", "小鱼");
        String body = it.optString("body", "发来一条新消息");
        String path = it.optString("path", "/");
        long ts = it.optLong("ts", System.currentTimeMillis());

        String eventId = it.optString("id", String.valueOf(ts));
        int nid = eventId.hashCode() & 0x7fffffff;
        if (nid == 0 || nid == NOTIF_ID) nid = 3002 + Math.abs(eventId.hashCode() % 500);

        Intent open = new Intent(this, MainActivity.class);
        open.putExtra(MainActivity.EXTRA_PATH, path);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, nid, open, piFlags);

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) b = new Notification.Builder(this, MSG_CHANNEL_ID);
        else b = new Notification.Builder(this);

        b.setContentTitle(title)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setAutoCancel(true)
                .setWhen(ts)
                .setShowWhen(true)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setContentIntent(pi);
        if (Build.VERSION.SDK_INT < 26) b.setPriority(Notification.PRIORITY_HIGH);

        try {
            nm.notify(nid, b.build());
        } catch (Throwable t) {
            Log.w(TAG, "post notify failed: " + t.getMessage());
        }
    }

    /* ---------------- 通知渠道 ---------------- */

    private void createChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;

        NotificationChannel service = new NotificationChannel(CHANNEL_ID, "本地服务", NotificationManager.IMPORTANCE_LOW);
        service.setDescription("保持与鱼本地服务在后台运行");
        service.setShowBadge(false);
        nm.createNotificationChannel(service);

        NotificationChannel msg = new NotificationChannel(MSG_CHANNEL_ID, "消息提醒", NotificationManager.IMPORTANCE_HIGH);
        msg.setDescription("小鱼发来新消息时在通知栏提醒");
        msg.enableVibration(true);
        msg.setShowBadge(true);
        nm.createNotificationChannel(msg);
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) piFlags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, piFlags);

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) b = new Notification.Builder(this, CHANNEL_ID);
        else b = new Notification.Builder(this);

        return b.setContentTitle("与鱼 · 本地服务")
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setOngoing(true)
                .setContentIntent(pi)
                .build();
    }
}
