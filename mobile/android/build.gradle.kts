plugins {
    id("com.android.application") version "8.13.0" apply false
    id("com.android.test") version "8.13.0" apply false
    id("org.jetbrains.kotlin.android") version "2.2.20" apply false
}

subprojects {
    // What the app and its tests are built from is written down in each module's gradle.lockfile. After changing a version:
    // ./gradlew :app:testDebugUnitTest :app:lintRelease :app:assemble :uitest:assembleDebug --write-locks
    // Kotlin 2 leaves an empty kotlin-stdlib-common behind, which Gradle finds but does not write down.
    dependencyLocking { ignoredDependencies.add("org.jetbrains.kotlin:kotlin-stdlib-common") }
    configurations.matching { it.name.endsWith("CompileClasspath") || it.name.endsWith("RuntimeClasspath") }.configureEach {
        resolutionStrategy.activateDependencyLocking()
    }
}
