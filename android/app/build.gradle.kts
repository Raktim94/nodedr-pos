import java.util.Properties

plugins { id("com.android.application") }

// Upload key: ~/.shopretto-android.properties (storeFile, storePassword,
// keyAlias, keyPassword). Without it the release build is left unsigned.
val signing = Properties().apply {
    val f = file("${System.getProperty("user.home")}/.shopretto-android.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "com.raktimranjit.shopretto"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.raktimranjit.shopretto"
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"
    }

    signingConfigs {
        if (signing.isNotEmpty()) create("upload") {
            storeFile = file(signing.getProperty("storeFile"))
            storePassword = signing.getProperty("storePassword")
            keyAlias = signing.getProperty("keyAlias")
            keyPassword = signing.getProperty("keyPassword")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("upload")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.camera:camera-camera2:1.4.2")
    implementation("androidx.camera:camera-lifecycle:1.4.2")
    implementation("androidx.camera:camera-view:1.4.2")
    // Bundled model: scanning works with no internet and no Play download.
    implementation("com.google.mlkit:barcode-scanning:17.3.0")
}
