import XCTest

// Cross-device E2E against a LOCAL authorizer on https://drive.localhost (tls front :443)
// over a throwaway store — a "fake new env", no redeploy. Orchestrated by www/cross.test.ts,
// which also runs desktop Chrome (virtual platform passkey) and pumps simulator Face ID matches.
final class CrossDevice: XCTestCase {
    // Desktop created the drive first (Chrome passkey in its keychain). This device joins
    // with the recovery code, sees desktop's file, then relaunches into Face ID quick unlock
    // (device code minted at join, biometry-bound in the simulator keychain).
    func testJoinWithCode() throws {
        let code = ProcessInfo.processInfo.environment["DRIVE_CODE"] ?? ""
        let file = ProcessInfo.processInfo.environment["DRIVE_FILE"] ?? "from-desktop.txt"
        XCTAssertFalse(code.isEmpty, "DRIVE_CODE required")
        let app = XCUIApplication()
        app.launchEnvironment["DRIVE_URL"] = "https://drive.localhost"
        app.launch()

        let web = app.webViews
        let codeBtn = web.buttons["Recovery code"]
        XCTAssertTrue(codeBtn.waitForExistence(timeout: 30), "lock missing")
        codeBtn.tap()
        let field = web.secureTextFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 20), "recovery field missing")
        field.tap()
        field.typeText(code + "\n")
        // Joining by code offers to enroll a passkey (UIAlert is accessibility-modal:
        // dismiss it first, or the switcher below stays invisible to queries). Decline —
        // deterministic with or without enrolled biometrics.
        let offer = app.alerts.firstMatch
        if offer.waitForExistence(timeout: 15) { offer.buttons["Annuler"].tap() }
        let files = web.buttons["Files"]
        XCTAssertTrue(files.waitForExistence(timeout: 60), "drive missing after code")
        files.tap()
        let row = web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", file)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 30), "desktop file missing on device")

        // Relaunch: no tap — auto quick unlock via biometry-bound keychain + Face ID.
        app.terminate()
        app.launch()
        XCTAssertTrue(web.buttons["Files"].waitForExistence(timeout: 60), "Face ID quick unlock failed")

        let att = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        att.name = "cross-join-with-code"
        att.lifetime = .keepAlways
        add(att)
    }

    // This device creates the drive first (native passkey in the simulator keychain), then
    // emits a recovery code for desktop to join with: palette → Recovery code → alert.
    func testCreateFirstDevice() throws {
        let out = ProcessInfo.processInfo.environment["DRIVE_CODE_OUT"] ?? "/tmp/drive-cross-code.txt"
        let app = XCUIApplication()
        app.launchEnvironment["DRIVE_URL"] = "https://drive.localhost"
        app.launch()

        let web = app.webViews
        let unlock = web.buttons["Unlock"]
        XCTAssertTrue(unlock.waitForExistence(timeout: 30), "lock missing")
        unlock.tap()
        let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let needsEnroll = sb.staticTexts["Simulator requires enrolled biometrics to use passkeys."]
        if needsEnroll.waitForExistence(timeout: 3) {
            XCTFail("Face ID not enrolled: Simulator ▸ Features ▸ Face ID ▸ Enrolled (needs an unlocked session)")
            return
        }
        // Cold env: the developer-mode AASA fetch can delay the sheet by ~15s.
        let addBtn = sb.buttons["Add Passkey"]
        if addBtn.waitForExistence(timeout: 40) { addBtn.tap() }
        let cont = sb.buttons["Continue"]
        if cont.waitForExistence(timeout: 5) { cont.tap() }
        let filesBtn = web.buttons["Files"]
        XCTAssertTrue(filesBtn.waitForExistence(timeout: 60), "drive missing after create")
        filesBtn.tap() // palette's Search button lives in the app header

        let search = web.buttons["Search"]
        XCTAssertTrue(search.waitForExistence(timeout: 10), "search missing")
        search.tap()
        let q = web.textFields.firstMatch
        XCTAssertTrue(q.waitForExistence(timeout: 10), "palette missing")
        q.tap()
        q.typeText("recovery")
        let cmd = web.buttons["Recovery code"]
        XCTAssertTrue(cmd.waitForExistence(timeout: 10), "recovery command missing")
        cmd.tap()

        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 30), "recovery alert missing")
        var code = ""
        for el in alert.staticTexts.allElementsBoundByIndex {
            let label = el.label
            if label.range(of: "^[0-9a-f]{4}(-[0-9a-f]{4}){7}$", options: .regularExpression) != nil { code = label; break }
        }
        XCTAssertFalse(code.isEmpty, "no code in alert")
        alert.buttons["OK"].tap()

        // Hand the code to the orchestrator: host file (simulator shares the mac FS) + log marker.
        try? code.write(toFile: out, atomically: true, encoding: .utf8)
        NSLog("DRIVE_CROSS_CODE=%@", code)
    }
}
