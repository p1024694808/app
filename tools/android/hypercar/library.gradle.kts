// HYPERCAR_INTEGRATION
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "io.github.hypercar"
    compileSdk = 35
    defaultConfig {
        minSdk = 31
        buildConfigField("String", "APPLICATION_ID", "\"com.buick.lacrosse3d\"")
        buildConfigField("String", "VERSION_NAME", "\"0.1.0.682\"")
        buildConfigField("int", "VERSION_CODE", "10778")
        consumerProguardFiles("proguard-rules.pro")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures {
        aidl = true
        buildConfig = true
        compose = true
    }
}
