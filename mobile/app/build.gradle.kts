plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "engineer.myapp.gbmobile"
    compileSdk = 34

    defaultConfig {
        applicationId = "engineer.myapp.gbmobile"
        minSdk = 26
        targetSdk = 34
        versionCode = 165
        versionName = "1.45"
    }

    buildTypes {
        release { isMinifyEnabled = false }
        // The APK people install IS this variant (release-apps.sh). Debuggable, anyone with a cable and an unlocked phone
        // could read the app's files, the signed-in cookies among them (audit 2026-12-30). Same signing key, so it still
        // updates in place.
        debug { isDebuggable = false }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    // Jetpack Compose lives alongside the existing view-binding UI (incremental migration, not a big-bang
    // rewrite): new screens are Compose, old ones keep working until they are ported.
    buildFeatures { viewBinding = true; compose = true }
    composeOptions { kotlinCompilerExtensionVersion = "1.5.14" }   // matches Kotlin 1.9.24
    testOptions { unitTests.isIncludeAndroidResources = true }
}

dependencies {
    implementation(project(":shared"))   // S9: one codebase — shared screens (Flows, …) with the desktop
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.constraintlayout:constraintlayout:2.1.4")
    implementation("androidx.activity:activity-ktx:1.9.2")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.8.6")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("org.nanohttpd:nanohttpd:2.3.1")
    implementation("com.google.mediapipe:tasks-genai:0.10.24")   // on-device Gemma (LLM Inference)
    implementation(project(":litertlm"))                          // on-device Gemma 4 (.litertlm files)
    // --- whole-page translation ON THE PHONE (owner 2026-12-02): page text never leaves the device ---
    implementation("com.google.mlkit:translate:17.0.3")      // offline translation, ~30 MB pack per language
    implementation("com.google.mlkit:language-id:17.0.6")    // which language a page is in (bundled model)
    // --- self-hosted device presence watchdog (no third-party push): revive the ring service via the OS job scheduler ---
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    // --- the recording player: Media3/ExoPlayer plays the live HLS playlist and the seekable mp4, with real errors ---
    implementation("androidx.media3:media3-exoplayer:1.4.1")
    implementation("androidx.media3:media3-exoplayer-hls:1.4.1")
    implementation("androidx.media3:media3-ui:1.4.1")

    // --- Jetpack Compose (foundation for the new UI: run sheet, settings, results) ---
    implementation(platform("androidx.compose:compose-bom:2024.09.02"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.activity:activity-compose:1.9.2")
    implementation("androidx.compose.runtime:runtime-livedata")   // observeAsState for LiveData in Compose
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.17")
}

// :litertlm brings Kotlin 2.x libraries along. They are fine at RUN time (a newer stdlib runs older code), but the 1.9.24
// compiler cannot read them, so everything it compiles against stays on 1.9.
configurations.matching { it.name.endsWith("CompileClasspath") }.configureEach {
    resolutionStrategy.force("org.jetbrains.kotlin:kotlin-stdlib:1.9.24", "org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3",
        "org.jetbrains.kotlinx:kotlinx-coroutines-core:1.7.3", "org.jetbrains.kotlinx:kotlinx-coroutines-core-jvm:1.7.3")
}
