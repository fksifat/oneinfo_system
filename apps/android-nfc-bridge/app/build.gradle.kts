plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

dependencies {
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("androidx.core:core:1.13.1")
    testImplementation("junit:junit:4.13.2")
}

android {
    namespace = "com.oneinfo.nfcbridge"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.oneinfo.nfcbridge"
        minSdk = 26
        targetSdk = 35
        versionCode = 21
        versionName = "0.5.7"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}
