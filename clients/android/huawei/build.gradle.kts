// The person's half in their own HUAWEI Drive, in the folder Drive keeps hidden for this app, for Huawei's phones and any
// other with HMS Core. A module of its own (com.github.guillecura.direct-keys:direct-keys-huawei) so that nobody else
// carries Huawei's libraries. The app adds Huawei's Maven repository and its agconnect-services.json (README).
//
// Written from Huawei's guide and the libraries' own signatures; not tried on a phone yet. The Drive library's last
// version is 5.2.0.300, from 28 February 2023.
plugins {
    id("com.android.library")
    `maven-publish`
}

android {
    namespace = "io.directkeys.huawei"
    compileSdk = 35
    defaultConfig {
        // What the Drive library asks for: EMUI 10, Android 10.
        minSdk = 29
        // Huawei's libraries break when they are renamed.
        consumerProguardFiles("consumer-rules.pro")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    testOptions {
        unitTests.isReturnDefaultValues = true
    }
    publishing {
        singleVariant("release") {
            withSourcesJar()
        }
    }
}

kotlin {
    jvmToolchain(17)
    coreLibrariesVersion = "2.2.20"
    compilerOptions {
        apiVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2)
        languageVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2)
    }
}

dependencies {
    // Part of the API: HuaweiDrive is a PersonalStore.
    api(project(":"))
    implementation("com.huawei.hms:drive:5.2.0.300")
    // Not 6.15.0.300: Huawei's repository has that one without its POM, and Gradle can't resolve it.
    implementation("com.huawei.hms:hwid:6.14.0.300")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
}

publishing {
    publications {
        register<MavenPublication>("release") {
            groupId = "com.github.guillecura.direct-keys"
            artifactId = "direct-keys-huawei"
            afterEvaluate { from(components["release"]) }
            pom {
                name.set("direct-keys-huawei")
                description.set("direct-keys on Huawei's phones: the person's half in the app's hidden folder of their HUAWEI Drive.")
                url.set("https://github.com/guillecura/direct-keys")
                licenses {
                    license {
                        name.set("MIT")
                        url.set("https://opensource.org/licenses/MIT")
                    }
                }
            }
        }
    }
}
