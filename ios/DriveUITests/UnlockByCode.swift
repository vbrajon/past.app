import XCTest

// E2E shell: lock → "Recovery code" → masked in-page field → decrypted timeline.
// Code arrives via TEST_RUNNER_DRIVE_CODE (xcodebuild) — never hardcoded, never plaintext on screen.
final class UnlockByCode: XCTestCase {
    func testRecoverAndDecrypt() throws {
        let code = ProcessInfo.processInfo.environment["DRIVE_CODE"] ?? ""
        XCTAssertFalse(code.isEmpty, "DRIVE_CODE required")
        let app = XCUIApplication()
        app.launch()

        // No WebAuthn in WKWebView: the lock offers the code directly.
        let codeBtn = app.webViews.buttons["Recovery code"]
        XCTAssertTrue(codeBtn.waitForExistence(timeout: 30), "lock screen missing")
        codeBtn.tap()

        let field = app.webViews.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "masked field missing")
        field.tap()
        // Keyboard accessory bar covers the button: Enter submits (handled by the page).
        field.typeText(code + "\n")
        // Proof of decrypt: a timeline month appears in the WebView.
        let month = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS ' 202'")).firstMatch
        XCTAssertTrue(month.waitForExistence(timeout: 60), "decrypted timeline missing")
        sleep(6) // let thumbnails paint for the screenshot
        let att = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        att.name = "timeline"
        att.lifetime = .keepAlways
        add(att)
    }
}
