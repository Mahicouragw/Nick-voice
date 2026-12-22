plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }

fun quotedConfig(name: String): String {
    val value = providers.gradleProperty(name).orElse(providers.environmentVariable(name)).orElse("").get()
    require(value.none { it == '\n' || it == '\r' || it == '"' || it == '\\' }) { "Invalid $name" }
    return "\"$value\""
}
android {
    namespace = "com.nickvoice"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.nickvoice"
        minSdk = 28
        targetSdk = 35
        versionCode = providers.environmentVariable("NICK_BUILD_VERSION_CODE").orNull?.toIntOrNull()?.also {
            require(it in 2..2_100_000_000) { "Invalid build version code" }
        } ?: 1
        versionName = "1.0.$versionCode"
        buildConfigField("boolean", "PREVIEW_UPDATES", (providers.environmentVariable("NICK_PREVIEW_UPDATES").orNull == "true").toString())
        buildConfigField("String", "PREVIEW_CERT_SHA256", "\"" + rootProject.file("app/signing-certificate.sha256").readText().trim() + "\"")
        // Empty values disable updates. Inject trusted configuration from the release pipeline.
        buildConfigField("String", "UPDATE_METADATA_URL", quotedConfig("NICK_UPDATE_METADATA_URL"))
        buildConfigField("String", "UPDATE_HOST", quotedConfig("NICK_UPDATE_HOST"))
        buildConfigField("String", "UPDATE_PUBLIC_KEY", quotedConfig("NICK_UPDATE_PUBLIC_KEY"))
    }
    buildFeatures { compose = true; buildConfig = true }
    composeOptions { kotlinCompilerExtensionVersion = "1.5.15" }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}
dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    debugImplementation("androidx.compose.ui:ui-tooling")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    implementation("com.google.mlkit:text-recognition:16.0.1")
    testImplementation("junit:junit:4.13.2")
}
