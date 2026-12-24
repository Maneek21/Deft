plugins {
    id("com.android.application") version "8.13.0" apply false
    id("com.android.test") version "8.13.0" apply false
    id("org.jetbrains.kotlin.android") version "2.2.20" apply false
}

subprojects {
    // gradle.lockfile in each module. After changing a version: ./gradlew :app:dependencies :uitest:dependencies --write-locks
    dependencyLocking { lockAllConfigurations() }
}
