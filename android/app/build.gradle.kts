plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.fhcpeboard.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.fhcpeboard.android"
        minSdk = 24
        targetSdk = 35
        versionCode = 57
        versionName = "1.4.3-local-57"
        buildConfigField("String", "BOARD_VERSION", "\"1.4.3-local-57\"")
    }

    buildFeatures {
        buildConfig = true
    }

    // Single source of truth: share FHCpeBoard/assets directly with iOS.
    sourceSets {
        getByName("main") {
            assets.srcDirs("../../FHCpeBoard/assets")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            applicationIdSuffix = ".debug"
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
}
