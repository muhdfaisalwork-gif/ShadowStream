"""
build_android_apk.py — build a real, installable, standalone Android app with offline UI,
native Picture-in-Picture (PiP), Android DownloadManager, immersive video fullscreen,
and permanent keystore signing.

Features:
1. Offline Asset Bundling: Packages frontend/dist into assets/www/ so the app boots in 0ms
   even offline, with local asset interception while allowing live API & stream requests.
2. Picture-in-Picture (PiP): Video automatically floats over home screen on user leave.
3. System DownloadManager: Native download notifications with progress bars in notification shade.
4. Immersive Fullscreen: WebChromeClient custom view integration in sensor landscape.
5. Multi-Density Icons: Crisp launcher icons for mdpi, hdpi, xhdpi, xxhdpi, xxxhdpi.
6. Permanent Keystore: Stable upload keystore (.secrets/shadowstream-upload.keystore).

Usage:
    python scraper/build_android_apk.py                 # build + bundle + sign
    python scraper/build_android_apk.py --verify APK    # inspect an existing apk
    python scraper/build_android_apk.py --keystore-info # where the key lives
"""

import argparse
import os
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path
try:
    from PIL import Image
except ImportError:
    Image = None

REPO = Path(__file__).resolve().parent.parent

EXE = ".exe" if os.name == "nt" else ""
BUILD_TOOLS = Path(os.environ.get("ANDROID_BUILD_TOOLS", str(REPO / ".android-tools" / "android-14")))
SCRATCH = Path(r"C:\Users\Lucifer\.gemini\antigravity\brain\9b67df9c-ed18-47e9-89da-a96f43a473c9\scratch")
AAPT2 = (BUILD_TOOLS / f"aapt2{EXE}") if (BUILD_TOOLS / f"aapt2{EXE}").exists() else (SCRATCH / f"aapt2{EXE}")
R8_JAR = (BUILD_TOOLS / "lib" / "d8.jar") if (BUILD_TOOLS / "lib" / "d8.jar").exists() else (SCRATCH / "r8.jar")
ANDROID_JAR = Path(os.environ.get("ANDROID_PLATFORM_JAR", "")) if os.environ.get("ANDROID_PLATFORM_JAR") else (
    (REPO / ".android-tools" / "android-34" / "android.jar") if (REPO / ".android-tools" / "android-34" / "android.jar").exists() else (SCRATCH / "android.jar")
)

def _detect_jdk_bin():
    for candidate in (
        os.environ.get("JAVA_HOME", ""),
        shutil.which("javac") and str(Path(shutil.which("javac")).resolve().parent.parent) or "",
        r"C:\Users\Lucifer\.antigravity\extensions\redhat.java-1.54.0-win32-x64\jre\21.0.10-win32-x86_64",
    ):
        if candidate:
            p = Path(candidate)
            b = p / "bin" if (p / "bin" / f"javac{EXE}").exists() else p
            if (b / f"javac{EXE}").exists():
                return b
    return Path(r"C:\Users\Lucifer\.antigravity\extensions\redhat.java-1.54.0-win32-x64\jre\21.0.10-win32-x86_64\bin")

JDK = _detect_jdk_bin()
ADS_LIBS_DIR = REPO / ".android-tools" / "ads"
ZIPALIGN = BUILD_TOOLS / f"zipalign{EXE}"
APKSIGNER_JAR = BUILD_TOOLS / "lib" / "apksigner.jar"
OUT_DIR = REPO / "packaging" / "android"
DOWNLOADS_DIR = REPO / "downloads"
BUILD = REPO / ".apkbuild"

# ---------------------------------------------------------------- identity
PACKAGE = "com.streamapp.app"
APP_NAME = "ShadowStream"
MIN_SDK = 24
TARGET_SDK = 34
VERSION_CODE = 296
VERSION_NAME = "2.4.56"
APP_URL = "https://ssmoviestvs.site"
ADMOB_APP_ID = "ca-app-pub-6153181915558699~3081162043"
ADMOB_BANNER_UNIT_ID = "ca-app-pub-6153181915558699/4134243478"

# Signing material
KEYSTORE = Path(os.environ.get(
    "SHADOWSTREAM_KEYSTORE_PATH", str(REPO / ".secrets" / "shadowstream-upload.keystore")))
KEY_ALIAS = os.environ.get("SHADOWSTREAM_KEY_ALIAS", "shadowstream")
KEYSTORE_PASS = os.environ.get("SHADOWSTREAM_KEYSTORE_PASS", "")


def load_password():
    if KEYSTORE_PASS:
        return KEYSTORE_PASS
    note = KEYSTORE.parent / "keystore-password.txt"
    if note.is_file():
        for line in note.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.strip().lower().startswith("password"):
                return line.split(":", 1)[1].strip()
    return ""


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", **kw)


def check_toolchain():
    global KEYSTORE_PASS
    KEYSTORE_PASS = load_password()
    missing = []
    for label, p in (("aapt2", AAPT2), ("android.jar", ANDROID_JAR), ("r8.jar", R8_JAR),
                     ("zipalign", ZIPALIGN), ("apksigner.jar", APKSIGNER_JAR)):
        if not p.exists():
            missing.append(label)
    for tool in (f"java{EXE}", f"javac{EXE}", f"keytool{EXE}", f"jarsigner{EXE}"):
        if not (JDK / tool).exists():
            missing.append(tool)
    if missing:
        print("FATAL: missing toolchain pieces: " + ", ".join(missing))
        sys.exit(2)


def ensure_keystore():
    if KEYSTORE.exists():
        print(f"  using existing keystore: {KEYSTORE}  ({KEYSTORE.stat().st_size:,} bytes)")
        return
    if not KEYSTORE_PASS:
        print("\nNo keystore yet and SHADOWSTREAM_KEYSTORE_PASS is not set.")
        sys.exit(3)
    KEYSTORE.parent.mkdir(parents=True, exist_ok=True)
    print(f"  creating upload keystore: {KEYSTORE}")
    r = run([str(JDK / f"keytool{EXE}"), "-genkeypair",
             "-keystore", str(KEYSTORE), "-storetype", "PKCS12",
             "-storepass", KEYSTORE_PASS, "-keypass", KEYSTORE_PASS,
             "-alias", KEY_ALIAS, "-keyalg", "RSA", "-keysize", "4096",
             "-validity", "10950",
             "-dname", "CN=ShadowStream, OU=Mobile, O=ShadowStream, L=Karachi, ST=Sindh, C=PK"])
    if r.returncode != 0:
        print("FATAL: keytool failed\n", r.stdout, r.stderr)
        sys.exit(2)


