/*
 * 通用 Android 证书校验绕过（Frida）
 * 适用：iBuick 等对系统用户证书不信任、或做了 CertificatePinner / TrustKit 校验的 App。
 *
 * 用法：
 *   frida -U -f com.shanghaigm.android.ibuick -l tools/capture/frida/ssl-pinning-bypass.js --no-pause
 *   （已 root 的手机 + frida-server；或把脚本做成 gadget 注入）
 *
 * 说明：Android 7+ 的 App 默认不信任用户安装的 CA，所以只装 ca.crt 通常抓不到，
 * 需要这个脚本把校验链整体放行（或 root 后把 CA 写进系统证书目录）。
 */
Java.perform(function () {
  function log(msg) {
    console.log('[ssl-bypass] ' + msg);
  }

  // 1) OkHttp3 / OkHttp4 的 CertificatePinner
  try {
    var CertificatePinner = Java.use('okhttp3.CertificatePinner');
    CertificatePinner.check.overload('java.lang.String', 'java.util.List').implementation = function (host, pins) {
      log('OkHttp pinner bypass: ' + host);
    };
    try {
      CertificatePinner.check$okhttp.overload('java.lang.String', 'kotlin.jvm.functions.Function0').implementation = function (host, fn) {
        log('OkHttp4 pinner bypass: ' + host);
      };
    } catch (e) { /* 老版本没有 */ }
  } catch (e) {
    log('没有 okhttp3.CertificatePinner');
  }

  // 2) TrustManagerImpl（Android 自带的平台实现，Conscrypt）
  try {
    var TrustManagerImpl = Java.use('com.android.org.conscrypt.TrustManagerImpl');
    TrustManagerImpl.verifyChain.implementation = function (untrustedChain, trustAnchorChain, host, clientAuth, ocspData, tlsSctData) {
      log('TrustManagerImpl.verifyChain 放行: ' + host);
      return untrustedChain;
    };
    try {
      TrustManagerImpl.checkTrustedRecursive.implementation = function () {
        log('checkTrustedRecursive 放行');
        return Java.use('java.util.ArrayList').$new();
      };
    } catch (e) { /* ignore */ }
  } catch (e) {
    log('没有 TrustManagerImpl');
  }

  // 3) 替换 SSLContext 的默认 TrustManager
  try {
    var X509TrustManager = Java.use('javax.net.ssl.X509TrustManager');
    var SSLContext = Java.use('javax.net.ssl.SSLContext');
    var TrustManager = Java.registerClass({
      name: 'com.buick.capture.PermissiveTrustManager',
      implements: [X509TrustManager],
      methods: {
        checkClientTrusted: function () {},
        checkServerTrusted: function () {},
        getAcceptedIssuers: function () { return []; }
      }
    });
    var managers = [TrustManager.$new()];
    var init = SSLContext.init.overload('[Ljavax.net.ssl.KeyManager;', '[Ljavax.net.ssl.TrustManager;', 'java.security.SecureRandom');
    init.implementation = function (km, tm, sr) {
      log('SSLContext.init 替换 TrustManager');
      init.call(this, km, managers, sr);
    };
  } catch (e) {
    log('SSLContext hook 失败: ' + e);
  }

  // 4) HostnameVerifier
  try {
    var OkHostnameVerifier = Java.use('okhttp3.internal.tls.OkHostnameVerifier');
    OkHostnameVerifier.verify.overload('java.lang.String', 'javax.net.ssl.SSLSession').implementation = function () {
      return true;
    };
    OkHostnameVerifier.verify.overload('java.lang.String', 'java.security.cert.X509Certificate').implementation = function () {
      return true;
    };
  } catch (e) { /* ignore */ }

  // 5) TrustKit（部分大厂 SDK 会用它）
  try {
    var TrustKit = Java.use('com.datatheorem.android.trustkit.pinning.OkHostnameVerifier');
    TrustKit.verify.overload('java.lang.String', 'javax.net.ssl.SSLSession').implementation = function () { return true; };
  } catch (e) { /* ignore */ }

  // 6) WebView / HttpsURLConnection 的默认 HostnameVerifier
  try {
    var HttpsURLConnection = Java.use('javax.net.ssl.HttpsURLConnection');
    HttpsURLConnection.setDefaultHostnameVerifier.implementation = function (verifier) {
      log('setDefaultHostnameVerifier 被调用，替换为放行');
      return;
    };
  } catch (e) { /* ignore */ }

  log('已注入，重新触发一次请求即可在代理里看到明文');
});
