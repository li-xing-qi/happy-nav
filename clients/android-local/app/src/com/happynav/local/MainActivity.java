package com.happynav.local;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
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
    private static final int PORT = 3000;
    private static final String ASSET_DIR = "nodejs-project";
    private static final String ASSET_VERSION = "1.5.0";
    /* 首次启动填的管理员名字，放在 getFilesDir() 根下：
     * 不属于 assets/nodejs-project，升级覆盖代码时永远不会被删。 */
    private static final String ADMIN_FILE = "local-admin.txt";

    private native void startNode(String scriptPath);

    private TextView statusView;
    private WebView webView;
    private static final int REQ_MIC = 1001;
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

        // 顺序不能反：nodejni 依赖 libnode.so 里的 node::Start 符号
        try {
            System.loadLibrary("node");
            Log.i(TAG, "libnode.so loaded");
            System.loadLibrary("nodejni");
            Log.i(TAG, "libnodejni.so loaded");
        } catch (Throwable t) {
            Log.e(TAG, "loadLibrary failed", t);
            setStatus("加载 native 库失败（ABI 需 arm64-v8a）: " + t);
            return;
        }

        final File projectDir = new File(getFilesDir(), ASSET_DIR);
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

    /* ---------------- 启动本机 Node ---------------- */

    private void startServer(final File projectDir) {
        try {
            copyAssets(ASSET_DIR, projectDir);
        } catch (IOException e) {
            Log.e(TAG, "copy assets failed", e);
            setStatus("拷贝 assets 失败: " + e.getMessage());
            return;
        }

        final String script = new File(projectDir, "main.js").getAbsolutePath();
        setStatus("Node 启动中…  (" + script + ")");

        Thread nodeThread = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    startNode(script);
                } catch (Throwable t) {
                    Log.e(TAG, "startNode crashed", t);
                    postStatus("Node 崩溃: " + t);
                }
            }
        }, "node-main");
        nodeThread.start();

        Thread probeThread = new Thread(new Runnable() {
            @Override
            public void run() {
                for (int i = 0; i < 50; i++) {          // 50 * 200ms = 10s
                    if (probeServer()) {
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                setStatus("已连接 127.0.0.1:" + PORT);
                                webView.loadUrl("http://127.0.0.1:" + PORT + "/");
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

    /* ---------------- assets 解压：只覆盖代码，保留用户数据 ---------------- */

    /** 递归拷贝 assets；版本一致则跳过。
     *  升级（已有 .version 且版本不同）时不再整目录删除，只覆盖代码文件，
     *  data/ 与 workspace/ 里的真实数据（聊天、房间、记忆、表情、人设）原样保留。 */
    private void copyAssets(String assetPath, File destDir) throws IOException {
        File marker = new File(destDir, ".version");
        if (marker.isFile() && ASSET_VERSION.equals(readAll(marker))) {
            Log.i(TAG, "assets up-to-date, skip copy");
            return;
        }
        boolean fresh = !marker.isFile();
        copyDir(assetPath, destDir, "", fresh);
        writeAll(marker, ASSET_VERSION);
    }

    private void copyDir(String assetPath, File destDir, String rel, boolean fresh) throws IOException {
        String[] children = getAssets().list(assetPath);
        if (children == null || children.length == 0) {
            // 单个文件
            if (destDir.isDirectory()) {
                destDir = new File(destDir, new File(assetPath).getName());
            }
            if (!fresh && isUserDataPath(rel)) {
                Log.i(TAG, "keep user data: " + rel);
                return;
            }
            copyFile(assetPath, destDir);
            return;
        }
        if (!destDir.exists() && !destDir.mkdirs()) {
            throw new IOException("mkdirs failed: " + destDir);
        }
        for (String child : children) {
            String childRel = rel.isEmpty() ? child : rel + "/" + child;
            copyDir(assetPath + "/" + child, new File(destDir, child), childRel, fresh);
        }
    }

    /** 升级时绝不覆盖的文件（相对 nodejs-project 的路径）。
     *  data/ 是聊天记录、房间存档、上传；workspace/ 下是人设、记忆、心情、表情库。 */
    private boolean isUserDataPath(String rel) {
        if (rel == null || rel.isEmpty()) return false;
        if (rel.equals("data") || rel.startsWith("data/")) return true;
        /* config.json 里是用户填的 AI key / TTS 配置，升级时绝不能覆盖 */
        if (rel.equals("config.json")) return true;
        if (rel.equals("workspace/AGENTS.md") || rel.equals("workspace/MEMORY.md")
                || rel.equals("workspace/chatlog.jsonl") || rel.equals("workspace/shared-state.json")
                || rel.equals("workspace/config.json")) return true;
        return rel.startsWith("workspace/data/")
                || rel.startsWith("workspace/memory/data/")
                || rel.startsWith("workspace/memes/")
                || rel.startsWith("workspace/pics/");
    }

    private void copyFile(String assetPath, File dest) throws IOException {
        File parent = dest.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("mkdirs failed: " + parent);
        }
        InputStream in = getAssets().open(assetPath);
        OutputStream out = new FileOutputStream(dest);
        try {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
            }
        } finally {
            try {
                in.close();
            } catch (IOException ignored) {
            }
            out.close();
        }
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
    protected void onDestroy() {
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