JAVA_SOURCE = r'''package {pkg};

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.BroadcastReceiver;
import android.content.IntentFilter;
import android.database.Cursor;
import android.provider.Settings;
import android.app.PictureInPictureParams;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.util.Rational;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.graphics.Bitmap;
import android.view.Gravity;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.Toast;

import java.io.InputStream;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.lang.reflect.Method;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends Activity {{

    private static final String[] AD_DOMAINS = new String[] {{
        "sodlessteargas.com", "adsterra.com", "popads.net", "popcash.net",
        "monetag.com", "propellerads.com", "exoclick.com", "bet365.com",
        "1xbet.com", "trafficjunky.com", "hilltopads.com", "clickadu.com",
        "yllix.com", "adcash.com", "pubfuture.com", "richaudience.com",
        "vdo.ai", "infolinks.com", "onclicktop.com", "poppush.com",
        "ad-maven.com", "admaven.com", "juicyads.com", "clicksor.com",
        "zergnet.com", "outbrain.com", "taboola.com", "mgid.com",
        "revcontent.com", "adnxs.com", "criteo.com",
        "scorecardresearch.com", "quantserve.com",
        "adcolony.com",
        "highperformancegate.com", "effectivegate.com", "al5sm.com",
        "whomeverwhistle.com", "profitablegatetocontent.com", "onclickperformance.com",
        "deloton.com", "glispa.com", "adkeep.net", "creativecdn.com",
        "cpmstar.com", "adtrue.com", "inpagepush.com", "pushame.com",
        "propellerclick.com", "propu.sh", "onclickalgo.com", "onclkds.com",
        "ad-delivery.net", "trafficstars.com", "bidgear.com", "adsco.re",
        "adexc.net", "adkernel.com", "galaksion.com", "adxadserv.com",
        "rollerads.com", "clickaine.com", "evadav.com", "richpush.co",
        "coinhive.com", "coin-hive.com", "cryptoloot.pro", "jscache.com",
        "adpushup.com", "ezoic.com", "a-ads.com", "realsrv.com",
        "tsyndicate.com", "serving-sys.com", "adnxs-simple.com", "media.net",
        "amazon-adsystem.com", "rubiconproject.com", "openx.net", "pubmatic.com",
        "casalemedia.com", "smartadserver.com", "spotxchange.com", "spotx.tv",
        "tremorhub.com", "sovrn.com", "lijit.com", "yieldmo.com",
        "sharethrough.com", "teads.tv", "unruly.co", "triplelift.com",
        "gumgum.com", "undertone.com", "kargo.com", "inmobi.com",
        "ironsrc.com", "applovin.com", "vungle.com", "chartboost.com",
        "fyber.com", "mintegral.com", "tapjoy.com", "flurry.com",
        "adjust.com", "appsflyer.com", "branch.io", "singular.net",
        "kochava.com", "melbet.com", "mostbet.com", "parimatch.com",
        "dafabet.com", "stake.com",
        "betwinner.com", "megapari.com", "linebet.com", "mostbet-pk.com", "pin-up.bet",
        // v2.4.41: trackers observed live on the old providers.
        "meatusbyway.cfd", "wonnotscroganisoin.cyou", "speedracelight.com",
        // v2.4.42: third-party analytics and ad scripts observed live on the
        // current provider rotation.
        "googletagmanager.com", "google-analytics.com", "static.cloudflareinsights.com",
        "cloud.umami.is", "umami.is", "soycdn.lol", "adplox.com",
        // Lotame ad iframe + tracking pixel, loaded by nontongo and vidsrc.
        "crwdcntrl.net", "lotame.com",
        // v2.4.50: rotating ad/redirect hosts observed live on vidstuck.cc.
        "turgitedioxan.shop", "mangatrafficpro.pics", "playstake.io",
        "vinnyvower.cfd", "profnaivelyepulo.cfd", "backhoemoya.cfd",
        "dogfootpalmo.cfd", "livejasmin.com", "hai8g.com"
    }};

    private static final String[] AD_PATTERNS = new String[] {{
        "adserver", "adsystem", "popcash", "popads", "propeller",
        "monetag", "clickadu", "hilltop", "adsterra", "exoclick", "trafficjunky",
        "juicyads", "onclick", "highperformancegate", "profitablegate",
        "effectivegate", "al5sm", "whomeverwhistle", "deloton", "galaksion",
        "richpush", "evadav", "rollerads", "tsyndicate", "realsrv", "bet365",
        "1xbet", "melbet", "mostbet", "parimatch", "dafabet", "stake"
    }};

    private static boolean isHostOrSubdomain(String host, String domain) {{
        if (host == null || domain == null) return false;
        String h = host.toLowerCase();
        String d = domain.toLowerCase();
        return h.equals(d) || h.endsWith("." + d);
    }}

    private static boolean isAdSenseHost(String host) {{
        if (host == null) return false;
        return isHostOrSubdomain(host, "googlesyndication.com")
            || isHostOrSubdomain(host, "googleadservices.com")
            || isHostOrSubdomain(host, "doubleclick.net")
            || host.equalsIgnoreCase("adservice.google.com")
            || isHostOrSubdomain(host, "adtrafficquality.google");
    }}

    private boolean isAdOrTracker(Uri uri) {{
        if (!noAdsActive) return false;
        if (uri == null) return false;
        String host = uri.getHost();
        if (host == null) return false;
        host = host.toLowerCase();
        // Allow first-party Google AdSense / AdMob display subresources (dismissible X button in UI);
        // popups, redirects, and all 3rd-party ad networks/TLDs remain strictly blocked below.
        if (isAdSenseHost(host)) {{
            return false;
        }}
        // The rotating ad hosts live on throwaway TLDs and change on every
        // load: t2f.<random>.cfd / zfz7hwz.<random>.cfd (the ad script),
        // meatusbyway.cfd (popunder beacon), nifty.<random>.qpon (click
        // tracker). A domain list can never keep up, but the TLD does not move.
        if (host.endsWith(".cfd") || host.endsWith(".qpon") || host.endsWith(".cyou") ||
            host.endsWith(".shop") || host.endsWith(".pics")) {{
            return true;
        }}
        for (String adDomain : AD_DOMAINS) {{
            if (host.equals(adDomain) || host.endsWith("." + adDomain)) {{
                return true;
            }}
        }}
        for (String pat : AD_PATTERNS) {{
            if (host.contains(pat)) {{
                return true;
            }}
        }}
        String fullUrl = uri.toString().toLowerCase();
        // Provider-side ad injectors are served from the provider's own host,
        // so only the path identifies them.
        //   /vidstuck.js       -> popunder + rotating tracker hosts
        //   /__ads/            -> vidsrc ad script
        //   /cdn-cgi/rum       -> analytics beacon
        //   /scripts/vidy.js   -> vidy popunder injector
        //   /api/script.js     -> vidy popunder injector (users.vidy.st)
        //   /lt/shared/        -> Lotame ad iframe
        if (fullUrl.contains("/vidstuck.js") || fullUrl.contains("/__ads/") ||
            fullUrl.contains("/cdn-cgi/rum") || fullUrl.contains("/scripts/vidy.js") ||
            fullUrl.contains("/lt/shared/")) {{
            return true;
        }}
        if (fullUrl.contains("/api/script.js") && host.contains("vidy.st")) {{
            return true;
        }}
        if (fullUrl.contains("zoneid=") || fullUrl.contains("bannerid=") ||
            fullUrl.contains("ad_id=") || fullUrl.contains("campaignid=") ||
            fullUrl.contains("aff_id=") || fullUrl.contains("/popunder") ||
            fullUrl.contains("/pop/") || fullUrl.contains("adsterra")) {{
            return true;
        }}
        return false;
    }}

    private static final String DOMAIN = "ssmoviestvs.site";
    private static final String HOME_URL = "https://" + DOMAIN + "/";
    private static final String ADMOB_APP_ID = "{admob_app_id}";
    private static final String ADMOB_BANNER_UNIT_ID = "{admob_banner_unit_id}";

    private WebView web;
    private FrameLayout rootLayout;
    private LinearLayout mainContainer;
    private FrameLayout adBannerContainer;
    private FrameLayout fullscreenContainer;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;

    private volatile boolean isVideoPlaying = false;
    private volatile boolean noAdsActive = false;
    private volatile boolean isOnPlayRoute = false;
    private boolean adBannerEnabled = false;
    private boolean adBannerDismissed = false;
    private boolean forceOfflineFallback = false;
    private long lastBackPress = 0L;
    private long updateDownloadId = -1L;
    private Uri pendingInstallUri = null;
    private BroadcastReceiver downloadReceiver = null;

    public class NativeBridge {{
        @JavascriptInterface
        public void setVideoPlaying(boolean playing) {{
            isVideoPlaying = playing;
        }}

        @JavascriptInterface
        public void triggerPiP() {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    enterPiPMode();
                }}
            }});
        }}

        @JavascriptInterface
        public void setOrientation(final String mode) {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    if ("landscape".equalsIgnoreCase(mode)) {{
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                    }} else if ("portrait".equalsIgnoreCase(mode)) {{
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
                    }} else {{
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                    }}
                }}
            }});
        }}

        @JavascriptInterface
        public void toggleOrientation() {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    int orientation = getResources().getConfiguration().orientation;
                    if (orientation == Configuration.ORIENTATION_LANDSCAPE) {{
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
                    }} else {{
                        setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                    }}
                }}
            }});
        }}

        @JavascriptInterface
        public void unlockOrientation() {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                }}
            }});
        }}

        @JavascriptInterface
        public String getAppVersion() {{
            return "{version_name}";
        }}

        @JavascriptInterface
        public int getAppVersionCode() {{
            return {version_code};
        }}

        @JavascriptInterface
        public String getAdMobAppId() {{
            return ADMOB_APP_ID;
        }}

        @JavascriptInterface
        public String getAdMobBannerUnitId() {{
            return ADMOB_BANNER_UNIT_ID;
        }}

        @JavascriptInterface
        public void setNoAdsActive(final boolean active) {{
            noAdsActive = active;
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    setNativeAdBannerVisible(!adBannerDismissed && !isOnPlayRoute);
                }}
            }});
        }}

        @JavascriptInterface
        public void setAdMobBannerVisible(final boolean visible) {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    if (visible) adBannerDismissed = false;
                    setNativeAdBannerVisible(visible && !adBannerDismissed && !isOnPlayRoute);
                }}
            }});
        }}

        @JavascriptInterface
        public void downloadMedia(final String downloadUrl, final String fileName) {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    String ua = web != null ? web.getSettings().getUserAgentString() : null;
                    handleNativeDownload(downloadUrl, ua, "attachment; filename=\"" + fileName + "\"", "video/mp4");
                }}
            }});
        }}

        @JavascriptInterface
        public void downloadUpdate(final String downloadUrl) {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    try {{
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {{
                            Toast.makeText(getApplicationContext(), "Please allow ShadowStream to install updates", Toast.LENGTH_SHORT).show();
                            Intent manageIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                            manageIntent.setData(Uri.parse("package:" + getPackageName()));
                            manageIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(manageIntent);
                        }}
                        String ua = web != null ? web.getSettings().getUserAgentString() : null;
                        String apkFileName = "ShadowStream-v" + System.currentTimeMillis() + ".apk";
                        updateDownloadId = handleNativeDownload(downloadUrl, ua, "attachment; filename=\"" + apkFileName + "\"", "application/vnd.android.package-archive");
                        Toast.makeText(getApplicationContext(), "⬇ Downloading update... Installer will open automatically when finished.", Toast.LENGTH_LONG).show();
                    }} catch (Throwable t) {{
                        Toast.makeText(getApplicationContext(), "Download error: " + t.getMessage(), Toast.LENGTH_SHORT).show();
                    }}
                }}
            }});
        }}

        @JavascriptInterface
        public void openExternalDownloader(final String mediaUrl, final String title) {{
            runOnUiThread(new Runnable() {{
                @Override
                public void run() {{
                    try {{
                        Intent intent = new Intent(Intent.ACTION_VIEW);
                        intent.setDataAndType(Uri.parse(mediaUrl), "video/*");
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(Intent.createChooser(intent, "Download / Stream with..."));
                    }} catch (Throwable t) {{
                        try {{
                            startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(mediaUrl)));
                        }} catch (Throwable ignored) {{
                            Toast.makeText(getApplicationContext(), "No external downloader app found", Toast.LENGTH_SHORT).show();
                        }}
                    }}
                }}
            }});
        }}
    }}

    @SuppressLint({{"SetJavaScriptEnabled", "JavascriptInterface"}})
    @Override
    protected void onCreate(Bundle savedInstanceState) {{
        super.onCreate(savedInstanceState);

        // Hardware acceleration keeps 1080p/4k video decode silky smooth
        getWindow().setFlags(
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        // Edge-to-edge display cutout support so Fill/Full/Crop/Stretch modes fill behind notch/camera
        if (Build.VERSION.SDK_INT >= 28) {{
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }}

        // Pitch-black window background prevents white flash on boot
        getWindow().getDecorView().setBackgroundColor(0xFF0D0D0D);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(0xFF0D0D0D);

        mainContainer = new LinearLayout(this);
        mainContainer.setOrientation(LinearLayout.VERTICAL);
        mainContainer.setBackgroundColor(0xFF0D0D0D);

        web = new WebView(this);
        web.setBackgroundColor(0xFF0D0D0D);

        adBannerContainer = new FrameLayout(this);
        adBannerContainer.setBackgroundColor(0xFF0D0D0D);
        adBannerContainer.setVisibility(View.GONE);

        mainContainer.addView(web, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1.0f));
        mainContainer.addView(adBannerContainer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        fullscreenContainer = new FrameLayout(this);
        fullscreenContainer.setBackgroundColor(0xFF000000);
        fullscreenContainer.setVisibility(View.GONE);

        rootLayout.addView(mainContainer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        rootLayout.addView(fullscreenContainer, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        setContentView(rootLayout);
        initAdMobSdkAndBanner();

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setLoadWithOverviewMode(false);
        s.setUseWideViewPort(true);
        s.setTextZoom(100);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {{
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        }}

        web.addJavascriptInterface(new NativeBridge(), "ShadowStreamNative");

        // Download Listener: Route media downloads directly to Android system DownloadManager
        web.setDownloadListener(new DownloadListener() {{
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimeType, long contentLength) {{
                handleNativeDownload(url, userAgent, contentDisposition, mimeType);
            }}
        }});

        web.setWebViewClient(new WebViewClient() {{
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {{
                if (req == null || req.getUrl() == null) return false;
                Uri uri = req.getUrl();
                if (isAdOrTracker(uri)) {{
                    return true;
                }}
                String scheme = uri.getScheme();
                if (scheme == null) return true;
                scheme = scheme.toLowerCase();
                // Intercept non-web schemes (intent:, market:, vlc:, etc.)
                if (!scheme.equals("http") && !scheme.equals("https") && !scheme.equals("about") && !scheme.equals("data") && !scheme.equals("blob")) {{
                    return handleUrl(uri);
                }}
                // Subframes (embed player iframes and nested frames).
                //
                // There is deliberately no allowlist of player hosts here.
                // Providers chain their player through hosts they invent per
                // load - measured live on v2.4.42: vidsrc.to -> vidsrc.sh ->
                // stellarconductornexus.com - and anime players live on yet
                // other hosts. Blocking an unknown host breaks playback, so
                // the guard is a denylist. Ad and tracker hosts were already
                // dropped above, which also covers a subframe navigating to
                // one of them.
                if (!req.isForMainFrame()) {{
                    return false;
                }}
                // Main frame navigation
                return handleUrl(uri);
            }}

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {{
                if (url == null) return false;
                Uri uri = Uri.parse(url);
                if (isAdOrTracker(uri)) return true;
                return handleUrl(uri);
            }}

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {{
                if (req != null && req.getUrl() != null) {{
                    if (isAdOrTracker(req.getUrl())) {{
                        return new WebResourceResponse("text/plain", "UTF-8", 200, "OK", null, new ByteArrayInputStream(new byte[0]));
                    }}
                }}
                return interceptLocalAsset(req);
            }}

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {{
                super.onPageStarted(view, url, favicon);
                injectNativeHooks(view);
            }}

            @Override
            public void onPageFinished(WebView view, String url) {{
                injectNativeHooks(view);
                isOnPlayRoute = (url != null && url.contains("/play/"));
                setNativeAdBannerVisible(!adBannerDismissed && !isOnPlayRoute);
                if (!isOnPlayRoute) {{
                    setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                }}
            }}

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, android.webkit.WebResourceError error) {{
                if (req != null && req.isForMainFrame()) {{
                    // Fall back to offline assets if network fails
                    forceOfflineFallback = true;
                    view.loadUrl(HOME_URL);
                }}
            }}

            @Override
            public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {{
                if (failingUrl != null && failingUrl.contains(DOMAIN)) {{
                    forceOfflineFallback = true;
                    view.loadUrl(HOME_URL);
                }}
            }}
        }});

        web.setWebChromeClient(new WebChromeClient() {{
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, android.os.Message resultMsg) {{
                // Trap and silently absorb all popup requests (window.open, target="_blank")
                // By providing a dummy invisible WebView and returning true, we prevent Android
                // from falling back to dispatching an ACTION_VIEW intent to the system browser!
                try {{
                    if (resultMsg != null && resultMsg.obj instanceof WebView.WebViewTransport) {{
                        WebView dummy = new WebView(MainActivity.this);
                        dummy.setWebViewClient(new WebViewClient() {{
                            @Override
                            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {{
                                if (req != null && req.getUrl() != null) {{
                                    Uri u = req.getUrl();
                                    String h = u.getHost();
                                    if (h != null && isHostOrSubdomain(h, DOMAIN) && web != null) {{
                                        web.loadUrl(u.toString());
                                        return true;
                                    }}
                                    if (!noAdsActive) {{
                                        String sch = u.getScheme();
                                        if (sch != null && (sch.equalsIgnoreCase("http") || sch.equalsIgnoreCase("https"))) {{
                                            try {{ startActivity(new Intent(Intent.ACTION_VIEW, u)); }} catch (Throwable ignored) {{}}
                                        }}
                                    }}
                                }}
                                return true; // Discard popup WebView
                            }}
                            @SuppressWarnings("deprecation")
                            @Override
                            public boolean shouldOverrideUrlLoading(WebView v, String url) {{
                                if (url != null) {{
                                    Uri u = Uri.parse(url);
                                    String h = u.getHost();
                                    if (h != null && isHostOrSubdomain(h, DOMAIN) && web != null) {{
                                        web.loadUrl(u.toString());
                                        return true;
                                    }}
                                    if (!noAdsActive) {{
                                        String sch = u.getScheme();
                                        if (sch != null && (sch.equalsIgnoreCase("http") || sch.equalsIgnoreCase("https"))) {{
                                            try {{ startActivity(new Intent(Intent.ACTION_VIEW, u)); }} catch (Throwable ignored) {{}}
                                        }}
                                    }}
                                }}
                                return true; // Discard popup WebView
                            }}
                        }});
                        WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                        transport.setWebView(dummy);
                        resultMsg.sendToTarget();
                        return true;
                    }}
                }} catch (Throwable ignored) {{}}
                return false;
            }}

            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {{
                if (customView != null) {{
                    callback.onCustomViewHidden();
                    return;
                }}
                customView = view;
                customViewCallback = callback;

                web.setVisibility(View.GONE);
                setNativeAdBannerVisible(false);
                fullscreenContainer.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                fullscreenContainer.setVisibility(View.VISIBLE);

                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                setImmersiveFullscreen(true);
            }}

            @Override
            public void onHideCustomView() {{
                if (customView == null) return;

                fullscreenContainer.removeView(customView);
                fullscreenContainer.setVisibility(View.GONE);
                customView = null;
                if (customViewCallback != null) {{
                    customViewCallback.onCustomViewHidden();
                    customViewCallback = null;
                }}

                web.setVisibility(View.VISIBLE);
                setNativeAdBannerVisible(!adBannerDismissed && !isOnPlayRoute);
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
                setImmersiveFullscreen(false);
            }}
        }});

        web.loadUrl(HOME_URL);

        downloadReceiver = new BroadcastReceiver() {{
            @Override
            public void onReceive(Context context, Intent intent) {{
                String action = intent != null ? intent.getAction() : null;
                if (DownloadManager.ACTION_DOWNLOAD_COMPLETE.equals(action)) {{
                    long id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L);
                    if (id != -1L && id == updateDownloadId) {{
                        handleDownloadCompleted(id);
                    }}
                }}
            }}
        }};
        try {{
            IntentFilter dlFilter = new IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE);
            if (Build.VERSION.SDK_INT >= 33) {{
                registerReceiver(downloadReceiver, dlFilter, Context.RECEIVER_EXPORTED);
            }} else {{
                registerReceiver(downloadReceiver, dlFilter);
            }}
        }} catch (Throwable ignored) {{}}
    }}



    private void handleDownloadCompleted(long id) {{
        try {{
            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm == null) return;
            DownloadManager.Query query = new DownloadManager.Query();
            query.setFilterById(id);
            Cursor c = dm.query(query);
            if (c != null && c.moveToFirst()) {{
                int statusIdx = c.getColumnIndex(DownloadManager.COLUMN_STATUS);
                if (statusIdx != -1) {{
                    int status = c.getInt(statusIdx);
                    if (status == DownloadManager.STATUS_SUCCESSFUL) {{
                        Uri apkUri = dm.getUriForDownloadedFile(id);
                        if (apkUri != null) {{
                            promptInstallApk(apkUri);
                        }}
                    }} else if (status == DownloadManager.STATUS_FAILED) {{
                        Toast.makeText(getApplicationContext(), "Update download failed. Please retry.", Toast.LENGTH_LONG).show();
                    }}
                }}
                c.close();
            }}
        }} catch (Throwable t) {{
            Toast.makeText(getApplicationContext(), "Error checking download: " + t.getMessage(), Toast.LENGTH_SHORT).show();
        }}
    }}

    private void promptInstallApk(Uri apkUri) {{
        try {{
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {{
                if (!getPackageManager().canRequestPackageInstalls()) {{
                    pendingInstallUri = apkUri;
                    Toast.makeText(this, "Please allow ShadowStream to install updates", Toast.LENGTH_LONG).show();
                    Intent manageIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                    manageIntent.setData(Uri.parse("package:" + getPackageName()));
                    manageIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(manageIntent);
                    return;
                }}
            }}
            updateDownloadId = -1L;
            try {{
                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(installIntent);
            }} catch (Throwable viewErr) {{
                Intent fallbackIntent = new Intent(Intent.ACTION_INSTALL_PACKAGE);
                fallbackIntent.setData(apkUri);
                fallbackIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                fallbackIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                fallbackIntent.putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true);
                startActivity(fallbackIntent);
            }}
        }} catch (Throwable t) {{
            Toast.makeText(this, "Could not open installer: " + t.getMessage(), Toast.LENGTH_LONG).show();
        }}
    }}

    
    private boolean isNetworkAvailable() {{
        try {{
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {{
                android.net.Network net = cm.getActiveNetwork();
                if (net == null) return false;
                android.net.NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                return caps != null && (caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET));
            }} else {{
                android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
                return ni != null && ni.isConnected();
            }}
        }} catch (Throwable ignored) {{
            return false;
        }}
    }}

    private WebResourceResponse interceptLocalAsset(WebResourceRequest req) {{
        if (req == null || req.getUrl() == null) return null;

        // When online and not in forced offline fallback, let requests load live from the web
        // so deploys take effect immediately and apps auto-update!
        if (isNetworkAvailable() && !forceOfflineFallback) {{
            return null;
        }}

        Uri uri = req.getUrl();
        String host = uri.getHost();

        // Only intercept requests destined for the app domain
        if (host != null && host.endsWith(DOMAIN)) {{
            String path = uri.getPath();
            if (path == null || path.isEmpty() || path.equals("/")) {{
                path = "/index.html";
            }}

            // Do NOT intercept live API or release download routes
            if (!path.startsWith("/api/") && !path.startsWith("/downloads/")) {{
                String cleanPath = path.startsWith("/") ? path.substring(1) : path;
                String assetPath = "www/" + cleanPath;
                try {{
                    InputStream is = getAssets().open(assetPath);
                    String mime = getMimeType(cleanPath);
                    Map<String, String> headers = new HashMap<String, String>();
                    headers.put("Access-Control-Allow-Origin", "*");
                    headers.put("Cache-Control", "no-cache");
                    return new WebResourceResponse(mime, "UTF-8", 200, "OK", headers, is);
                }} catch (IOException ignored) {{
                    // SPA route (e.g. /play/slug, /movies) -> serve local index.html
                    if (!cleanPath.contains(".") && "GET".equalsIgnoreCase(req.getMethod())) {{
                        try {{
                            InputStream is = getAssets().open("www/index.html");
                            Map<String, String> headers = new HashMap<String, String>();
                            headers.put("Access-Control-Allow-Origin", "*");
                            return new WebResourceResponse("text/html", "UTF-8", 200, "OK", headers, is);
                        }} catch (IOException ignored2) {{}}
                    }}
                }}
            }}
        }}
        return null;
    }}

    private static String getMimeType(String path) {{
        String lower = path.toLowerCase();
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".js")) return "application/javascript";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".ttf")) return "font/ttf";
        return "application/octet-stream";
    }}

    private long handleNativeDownload(String url, String userAgent, String contentDisposition, String mimeType) {{
        try {{
            if (url == null || url.isEmpty()) return -1L;
            Uri uri = Uri.parse(url);
            String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
            if (fileName == null || fileName.isEmpty() || fileName.endsWith(".bin")) {{
                fileName = (mimeType != null && mimeType.contains("package-archive")) ? "ShadowStream.apk" : "ShadowStream_Download.mp4";
            }}

            if (fileName.endsWith(".apk")) {{
                try {{
                    java.io.File oldApk = new java.io.File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), fileName);
                    if (oldApk.exists()) {{
                        oldApk.delete();
                    }}
                }} catch (Throwable ignored) {{}}
            }}

            DownloadManager.Request request = new DownloadManager.Request(uri);
            if (mimeType != null && !mimeType.isEmpty()) {{
                request.setMimeType(mimeType);
            }}
            String ua = (userAgent != null && !userAgent.isEmpty())
                ? userAgent
                : (web != null ? web.getSettings().getUserAgentString() : "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 Chrome/124.0 Mobile Safari/537.36");
            request.addRequestHeader("User-Agent", ua);
            request.setAllowedOverMetered(true);
            request.setAllowedOverRoaming(true);
            request.setDescription("ShadowStream: " + fileName);
            request.setTitle(fileName);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);

            try {{
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            }} catch (Throwable destErr) {{
                try {{
                    request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, fileName);
                }} catch (Throwable ignored) {{}}
            }}

            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm != null) {{
                long id = dm.enqueue(request);
                Toast.makeText(getApplicationContext(), "⬇ Downloading: " + fileName, Toast.LENGTH_SHORT).show();
                return id;
            }}
        }} catch (Throwable t) {{
            try {{
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(Uri.parse(url), (mimeType != null && !mimeType.isEmpty()) ? mimeType : "*/*");
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(Intent.createChooser(intent, "Download with..."));
            }} catch (Throwable chooserErr) {{
                try {{
                    startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                }} catch (Throwable ignored) {{
                    Toast.makeText(getApplicationContext(), "Could not launch download", Toast.LENGTH_SHORT).show();
                }}
            }}
        }}
        return -1L;
    }}

    private boolean handleUrl(Uri uri) {{
        if (uri == null) return false;
        String scheme = uri.getScheme();
        String host = uri.getHost();

        // 1. Drop ad/tracker URLs immediately
        if (isAdOrTracker(uri)) {{
            return true;
        }}

        // 2. Let our app domain and workers load directly in WebView
        if (host != null && (isHostOrSubdomain(host, DOMAIN) || isHostOrSubdomain(host, "workers.dev") || isHostOrSubdomain(host, "pages.dev"))) {{
            return false;
        }}

        // 3. Allow vetted media CDNs / storage hosts (never match broad substrings like *google*)
        if (host != null && (isHostOrSubdomain(host, "archive.org")
                || isHostOrSubdomain(host, "cloudflarestream.com")
                || isHostOrSubdomain(host, "r2.cloudflarestorage.com")
                || isHostOrSubdomain(host, "googleapis.com")
                || isHostOrSubdomain(host, "googleusercontent.com"))) {{
            return false;
        }}

        // 4. Handle external player schemes (VLC only)
        if (scheme != null && (scheme.equals("vlc") || scheme.equals("vlc-x-callback"))) {{
            try {{
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
                return true;
            }} catch (Throwable ignored) {{}}
        }}

        // 5. Guard intent:// URIs: only permit intents targeting video players (VLC, MX Player)
        // Block rogue ad networks trying to launch Google Play, gambling, or ad apps
        if (scheme != null && scheme.equals("intent")) {{
            try {{
                Intent intent = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME);
                if (intent != null) {{
                    String pkg = intent.getPackage();
                    String type = intent.getType();
                    if ((pkg != null && (pkg.contains("videolan") || pkg.contains("mxtech"))) ||
                        ("video/*".equals(type))) {{
                        startActivity(intent);
                        return true;
                    }}
                }}
            }} catch (Throwable ignored) {{}}
            return true; // Block unauthorized intent!
        }}

        // 6. When AdShield is OFF, allow http/https external links in OS browser
        if (!noAdsActive && scheme != null && (scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))) {{
            try {{
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            }} catch (ActivityNotFoundException e) {{
                Toast.makeText(this, "No external app found for this link", Toast.LENGTH_SHORT).show();
            }}
            return true;
        }}

        // 7. Silently block all 3rd-party ad redirects, AdSense clicks, and external links when AdShield is ON
        return true;
    }}

    private void setImmersiveFullscreen(boolean fullscreen) {{
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {{
            int flags = fullscreen
                    ? (View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY)
                    : View.SYSTEM_UI_FLAG_VISIBLE;
            getWindow().getDecorView().setSystemUiVisibility(flags);
        }}
    }}

    private void enterPiPMode() {{
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {{
            try {{
                Rational aspectRatio = new Rational(16, 9);
                PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder();
                builder.setAspectRatio(aspectRatio);
                enterPictureInPictureMode(builder.build());
            }} catch (Throwable ignored) {{}}
        }}
    }}

    @Override
    public void onUserLeaveHint() {{
        super.onUserLeaveHint();
        if (isVideoPlaying) {{
            enterPiPMode();
        }}
    }}

    @Override
    public void onConfigurationChanged(Configuration newConfig) {{
        super.onConfigurationChanged(newConfig);
        if (rootLayout != null) {{
            rootLayout.requestLayout();
        }}
        if (web != null) {{
            web.requestLayout();
            web.post(new Runnable() {{
                @Override
                public void run() {{
                    if (web != null) {{
                        web.evaluateJavascript(
                            "if (typeof window !== 'undefined') {{ " +
                            "  window.dispatchEvent(new Event('resize')); " +
                            "  window.dispatchEvent(new Event('orientationchange')); " +
                            "}}", null);
                    }}
                }}
            }});
        }}
    }}

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {{
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        if (web != null) {{
            setNativeAdBannerVisible(!isInPictureInPictureMode && !noAdsActive && !isOnPlayRoute);
            String script = isInPictureInPictureMode
                    ? "document.body.classList.add('pip-mode');"
                    : "document.body.classList.remove('pip-mode');";
            web.evaluateJavascript(script, null);
        }}
    }}

    private void setNativeAdBannerVisible(boolean visible) {{
        adBannerEnabled = visible;
        if (adBannerContainer != null && adBannerContainer.getChildCount() > 0) {{
            adBannerContainer.setVisibility(visible ? View.VISIBLE : View.GONE);
        }}
    }}

    private void initAdMobSdkAndBanner() {{
        try {{
            Class<?> mobileAdsCls = Class.forName("com.google.android.gms.ads.MobileAds");
            try {{
                Method initMethod = mobileAdsCls.getMethod("initialize", Context.class);
                initMethod.invoke(null, this);
            }} catch (Throwable ignored) {{}}
            try {{
                Method regMethod = mobileAdsCls.getMethod("registerWebView", WebView.class);
                regMethod.invoke(null, web);
            }} catch (Throwable ignored) {{}}

            Class<?> adViewCls = Class.forName("com.google.android.gms.ads.AdView");
            Class<?> adSizeCls = Class.forName("com.google.android.gms.ads.AdSize");
            Class<?> adReqBuilderCls = Class.forName("com.google.android.gms.ads.AdRequest$Builder");
            Class<?> adReqCls = Class.forName("com.google.android.gms.ads.AdRequest");

            View adView = (View) adViewCls.getConstructor(Context.class).newInstance(this);
            adViewCls.getMethod("setAdUnitId", String.class).invoke(adView, ADMOB_BANNER_UNIT_ID);
            Object bannerSize = adSizeCls.getField("BANNER").get(null);
            adViewCls.getMethod("setAdSize", adSizeCls).invoke(adView, bannerSize);

            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER);
            adBannerContainer.addView(adView, lp);
            android.widget.TextView closeBtn = new android.widget.TextView(this);
            closeBtn.setText("✕");
            closeBtn.setTextColor(0xFFE5E7EB);
            closeBtn.setTextSize(12);
            closeBtn.setBackgroundColor(0xCC1F2937);
            closeBtn.setPadding(16, 6, 16, 6);
            closeBtn.setOnClickListener(new View.OnClickListener() {{
                @Override
                public void onClick(View v) {{
                    adBannerDismissed = true;
                    setNativeAdBannerVisible(false);
                }}
            }});
            FrameLayout.LayoutParams closeLp = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.END | Gravity.TOP);
            adBannerContainer.addView(closeBtn, closeLp);
            if (adBannerEnabled) {{
                adBannerContainer.setVisibility(View.VISIBLE);
            }}

            Object reqBuilder = adReqBuilderCls.getConstructor().newInstance();
            Object adRequest = adReqBuilderCls.getMethod("build").invoke(reqBuilder);
            adViewCls.getMethod("loadAd", adReqCls).invoke(adView, adRequest);
        }} catch (Throwable ignored) {{
            // Google Mobile Ads SDK JAR not bundled at compile time; WebView AdSense / AdMob tags still run seamlessly.
        }}
    }}

    private void injectNativeHooks(WebView view) {{
        try {{
            String js = "(function() {{"
                    + "  try {{"
                    + "    window.ShadowStreamAdMob = {{ appId: '" + ADMOB_APP_ID + "', bannerUnitId: '" + ADMOB_BANNER_UNIT_ID + "' }};"
                    + "    try {{ window.localStorage && window.localStorage.removeItem('no_ads_mode'); }} catch(_e) {{}}"
                    + "    var v = window.localStorage ? window.localStorage.getItem('no_ads_mode_v3') : null;"
                    + "    var active = (v === null) ? false : (v === 'true' || v === '1');"
                    + "    if (window.ShadowStreamNative && typeof window.ShadowStreamNative.setNoAdsActive === 'function') {{"
                    + "      window.ShadowStreamNative.setNoAdsActive(active);"
                    + "    }}"
                    + "    setTimeout(function() {{"
                    + "      if (!window.__adShield && typeof window.open === 'function') {{"
                    + "        var origOpen = window.open;"
                    + "        var dummyWin = {{ closed: true, close: function(){{}}, focus: function(){{}}, blur: function(){{}}, postMessage: function(){{}} }};"
                    + "        window.open = function(u, t, f) {{"
                    + "          var cur = window.localStorage ? window.localStorage.getItem('no_ads_mode_v3') : null;"
                    + "          var on = (cur === null) ? false : (cur === 'true' || cur === '1');"
                    + "          return on ? dummyWin : origOpen.call(window, u, t, f);"
                    + "        }};"
                    + "      }}"
                    + "    }}, 1500);"
                    + "  }} catch(e) {{}}"
                    + "  function bindVideoEvents() {{"
                    + "    var vids = document.querySelectorAll('video');"
                    + "    for (var i = 0; i < vids.length; i++) {{"
                    + "      var v = vids[i];"
                    + "      if (!v.__pip_bound) {{"
                    + "        v.__pip_bound = true;"
                    + "        v.addEventListener('play', function() {{ if (window.ShadowStreamNative) window.ShadowStreamNative.setVideoPlaying(true); }});"
                    + "        v.addEventListener('pause', function() {{ if (window.ShadowStreamNative) window.ShadowStreamNative.setVideoPlaying(false); }});"
                    + "        v.addEventListener('ended', function() {{ if (window.ShadowStreamNative) window.ShadowStreamNative.setVideoPlaying(false); }});"
                    + "      }}"
                    + "    }}"
                    + "  }}"
                    + "  bindVideoEvents();"
                    + "  setInterval(bindVideoEvents, 2000);"
                    + "}})();";
            view.evaluateJavascript(js, null);
        }} catch (Throwable ignored) {{}}
    }}

    @Override
    public void onBackPressed() {{
        if (customView != null) {{
            if (web != null && web.getWebChromeClient() != null) {{
                web.getWebChromeClient().onHideCustomView();
            }}
            return;
        }}
        if (web != null && web.canGoBack()) {{
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            web.goBack();
            return;
        }}
        long now = System.currentTimeMillis();
        if (now - lastBackPress < 2000) {{
            finish();
        }} else {{
            lastBackPress = now;
            Toast.makeText(this, "Press back again to exit", Toast.LENGTH_SHORT).show();
        }}
    }}

    @Override
    protected void onPause() {{
        super.onPause();
        if (web != null && !isInPictureInPictureModeCompat()) {{
            web.onPause();
        }}
    }}

    @Override
    protected void onResume() {{
        super.onResume();
        if (web != null) {{
            web.onResume();
        }}
        if (pendingInstallUri != null) {{
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getPackageManager().canRequestPackageInstalls()) {{
                Uri uriToInstall = pendingInstallUri;
                pendingInstallUri = null;
                promptInstallApk(uriToInstall);
            }}
        }} else if (updateDownloadId != -1L) {{
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getPackageManager().canRequestPackageInstalls()) {{
                handleDownloadCompleted(updateDownloadId);
            }}
        }}
    }}

    @Override
    protected void onDestroy() {{
        if (downloadReceiver != null) {{
            try {{
                unregisterReceiver(downloadReceiver);
            }} catch (Throwable ignored) {{}}
            downloadReceiver = null;
        }}
        if (web != null) {{
            web.loadUrl("about:blank");
            web.destroy();
            web = null;
        }}
        super.onDestroy();
    }}

    private boolean isInPictureInPictureModeCompat() {{
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {{
            return isInPictureInPictureMode();
        }}
        return false;
    }}
}}
'''


