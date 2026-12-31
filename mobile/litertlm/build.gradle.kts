import java.util.zip.ZipFile
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

// Google's LiteRT-LM engine (.litertlm files: Gemma 4) behind one small JAVA class. The library is built with Kotlin 2.x and
// this app compiles with Kotlin 1.9.24, which cannot read it; Java does not look at Kotlin metadata, so the app only ever
// sees GemmaEngine.
//
// The Gemma 4 files need engine 0.20 or newer (0.18.1 stops with "Failed to open tflite_weights:tf_lite_embedder"), and from
// 0.19 on Google ships Java 25 class files, which this JDK and AGP refuse. The code in them is plain (string joins, lambdas,
// a type switch: all in Java 21), so the task below lowers only the version number in each class file. Checked with the same
// GemmaEngine on the desktop build of the engine. When AGP and the JDK move on, this becomes one ordinary dependency.
plugins { id("com.android.library") }

val engineVersion = "0.20.1"
val engineAar: Configuration by configurations.creating { isTransitive = false }

val unpackEngine by tasks.registering {
    val aar = engineAar; val out = layout.buildDirectory.dir("engine")
    inputs.files(aar); inputs.property("rule", 1); outputs.dir(out)
    doLast {
        val dir = out.get().asFile.apply { deleteRecursively(); mkdirs() }
        ZipFile(aar.singleFile).use { z ->
            for (e in z.entries()) if (e.name.startsWith("jni/") && e.name.endsWith(".so"))
                File(dir, e.name).apply { parentFile.mkdirs() }.outputStream().use { o -> z.getInputStream(e).copyTo(o) }
            val jar = File(dir, "classes.jar").apply { outputStream().use { o -> z.getInputStream(z.getEntry("classes.jar")).copyTo(o) } }
            ZipFile(jar).use { c -> ZipOutputStream(File(dir, "litertlm.jar").outputStream()).use { w ->
                for (e in c.entries()) if (!e.isDirectory) {
                    val b = c.getInputStream(e).readBytes()
                    if (e.name.endsWith(".class") && b[6].toInt() == 0 && b[7] > 65) b[7] = 65   // Java 21
                    w.putNextEntry(ZipEntry(e.name)); w.write(b); w.closeEntry()
                }
            } }
            jar.delete()
        }
    }
}

android {
    namespace = "engineer.myapp.gb.litertlm"
    compileSdk = 34
    defaultConfig { minSdk = 26 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets["main"].jniLibs.srcDir(layout.buildDirectory.dir("engine/jni"))
}
tasks.named("preBuild") { dependsOn(unpackEngine) }

dependencies {
    engineAar("com.google.ai.edge.litertlm:litertlm-android:$engineVersion@aar")
    implementation(files(layout.buildDirectory.file("engine/litertlm.jar")) { builtBy(unpackEngine) })
    // what the engine itself asks for (its pom)
    // Only their native libraries are used. Their Kotlin API (litert-api) would pull in a newer lifecycle and Compose for the
    // whole app and needs Android API 35, and the engine never calls it.
    implementation("com.google.ai.edge.litert:litert:2.4.1") { isTransitive = false }
    implementation("com.google.ai.edge.litert:litert-gpu:2.4.1") { isTransitive = false }
    implementation("com.google.code.gson:gson:2.14.0")
    implementation("org.jetbrains.kotlin:kotlin-reflect:2.4.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
}
