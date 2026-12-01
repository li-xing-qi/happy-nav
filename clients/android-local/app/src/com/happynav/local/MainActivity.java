package com.happynav.local;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.util.TypedValue;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;

public class MainActivity extends Activity {

    private static final String TAG = "NodeSpike";
    private static final int PORT = NodeRunner.PORT;
    /* 首次启动填的账号名，放在 getFilesDir() 根下：
     * 不属于 assets/nodejs-project，升级覆盖代码时永远不会被删。 */
    private static final String ADMIN_FILE = "local-admin.txt";

    private static final int REQ_MIC = 1001;
    private static final int REQ_NOTIFY = 1002;

    /* 通知点击时带的站内路径，例如 /chat?room=AB12 或 /yu */
    public static final String EXTRA_PATH = "path";
    private static volatile boolean foreground = false;
    /* WebView 是否已经加载过首页；用于后台点通知时判断直接跳转还是先记下来 */
    private boolean pageLoaded = false;
    private String pendingPath = null;

    public static boolean isForeground() {
        return foreground;
    }

    /* Node 原生入口由 NodeRunner 调用；static 让前台服务重建进程时也能复用 */
    public static native void startNode(String scriptPath);

    private TextView statusView;
    private WebView webView;
    /* WebView 请求麦克风时如果系统还没授权，先把这个请求挂起，等用户点完权限弹窗再放行 */
    private PermissionRequest pendingAudioRequest;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);

        statusView = new TextView(this);
        statusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        statusView.setPadding(24, 24, 24, 24);
        statusView.setText("准备中…");
        root.addView(statusView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        /* 语音条 / 合成语音要能自动播放；getUserMedia 在 127.0.0.1 属于安全上下文 */
        ws.setMediaPlaybackRequiresUserGesture(false);
        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        boolean wantsAudio = false;
                        for (String res : request.getResources()) {
                            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) wantsAudio = true;
                        }
                        if (!wantsAudio) {
                            request.deny();
                            return;
                        }
                        if (Build.VERSION.SDK_INT < 23
                                || checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                            request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                        } else {
                            pendingAudioRequest = request;
                            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
                        }
                    }
                });
            }
        });
        root.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);

        pendingPath = sanitizePath(getIntent() == null ? null : getIntent().getStringExtra(EXTRA_PATH));

        final File projectDir = new File(getFilesDir(), "nodejs-project");
        String admin = readAdminName();
        if (admin.isEmpty()) {
            setStatus("第一次使用，请先起个名字");
            promptAdminName(projectDir);
        } else {
            startServer(projectDir);
        }
    }

    /* ---------------- 首次启动：输入名字作为默认管理员 ---------------- */

    private String readAdminName() {
        File f = new File(getFilesDir(), ADMIN_FILE);
        if (!f.isFile()) return "";
        return readAll(f).trim();
    }

    private void writeAdminName(String name) {
        try {
            writeAll(new File(getFilesDir(), ADMIN_FILE), name);
        } catch (IOException e) {
            Log.e(TAG, "save admin name failed", e);
        }
    }

    private void promptAdminName(final File projectDir) {
        final EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint("例如：小鱼");
        int pad = (int) (16 * getResources().getDisplayMetrics().density);
        input.setPadding(pad, pad / 2, pad, pad / 2);

        new AlertDialog.Builder(this)
                .setTitle("设置账号名")
                .setMessage("第一次使用，账号名会显示在所有板块里；以后想改显示名，到首页「设置 → 账号名」修改即可。")
                .setView(input)
                .setCancelable(false)
                .setPositiveButton("进入", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface d, int which) {
                        String name = input.getText().toString().trim();
                        if (name.isEmpty()) name = "管理员";
                        if (name.length() > 24) name = name.substring(0, 24);
                        writeAdminName(name);
                        startServer(projectDir);
                    }
                })
                .show();
    }

    /* ---------------- 启动本机 Node + 前台服务 ---------------- */

    private void startServer(final File projectDir) {
        /* Android 13+ 前台服务通知需要运行时授权；拒绝也不影响服务本身，只是通知不展示。
           放在账号名弹窗之后请求，避免两个弹窗叠在一起。 */
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFY);
        }

        setStatus("Node 启动中…");
        try {
            NodeRunner.ensureStarted(this);
        } catch (Throwable t) {
            Log.e(TAG, "start node failed", t);
            setStatus("启动失败（ABI 需 arm64-v8a / armeabi-v7a / x86_64）: " + t.getMessage());
            return;
        }
        /* 让进程在后台继续存活；通知渠道失败也不影响 Node */
        LocalServerService.start(this);

        Thread probeThread = new Thread(new Runnable() {
            @Override
            public void run() {
                for (int i = 0; i < 50; i++) {          // 50 * 200ms = 10s
                    if (probeServer()) {
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                setStatus("已连接 127.0.0.1:" + PORT);
                                String p = pendingPath;
                                pendingPath = null;
                                webView.loadUrl("http://127.0.0.1:" + PORT + (p == null ? "/" : p));
                                pageLoaded = true;
                            }
                        });
                        return;
                    }
                    try {
                        Thread.sleep(200);
                    } catch (InterruptedException ignored) {
                        return;
                    }
                }
                postStatus("连接失败：10 秒内 127.0.0.1:" + PORT + " 无响应");
            }
        }, "node-probe");
        probeThread.start();
    }

    private boolean probeServer() {
        Socket s = new Socket();
        try {
            s.connect(new InetSocketAddress("127.0.0.1", PORT), 300);
            return true;
        } catch (IOException e) {
            return false;
        } finally {
            try {
                s.close();
            } catch (IOException ignored) {
            }
        }
    }

    private void setStatus(String text) {
        Log.i(TAG, "status: " + text);
        statusView.setText(text);
    }

    private void postStatus(final String text) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                setStatus(text);
            }
        });
    }

    private String readAll(File f) {
        try {
            InputStream in = new java.io.FileInputStream(f);
            try {
                byte[] b = new byte[(int) f.length()];
                int n = in.read(b);
                return n > 0 ? new String(b, 0, n, "UTF-8").trim() : "";
            } finally {
                in.close();
            }
        } catch (IOException e) {
            return "";
        }
    }

    private void writeAll(File f, String text) throws IOException {
        OutputStream out = new FileOutputStream(f);
        try {
            out.write(text.getBytes("UTF-8"));
        } finally {
            out.close();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_MIC || pendingAudioRequest == null) return;
        boolean ok = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        try {
            if (ok) pendingAudioRequest.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            else pendingAudioRequest.deny();
        } catch (Throwable t) {
            Log.e(TAG, "grant audio permission failed", t);
        }
        pendingAudioRequest = null;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String p = sanitizePath(intent == null ? null : intent.getStringExtra(EXTRA_PATH));
        if (p == null) return;
        if (pageLoaded && webView != null) {
            webView.loadUrl("http://127.0.0.1:" + PORT + p);
        } else {
            pendingPath = p;
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        foreground = true;
    }

    @Override
    protected void onPause() {
        foreground = false;
        super.onPause();
    }

    /* 只接受站内绝对路径，防止外部 Intent 塞进奇怪地址 */
    private static String sanitizePath(String p) {
        if (p == null) return null;
        p = p.trim();
        if (!p.startsWith("/") || p.startsWith("//") || p.length() > 200) return null;
        if (p.indexOf('\\') >= 0 || p.indexOf('\n') >= 0 || p.indexOf('\r') >= 0) return null;
        return p;
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
