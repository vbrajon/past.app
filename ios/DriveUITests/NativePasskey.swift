import XCTest

// E2E native passkey: Unlock → enroll sheet → paper code → relaunch → Face ID (auto).
// Code arrives via TEST_RUNNER_DRIVE_CODE. Simulated Face ID (enrolled + matching external).
final class NativePasskey: XCTestCase {
    func testEnrollThenUnlockNatively() throws {
        let code = ProcessInfo.processInfo.environment["DRIVE_CODE"] ?? ""
        XCTAssertFalse(code.isEmpty, "DRIVE_CODE required")
        let app = XCUIApplication()
        app.launchEnvironment["DRIVE_URL"] = "https://drive.localhost"
        app.launch()

        let web = app.webViews
        let unlock = web.buttons["Unlock"]
        XCTAssertTrue(unlock.waitForExistence(timeout: 30), "lock missing")
        unlock.tap()

        let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let addBtn = sb.buttons["Add Passkey"]
        if addBtn.waitForExistence(timeout: 8) { addBtn.tap() }
        let cont = sb.buttons["Continue"]
        if cont.waitForExistence(timeout: 3) { cont.tap() }

        let field = web.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20), "recovery field missing")
        field.tap()
        field.typeText(code + "\n")

        XCTAssertTrue(web.buttons["Files"].waitForExistence(timeout: 60), "drive missing after code")

        app.terminate()
        app.launch()
        let files = web.buttons["Files"]
        if !files.waitForExistence(timeout: 8) {
            let unlock2 = web.buttons["Unlock"]
            XCTAssertTrue(unlock2.waitForExistence(timeout: 30), "passkey lock missing")
            unlock2.tap()
            let cont2 = sb.buttons["Continue"].exists ? sb.buttons["Continue"] : sb.descendants(matching: .any).matching(identifier: "ASAuthorizationControllerContinueButton").firstMatch
            if cont2.waitForExistence(timeout: 8) { cont2.tap() }
        }
        XCTAssertTrue(web.buttons["Files"].waitForExistence(timeout: 90), "drive missing after passkey")

        let att = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        att.name = "timeline-passkey-native"
        att.lifetime = .keepAlways
        add(att)
    }
}