def build():
    check_toolchain()
    print("== ShadowStream Android build ==")
    print(f"  package  {PACKAGE}  v{VERSION_NAME} ({VERSION_CODE})")
    print(f"  sdk      min {MIN_SDK} target {TARGET_SDK}")
    print(f"  url      {APP_URL}")
    ensure_keystore()

    # Recreate disposable build dir
    if BUILD.exists():
        shutil.rmtree(BUILD)
    (BUILD / "res" / "values").mkdir(parents=True)
    (BUILD / "res" / "drawable").mkdir(parents=True)
    (BUILD / "java" / PACKAGE.replace(".", "/")).mkdir(parents=True)
    (BUILD / "out").mkdir(parents=True)
    (BUILD / "assets" / "www").mkdir(parents=True)

    # 1. Multi-density launcher icons
    icon_src = REPO / "frontend" / "assets" / "icon.png"
    if icon_src.exists():
        densities = {
            "mipmap-mdpi": 48,
            "mipmap-hdpi": 72,
            "mipmap-xhdpi": 96,
            "mipmap-xxhdpi": 144,
            "mipmap-xxxhdpi": 192,
        }
        if Image is not None:
            with Image.open(icon_src) as img:
                for folder, sz in densities.items():
                    d = BUILD / "res" / folder
                    d.mkdir(parents=True, exist_ok=True)
                    resized = img.resize((sz, sz), Image.Resampling.LANCZOS)
                    resized.save(d / "ic_launcher.png")
            print("  generated multi-density launcher icons (mdpi -> xxxhdpi)")
        else:
            for folder in ("mipmap-xhdpi", "mipmap-xxhdpi", "mipmap-xxxhdpi"):
                d = BUILD / "res" / folder
                d.mkdir(parents=True, exist_ok=True)
                shutil.copy2(icon_src, d / "ic_launcher.png")
            print("  copied launcher icons (Pillow unavailable; used source PNG across xhdpi-xxxhdpi)")
    else:
        print("  WARNING: frontend/assets/icon.png not found; using fallback icon")

    # 2. Bundle frontend web distribution into assets/www
    dist_dir = REPO / "frontend" / "dist"
    if not (dist_dir / "index.html").exists():
        print("  running npm run build:web in frontend/...")
        subprocess.run(["npm", "run", "build:web"], cwd=str(REPO / "frontend"), check=True, shell=True)

    print("  verifying frontend/dist for offline assets/www/ ...")
    dist_files = [
        p for p in dist_dir.rglob("*")
        if p.is_file() and not p.relative_to(dist_dir).as_posix().startswith("downloads/")
    ]
    print(f"  staged {len(dist_files)} web distribution files for assets/www/")

    (BUILD / "res" / "values" / "strings.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
        f'  <string name="app_name">{APP_NAME}</string>\n'
        '</resources>\n', encoding="utf-8")
    (BUILD / "res" / "values" / "styles.xml").write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n'
        '  <style name="AppTheme" parent="@android:style/Theme.Material.NoActionBar.Fullscreen">\n'
        '    <item name="android:windowBackground">#0d0d0d</item>\n'
        '    <item name="android:colorBackground">#0d0d0d</item>\n'
        '  </style>\n'
        '</resources>\n', encoding="utf-8")

    (BUILD / "AndroidManifest.xml").write_text(f"""<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="{PACKAGE}">

    <uses-permission android:name="android.permission.INTERNET" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <uses-permission android:name="com.google.android.gms.permission.AD_ID" />
    <uses-permission android:name="android.permission.WAKE_LOCK" />
    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="32" />
    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />
    <uses-permission android:name="android.permission.DOWNLOAD_WITHOUT_NOTIFICATION" />
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />

    <!-- External video players & downloaders handoff -->
    <queries>
        <intent>
            <action android:name="android.intent.action.VIEW" />
            <data android:scheme="https" />
        </intent>
        <package android:name="com.videolan.vlc" />
        <package android:name="org.mxplayer" />
        <package android:name="idm.internet.download.manager" />
        <package android:name="idm.internet.download.manager.plus" />
        <package android:name="com.dv.adm" />
        <package android:name="com.agtech.idm" />
    </queries>

    <uses-sdk android:minSdkVersion="{MIN_SDK}" android:targetSdkVersion="{TARGET_SDK}" />

    <application
        android:label="@string/app_name"
        android:icon="@mipmap/ic_launcher"
        android:theme="@style/AppTheme"
        android:hardwareAccelerated="true"
        android:requestLegacyExternalStorage="true"
        android:usesCleartextTraffic="true"
        android:allowBackup="true"
        android:supportsRtl="true">

        <meta-data
            android:name="com.google.android.gms.ads.APPLICATION_ID"
            android:value="{ADMOB_APP_ID}" />
        <meta-data
            android:name="com.google.android.gms.ads.AD_MANAGER_APP"
            android:value="false" />
        <activity
            android:name="com.google.android.gms.ads.AdActivity"
            android:configChanges="keyboard|keyboardHidden|orientation|screenLayout|uiMode|screenSize|smallestScreenSize"
            android:exported="false"
            android:theme="@android:style/Theme.Translucent" />

        <activity
            android:name=".MainActivity"
            android:exported="true"
            android:launchMode="singleTop"
            android:screenOrientation="unspecified"
            android:supportsPictureInPicture="true"
            android:configChanges="orientation|keyboardHidden|screenSize|smallestScreenSize|screenLayout|uiMode"
            android:windowSoftInputMode="adjustResize">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
""", encoding="utf-8")

    java_path = BUILD / "java" / PACKAGE.replace(".", "/") / "MainActivity.java"
    java_path.write_text(
        JAVA_SOURCE.format(
            pkg=PACKAGE,
            version_name=VERSION_NAME,
            version_code=VERSION_CODE,
            admob_app_id=ADMOB_APP_ID,
            admob_banner_unit_id=ADMOB_BANNER_UNIT_ID,
        ),
        encoding="utf-8",
    )

    ads_jars = sorted(ADS_LIBS_DIR.glob("*.jar")) if ADS_LIBS_DIR.exists() else []
    classpath_entries = [str(ANDROID_JAR)] + [str(j) for j in ads_jars]
    javac_cp = os.pathsep.join(classpath_entries)

    print("  1/5  aapt2 compile resources")
    flat = BUILD / "out" / "resources.zip"
    r = run([str(AAPT2), "compile", "--dir", str(BUILD / "res"), "-o", str(flat)])
    if r.returncode != 0:
        print("aapt2 compile failed:\n", r.stdout, r.stderr)
        sys.exit(2)

    base = BUILD / "out" / "base.apk"
    r = run([str(AAPT2), "link", "-o", str(base), "-I", str(ANDROID_JAR),
             "--manifest", str(BUILD / "AndroidManifest.xml"),
             "--min-sdk-version", str(MIN_SDK), "--target-sdk-version", str(TARGET_SDK),
             "--version-code", str(VERSION_CODE), "--version-name", VERSION_NAME,
             str(flat)])
    if r.returncode != 0:
        print("aapt2 link failed:\n", r.stdout, r.stderr)
        sys.exit(2)

    print("  2/5  javac")
    classes = BUILD / "out" / "classes"
    classes.mkdir(parents=True, exist_ok=True)
    r = run([str(JDK / f"javac{EXE}"), "-encoding", "UTF-8", "-source", "8", "-target", "8",
             "-bootclasspath", str(ANDROID_JAR), "-classpath", javac_cp,
             "-d", str(classes), str(java_path)])
    if r.returncode != 0:
        print("javac failed:\n", r.stdout, r.stderr)
        sys.exit(2)

    print("  3/5  d8 (dex)")
    dex_dir = BUILD / "out" / "dex"
    dex_dir.mkdir(parents=True, exist_ok=True)
    class_files = [str(p) for p in classes.rglob("*.class")]
    if not class_files:
        print(f"d8: no class files found under {classes}")
        sys.exit(2)

    d8_inputs = class_files + [str(j) for j in ads_jars]
    r = run([str(JDK / f"java{EXE}"), "-cp", str(R8_JAR), "com.android.tools.r8.D8",
             "--lib", str(ANDROID_JAR),
             "--min-api", str(MIN_SDK), "--output", str(dex_dir)] + d8_inputs)
    if r.returncode != 0:
        print("d8 failed:\n", r.stdout, r.stderr)
        sys.exit(2)

    print("  4/5  assemble APK with local offline assets & DEX")
    unsigned = BUILD / "out" / "unsigned.apk"
    shutil.copy(base, unsigned)
    dex_files = sorted(dex_dir.glob("*.dex"))
    if not dex_files:
        print("d8 produced no .dex output")
        sys.exit(2)
    with zipfile.ZipFile(unsigned, "a", zipfile.ZIP_DEFLATED) as z:
        for d in dex_files:
            z.write(d, d.name)
        for item in dist_dir.rglob("*"):
            if item.is_file():
                rel = item.relative_to(dist_dir).as_posix()
                if rel.startswith("downloads/"):
                    continue
                arc = "assets/www/" + rel
                src_path = str(item)
                if os.name == "nt" and len(src_path) >= 240 and not src_path.startswith("\\\\?\\"):
                    src_path = "\\\\?\\" + os.path.abspath(src_path)
                z.write(src_path, arc)

    print("  5/5  zipalign + apksigner (v1 + v2 + v3, permanent keystore)")
    # zipalign MUST run before apksigner: v2/v3 signatures cover the whole file, so any
    # change afterwards (including alignment) invalidates them. -p page-aligns .so files.
    aligned = BUILD / "out" / "aligned.apk"
    r = run([str(ZIPALIGN), "-p", "-f", "4", str(unsigned), str(aligned)])
    if r.returncode != 0:
        print("zipalign failed:\n", r.stdout, r.stderr)
        sys.exit(2)

    signed = BUILD / "out" / "signed.apk"
    r = run([str(JDK / f"java{EXE}"), "-jar", str(APKSIGNER_JAR), "sign",
             "--ks", str(KEYSTORE), "--ks-key-alias", KEY_ALIAS,
             "--ks-pass", f"pass:{KEYSTORE_PASS}", "--key-pass", f"pass:{KEYSTORE_PASS}",
             "--v1-signing-enabled", "true",
             "--v2-signing-enabled", "true",
             "--v3-signing-enabled", "true",
             "--min-sdk-version", str(MIN_SDK),
             "--out", str(signed), str(aligned)])
    if r.returncode != 0:
        print("apksigner sign failed:\n", r.stdout, r.stderr)
        sys.exit(2)

    # Hard gate: never publish an APK the Android package manager would reject.
    r = run([str(JDK / f"java{EXE}"), "-jar", str(APKSIGNER_JAR), "verify",
             "--verbose", "--min-sdk-version", str(MIN_SDK), str(signed)])
    print("\n".join("     " + ln for ln in r.stdout.splitlines() if ln.startswith("Verified")))
    if r.returncode != 0:
        print("apksigner verify FAILED — refusing to publish:\n", r.stdout, r.stderr)
        sys.exit(2)
    r = run([str(ZIPALIGN), "-c", "-p", "4", str(signed)])
    if r.returncode != 0:
        print("zipalign check FAILED — refusing to publish:\n", r.stdout, r.stderr)
        sys.exit(2)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
    final = OUT_DIR / "ShadowStream.apk"
    shutil.copy(signed, final)

    # Sync to downloads directory for local distribution
    downloads_apk = DOWNLOADS_DIR / "ShadowStream.apk"
    shutil.copy(signed, downloads_apk)

    size = final.stat().st_size
    print(f"\n  built: {final}  ({size:,} bytes)")
    print(f"  copied to: {downloads_apk}")
    print(f"  signed with: {KEYSTORE.name}  alias={KEY_ALIAS}")
    print(f"  version: {VERSION_NAME} ({VERSION_CODE})  targetSdk {TARGET_SDK}")
    print(f"\n  install:  adb install -r {final}")
    verify(str(final))


