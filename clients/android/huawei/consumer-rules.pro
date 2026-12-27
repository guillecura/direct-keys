# Huawei's own list, from its guide to Drive Kit (Accessing Drive Kit, Configuring Obfuscation Scripts), but for its
# -ignorewarnings: the Android Gradle plugin takes that from no library, and it would hide what an app's own code is missing.
-keepattributes *Annotation*
-keepattributes Exceptions
-keepattributes InnerClasses
-keepattributes Signature
-keepattributes SourceFile,LineNumberTable
-keep class com.huawei.hianalytics.**{*;}
-keep class com.huawei.updatesdk.**{*;}
-keep class com.huawei.hms.**{*;}
-keep class com.huawei.cloud.services.drive.**{*;}
-keep class com.huawei.cloud.base.** {*;}
-keep class com.huawei.cloud.client.** {*;}

# What that line was for: the classes Huawei's libraries name and don't bring. Other engines for the network (Cronet,
# HQUIC, OkHttp, Apache's), Huawei's analytics, and what only its own phones have.
-dontwarn android.support.v4.app.FragmentActivity
-dontwarn android.support.v7.app.AppCompatActivity
-dontwarn android.telephony.HwTelephonyManager
-dontwarn androidx.core.content.PermissionChecker
-dontwarn com.huawei.android.os.**
-dontwarn com.huawei.hianalytics.**
-dontwarn com.huawei.hms.framework.**
-dontwarn com.huawei.hms.hquic.**
-dontwarn com.huawei.hms.network.**
-dontwarn com.huawei.libcore.io.**
-dontwarn javax.annotation.**
-dontwarn okhttp3.*
-dontwarn org.apache.http.**
-dontwarn org.bouncycastle.crypto.**
-dontwarn org.chromium.net.**
-dontwarn org.conscrypt.**
