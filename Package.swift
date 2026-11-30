// swift-tools-version: 5.9
// Trance for Apple platforms: the shared runtime bundle running in JavaScriptCore,
// with a Swift host implementing the native contract. Add this repository as a
// Swift package and depend on TranceKit.
import PackageDescription

let package = Package(
    name: "Trance",
    platforms: [.iOS(.v16), .macOS(.v13)],
    products: [
        .library(name: "TranceKit", targets: ["TranceKit"]),
        .executable(name: "trance-demo", targets: ["TranceDemo"]),
    ],
    targets: [
        .target(
            name: "TranceKit",
            // The target spans native/ so that the shared bundle, which the Kotlin host
            // also uses, is a resource of this package without being copied.
            path: "native",
            exclude: ["kotlin", "swift/Sources/TranceDemo", "swift/Tests", "README.md"],
            sources: ["swift/Sources/TranceKit"],
            resources: [.copy("bundle/trance-native.js")],
            linkerSettings: [.linkedLibrary("sqlite3")]
        ),
        .executableTarget(name: "TranceDemo", dependencies: ["TranceKit"], path: "native/swift/Sources/TranceDemo"),
        .testTarget(name: "TranceKitTests", dependencies: ["TranceKit"], path: "native/swift/Tests/TranceKitTests"),
    ]
)
