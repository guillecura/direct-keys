// The Android client of direct-keys (clients/android): the root key, its two halves and the recovery code, with the
// platform's crypto (JCA and the Android Keystore) and nothing else. Where the person's half is kept is a module of its
// own, so an app carries only what it uses: `:blockstore` (Google) and `:huawei` (HUAWEI Drive). Published from the
// repository's tags through JitPack (jitpack.yml at the root): com.github.guillecura:direct-keys:<tag>.
plugins {
    id("com.android.library") version "9.4.1"
    // AGP 9 compiles Kotlin itself; this only pins the Kotlin Gradle plugin it compiles with (as the apps' root builds).
    kotlin("jvm") version "2.4.21" apply false
    `maven-publish`
}

android {
    namespace = "io.directkeys"
    compileSdk = 35
    defaultConfig {
        minSdk = 24
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    testOptions {
        // The tests cover the parts that never touch Android: a stray framework call answers a default, not "Stub!".
        unitTests.isReturnDefaultValues = true
        // Where the shared vectors and the server the tests talk to are (test/serve.ts, run by Node).
        unitTests.all { it.systemProperty("direct-keys.repository", rootDir.parentFile.parentFile.path) }
    }
    publishing {
        singleVariant("release") {
            withSourcesJar()
        }
    }
}

kotlin {
    jvmToolchain(17)
    // Compiled with Kotlin 2.4, but readable by apps on Kotlin 2.1 and later: a compiler reads metadata at most one
    // version ahead, so it is written as 2.2's, with 2.2's standard library (kotlinx-coroutines needs that one anyway).
    coreLibrariesVersion = "2.2.20"
    compilerOptions {
        apiVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2)
        languageVersion.set(org.jetbrains.kotlin.gradle.dsl.KotlinVersion.KOTLIN_2_2)
    }
}

dependencies {
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
    // org.json is Android's own, but the JVM tests only see android.jar's stubs of it: the real one reads the answers.
    testImplementation("org.json:json:20240303")
}

// No version here: it is the project's, from gradle.properties or JitPack's -Pversion=<tag>.
publishing {
    publications {
        register<MavenPublication>("release") {
            groupId = "com.github.guillecura"
            artifactId = "direct-keys"
            afterEvaluate { from(components["release"]) }
            pom {
                name.set("direct-keys")
                description.set("The Android client of direct-keys: a root key sealed by two halves, one in the person's own cloud and one on your server, and by a recovery code.")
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
