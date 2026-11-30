// Trance embedded in a Kotlin app, on the JVM with GraalJS.
// For Android, the same host code runs with another engine (see README.md).
plugins {
    kotlin("jvm") version "2.4.21"
    application
}

group = "dev.trance"
version = "0.1.0"

repositories { mavenCentral() }

dependencies {
    implementation("org.graalvm.polyglot:polyglot:25.5.5.0.3")
    implementation("org.graalvm.polyglot:js-community:25.5.5.0.3")
    implementation("org.xerial:sqlite-jdbc:3.54.1.0")
    implementation("org.json:json:20260814")
    testImplementation(kotlin("test"))
    testImplementation("org.junit.jupiter:junit-jupiter:5.14.5")
}

kotlin { jvmToolchain(21) }

// The runtime itself is the shared bundle built from the TypeScript core; nothing is copied.
sourceSets.main { resources.srcDir("../bundle") }

application { mainClass.set("trance.host.DemoKt") }

tasks.test {
    useJUnitPlatform()
    // GraalJS warns when it runs without its optimizing compiler; that is fine for a prototype.
    systemProperty("polyglot.engine.WarnInterpreterOnly", "false")
    testLogging { events("passed", "failed"); showStandardStreams = false; exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
tasks.named<JavaExec>("run") {
    standardInput = System.`in`
    systemProperty("polyglot.engine.WarnInterpreterOnly", "false")
}
