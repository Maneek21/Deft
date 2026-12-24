plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

/** A build setting: `-PdeftPushRelay=…`, or the environment variable. Empty when it is not given. */
fun setting(property: String, variable: String): String =
    (providers.gradleProperty(property).orNull ?: providers.environmentVariable(variable).orNull).orEmpty().trim()

fun quoted(value: String): String {
    require(value.none { it == '"' || it == '\\' || it < ' ' }) { "A build setting has a character it cannot have." }
    return "\"$value\""
}

android {
    namespace = "ing.deft.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "ing.deft.app"
        minSdk = 26
        targetSdk = 36
        versionCode = setting("deftVersionCode", "DEFT_VERSION_CODE").ifEmpty { "1" }.toInt()
        versionName = setting("deftVersionName", "DEFT_VERSION_NAME").ifEmpty { "0.1.0" }

        // Without all of these the app works, and push.enable answers PUSH_UNAVAILABLE.
        buildConfigField("String", "PUSH_RELAY", quoted(setting("deftPushRelay", "DEFT_PUSH_RELAY").trimEnd('/')))
        buildConfigField("String", "FIREBASE_APP_ID", quoted(setting("deftFirebaseAppId", "DEFT_FIREBASE_APP_ID")))
        buildConfigField("String", "FIREBASE_API_KEY", quoted(setting("deftFirebaseApiKey", "DEFT_FIREBASE_API_KEY")))
        buildConfigField("String", "FIREBASE_PROJECT_ID", quoted(setting("deftFirebaseProjectId", "DEFT_FIREBASE_PROJECT_ID")))
        buildConfigField("String", "FIREBASE_SENDER_ID", quoted(setting("deftFirebaseSenderId", "DEFT_FIREBASE_SENDER_ID")))
        buildConfigField("String", "TEST_DEVICE_TOKEN", "\"\"")
    }

    buildTypes {
        debug {
            // Lets the UI tests run without a Google account. Never read in a release.
            buildConfigField("String", "TEST_DEVICE_TOKEN", quoted(setting("deftTestDeviceToken", "DEFT_TEST_DEVICE_TOKEN")))
        }
        release {
            isMinifyEnabled = false
        }
    }

    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    lint {
        abortOnError = true
        // A newer library or SDK coming out must not fail a build that changed nothing.
        disable += setOf("GradleDependency", "AndroidGradlePluginVersion", "NewerVersionAvailable", "OldTargetApi")
    }
    testOptions.unitTests.all {
        it.systemProperty("deft.vectors", rootProject.file("../testing/vectors.json").path)
        it.testLogging { events("passed", "failed", "skipped") }
    }
}

kotlin { compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17 } }

dependencies {
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("com.google.firebase:firebase-messaging:25.0.1")

    constraints {
        implementation("androidx.fragment:fragment:1.8.9") { because("Firebase brings 1.1, too old for activity results") }
    }

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
