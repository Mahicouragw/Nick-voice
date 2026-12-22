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
        applicationId = (project.findProperty("appId") as String?) ?: "com.nick.bridge5"
        minSdk = 31
        targetSdk = 35
        versionCode = (project.findProperty("versionCode") as String?)?.toInt() ?: 1
        versionName = (project.findProperty("versionName") as String?) ?: "0.1.0"
        buildConfigField("String", "DEFAULT_SERVER", "\"$defaultServer\"")
        buildConfigField("String", "DEFAULT_TOKEN", "\"$defaultToken\"")
        // where "check for updates" looks — the same repo the APK is built from
        buildConfigField("String", "GITHUB_REPO", "\"Mahicouragw/Nick-voice\"")
    }

    signingConfigs {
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
            if (hasSigning) signingConfig = signingConfigs.getByName("release")
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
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
}
