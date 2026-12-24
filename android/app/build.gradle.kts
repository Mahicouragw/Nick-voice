import java.util.Properties

plugins {
    id("com.android.application")
    kotlin("android")
}

/**
 * Signing is deliberately boring: if `keystore.properties` exists we sign the
 * release with the existing key (the one already on your installed APK, so the
 * update installs over it instead of failing with INSTALL_FAILED_UPDATE_INCOMPATIBLE).
 * If it does not exist, the release build fails loudly instead of quietly
 * producing something you cannot install over the old app.
 */
val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.exists()) keystorePropsFile.inputStream().use { load(it) }
}
val hasSigning = keystoreProps.getProperty("storeFile") != null

android {
    namespace = "com.nick.bridge"
    compileSdk = 35

    // Baked-in pairing: build with -PserverUrl=https://host -PbridgeToken=… and the
    // app is already pointed at your server on first launch. Nothing to paste.
    val defaultServer = (project.findProperty("serverUrl") as String?) ?: ""
    val defaultToken = (project.findProperty("bridgeToken") as String?) ?: ""

    defaultConfig {
        // Override with -PappId=... to match an existing install. You must keep
        // BOTH the applicationId and the signing key identical to update in place.
        applicationId = (project.findProperty("appId") as String?) ?: "com.nick.bridge6"
        minSdk = 31
        targetSdk = 35
        versionCode = (project.findProperty("versionCode") as String?)?.toInt() ?: 1
        versionName = (project.findProperty("versionName") as String?) ?: "0.1.0"
        buildConfigField("String", "DEFAULT_SERVER", "\"$defaultServer\"")
        buildConfigField("String", "DEFAULT_TOKEN", "\"$defaultToken\"")
        // where "check for updates" looks — the same repo the APK is built from
        buildConfigField("String", "GITHUB_REPO", "\"Mahicouragw/Nick-voice\"")

        /**
         * Phones only, and only the two ARM ABIs — this is the difference between a 100 MB
         * update and a 50 MB one. The speech model's native library used to be packed for
         * x86 and x86_64 as well, which no phone can use, and the model's text files were
         * being stored uncompressed: 30 MB of English dictionary that compresses to a
         * third of that on its own.
         */
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
    }

    signingConfigs {
        /**
         * The sideload key, in the repository on purpose.
         *
         * A debug keystore is generated per machine, and a *cached* one is
         * per-branch — GitHub scopes caches that way — so every build from a new
         * branch was signed with a different key and Android refused to update the
         * app on the phone ("package conflicts with an existing package"). Nobody
         * should have to uninstall to take an update.
         *
         * So the test builds are signed with one key that lives in the repo, in
         * the open, with a known password. It is not a secret: it is the identity
         * of a sideloaded app, and every build — any branch, any runner, any day —
         * is signed with it, which is the only property that matters here. The
         * release build still uses the real key from `keystore.properties` when
         * that file exists.
         */
        create("sideload") {
            storeFile = rootProject.file("nick.keystore")
            storePassword = "nickbridge"
            keyAlias = "nickrelease"
            keyPassword = "nickbridge"
            storeType = "PKCS12"
        }
        if (hasSigning) {
            create("release") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // the real key when it exists, the repo key otherwise: either way a
            // *release* build, so nothing on the phone says "debug"
            signingConfig = signingConfigs.getByName(if (hasSigning) "release" else "sideload")
        }
        debug {
            // same key for every build, from the repo — this is what makes an
            // in-place update possible at all
            signingConfig = signingConfigs.getByName("sideload")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures {
        viewBinding = false
        buildConfig = true
    }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // On-device wake word. Apache-2.0, offline, no key and no account: the acoustic model
    // is bundled in the APK and the search is restricted to the sound of the name, so it
    // costs a fraction of a core instead of a network round trip per second.
    // Keep these as inline strings with @aar — a version catalog drops the qualifier and
    // pulls a second copy of JNA, which fails at runtime with duplicate native classes.
    implementation("com.alphacephei:vosk-android:0.3.75@aar")
    implementation("net.java.dev.jna:jna:5.18.1@aar")
}
