// The person's half in Google Block Store, for phones with Google Play services. A module of its own
// (com.github.guillecura.direct-keys:direct-keys-blockstore) so that an app for phones without them never carries
// Google's library.
plugins {
    id("com.android.library")
    `maven-publish`
}

android {
    namespace = "io.directkeys.blockstore"
    compileSdk = 35
    defaultConfig {
        minSdk = 24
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
    // Part of the API: BlockStore is a PersonalStore.
    api(project(":"))
    implementation("com.google.android.gms:play-services-auth-blockstore:16.4.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    testImplementation("junit:junit:4.13.2")
}

publishing {
    publications {
        register<MavenPublication>("release") {
            groupId = "com.github.guillecura.direct-keys"
            artifactId = "direct-keys-blockstore"
            afterEvaluate { from(components["release"]) }
            pom {
                name.set("direct-keys-blockstore")
                description.set("direct-keys on phones with Google Play services: the person's half in Google Block Store.")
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
