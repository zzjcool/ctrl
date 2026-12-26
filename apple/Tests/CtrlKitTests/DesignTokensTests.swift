import Foundation
import XCTest
@testable import CtrlKit

final class DesignTokensTests: XCTestCase {
    func testDesignTokensMatchContract() throws {
        let raw = try FixtureLoader.data("design-tokens.json")
        let document = try JSONDecoder().decode(JSONValue.self, from: raw)
        XCTAssertEqual(CtrlDesignTokens.light["bg"], "#FFFCF7")
        XCTAssertEqual(CtrlDesignTokens.dark["bg"], "#0D0A0A")
        XCTAssertEqual(CtrlDesignTokens.dark["accent"], "#F2734F")
        XCTAssertEqual(CtrlDesignTokens.light["accent"], "#CC4929")
        XCTAssertEqual(CtrlDesignTokens.spacing["4"], 16)
        XCTAssertEqual(CtrlDesignTokens.theme(dark: false)["bg"], "#FFFCF7")
        XCTAssertEqual(CtrlDesignTokens.theme(dark: true)["accent"], "#F2734F")
        XCTAssertEqual(document["themes"]?["candy"]?["light"]?["bg"]?.stringValue, CtrlDesignTokens.light["bg"])
        XCTAssertEqual(document["themes"]?["candy"]?["dark"]?["bg"]?.stringValue, CtrlDesignTokens.dark["bg"])
        XCTAssertEqual(document["themes"]?["candy"]?["dark"]?["accent"]?.stringValue, CtrlDesignTokens.dark["accent"])
        XCTAssertEqual(document["spacing"]?["4"]?.intValue, CtrlDesignTokens.spacing["4"])
        XCTAssertEqual(document["themes"]?["forest"]?["dark"]?["accent"]?.stringValue, CtrlDesignTokens.theme(palette: "forest", dark: true)["accent"])
    }
}
