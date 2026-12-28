// swift-tools-version: 6.0
// The Swift client of direct-keys (clients/swift): add this repository in Xcode or as
// .package(url: "https://github.com/guillecura/direct-keys", from: "1.0.0").
import PackageDescription

let package = Package(
    name: "DirectKeys",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "DirectKeys", targets: ["DirectKeys"]),
    ],
    targets: [
        .target(name: "DirectKeys", path: "clients/swift/Sources/DirectKeys"),
        .testTarget(name: "DirectKeysTests", dependencies: ["DirectKeys"], path: "clients/swift/Tests/DirectKeysTests"),
    ]
)
