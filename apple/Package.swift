// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "CtrlKit",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [
        .library(name: "CtrlKit", targets: ["CtrlKit"])
    ],
    targets: [
        .target(name: "CtrlKit"),
        .testTarget(name: "CtrlKitTests", dependencies: ["CtrlKit"])
    ]
)
