pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // Huawei's repository, for the :huawei module's Drive and Account SDKs and nothing else.
        maven("https://developer.huawei.com/repo/") {
            content { includeGroupByRegex("com\\.huawei.*") }
        }
    }
}

rootProject.name = "direct-keys"

include(":blockstore", ":huawei")
