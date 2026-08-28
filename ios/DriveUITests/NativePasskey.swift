import XCTest

// E2E NATIVE passkey in the shell: unlock with code → enroll (ASAuthorization + PRF
// bridge) → relaunch → unlock with passkey only.
// Code arrives via TEST_RUNNER_DRIVE_CODE; simulated Face ID (enrolled + matching external).
final class NativePasskey: XCTestCase {
    func testEnrollThenUnlockNatively() throws {
        let code = ProcessInfo.processInfo.environment["DRIVE_CODE"] ?? ""
        XCTAssertFalse(code.isEmpty, "DRIVE_CODE requis")
        let app = XCUIApplication()
        // L'association de domaine (AASA) exige HTTPS : instance authz-tls sur :443.
        app.launchEnvironment["DRIVE_URL"] = "https://drive.localhost"

        app.launch()
        // 1. Unlock with code (device not enrolled yet).
        let link = app.webViews.buttons["I have a recovery code"]
        XCTAssertTrue(link.waitForExistence(timeout: 30), "lock missing")
        link.tap()
        let field = app.webViews.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "code field missing")
        field.tap()
        field.typeText(code + "\n")
        let month = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS ' 20'")).firstMatch
        XCTAssertTrue(month.waitForExistence(timeout: 60), "timeline missing after code")

        // 2. Enroll this device: native ceremony (outer loop mimics Face ID).
        let enroll = app.webViews.buttons["🔑"]
        XCTAssertTrue(enroll.waitForExistence(timeout: 10), "enroll button missing")
        enroll.tap()
        // System sheet (Springboard): “Add Passkey” on create, “Continue” on get;
        // the outer loop then mimics Face ID.
        let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let addBtn = sb.buttons["Add Passkey"]
        if addBtn.waitForExistence(timeout: 15) { addBtn.tap() }
        let ok = app.alerts.buttons["OK"]
        XCTAssertTrue(ok.waitForExistence(timeout: 90), "enrollment confirmation missing")
        let confirmation = app.alerts.firstMatch.staticTexts.firstMatch.label
        XCTAssertTrue(confirmation.contains("Passkey created"), "enrollment failed: \(confirmation)")
        ok.tap()

        // 3. Relaunch (dead session) → unlock with NATIVE passkey, no code.
        app.terminate()
        app.launch()
        let unlock = app.webViews.buttons["Unlock"]
        XCTAssertTrue(unlock.waitForExistence(timeout: 30), "passkey lock missing")
        unlock.tap()
        let cont2 = sb.buttons["Continue"].exists ? sb.buttons["Continue"] : sb.descendants(matching: .any).matching(identifier: "ASAuthorizationControllerContinueButton").firstMatch
        if cont2.waitForExistence(timeout: 15) { cont2.tap() }
        let month2 = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS ' 20'")).firstMatch
        XCTAssertTrue(month2.waitForExistence(timeout: 90), "timeline missing after passkey")
        sleep(4)
        let att = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        att.name = "timeline-passkey-native"
        att.lifetime = .keepAlways
        add(att)
    }
}