def verify(path):
    print("\n== verify ==")
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        assets_names = [n for n in names if n.startswith("assets/")]
        print(f"  entries      {len(names)}")
        print(f"  manifest     {'AndroidManifest.xml' in names}")
        print(f"  dex          {any(n.endswith('.dex') for n in names)}")
        print(f"  assets count {len(assets_names)} (offline www bundle packaged)")
        signed = any(n.startswith("META-INF/") for n in names)
        print(f"  v1 signature {signed}")
        # Check PiP support in manifest
        try:
            manifest_bytes = z.read("AndroidManifest.xml")
            has_pip = b"supportsPictureInPicture" in manifest_bytes
            print(f"  PiP support  {has_pip}")
        except Exception:
            pass
    txt = Path(path).read_bytes()
    print(f"  size         {len(txt):,} bytes ({len(txt)/(1024*1024):.2f} MB)")

    # The checks that actually matter to Android's package installer.
    v2v3_ok = aligned_ok = False
    if APKSIGNER_JAR.exists():
        r = run([str(JDK / f"java{EXE}"), "-jar", str(APKSIGNER_JAR), "verify",
                 "--verbose", "--min-sdk-version", str(MIN_SDK), path])
        schemes = {ln.split(":")[0].strip(): ln.split(":", 1)[1].strip()
                   for ln in r.stdout.splitlines() if ln.startswith("Verified using")}
        for k, v in schemes.items():
            print(f"  {k:<38} {v}")
        v2v3_ok = r.returncode == 0 and (
            schemes.get("Verified using v2 scheme (APK Signature Scheme v2)") == "true"
            or schemes.get("Verified using v3 scheme (APK Signature Scheme v3)") == "true")
        if r.returncode != 0:
            print("  apksigner:", (r.stderr or r.stdout).strip()[:400])
    else:
        print("  apksigner    MISSING (cannot verify v2/v3)")
    if ZIPALIGN.exists():
        aligned_ok = run([str(ZIPALIGN), "-c", "-p", "4", path]).returncode == 0
    print(f"  zipaligned   {aligned_ok}")
    print(f"  v2/v3 signed {v2v3_ok}")

    ok = (signed and v2v3_ok and aligned_ok
          and any(n.endswith(".dex") for n in names) and len(assets_names) > 0)
    print(f"  STATUS       {'OK - installable' if ok else 'PROBLEM - Android will refuse to install'}")
    return ok


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--verify", metavar="APK")
    ap.add_argument("--keystore-info", action="store_true")
    args = ap.parse_args()
    if args.verify:
        verify(args.verify)
    elif args.keystore_info:
        print(KEYSTORE)
        print("exists" if KEYSTORE.exists() else "NOT CREATED YET")
    else:
        build()
