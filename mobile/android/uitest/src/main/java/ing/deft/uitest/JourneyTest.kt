package ing.deft.uitest

import android.graphics.Rect
import android.view.accessibility.AccessibilityWindowInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.FixMethodOrder
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TestWatcher
import org.junit.runner.Description
import org.junit.runner.RunWith
import org.junit.runners.MethodSorters
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.regex.Pattern

/** One person's way through the app against a real Deft (mobile/testing). The steps build on each other, in order. */
@RunWith(AndroidJUnit4::class)
@FixMethodOrder(MethodSorters.NAME_ASCENDING)
class JourneyTest {
    private val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
    private val pictures = InstrumentationRegistry.getInstrumentation().context.getExternalFilesDir(null)!!

    @get:Rule val onFailure = object : TestWatcher() {
        override fun failed(error: Throwable, description: Description) {
            picture("failed-${description.methodName}")
            device.dumpWindowHierarchy(File(pictures, "failed-${description.methodName}.xml"))
            // The next step gets a phone as it expects it.
            runCatching { helper("/__test/offline", """{"offline":false}""") }
            runCatching { look() }
        }
    }

    // ---- Steps

    @Test fun a01_firstScreenRefusesWhatIsNotADeftServer() {
        shell("pm clear $APP")
        start()
        find(By.text("Welcome to Deft"))
        picture("01-first-screen")
        connectTo("http://example.org")
        find(By.text("The address must start with https://."))
        connectTo("$OTHER_SITE/")
        find(By.textContains("There is no Deft server at localhost:4020"))
        picture("02-not-a-deft-server")
        connectTo("http://localhost:4999")
        find(By.textContains("does not answer"))
    }

    @Test fun a02_signIn() {
        connectTo(SERVER)
        find(By.textContains("Sign in to your workspace"), 60)
        find(By.text("Change address"))
        picture("03-sign-in")
        val fields = device.wait(Until.findObjects(By.clazz("android.widget.EditText")), 10_000)
        type(fields[0], PERSON)
        val password = device.findObjects(By.clazz("android.widget.EditText"))[1]
        type(password, PASSWORD)
        device.pressEnter()
        waitForPage("dashboard") { it.getString("path").startsWith("/dashboard") }
        hideKeyboard()
        content("Nothing needs you")
        picture("04-signed-in")
        assertEquals("""{"version":1,"platform":"android"}""", JSONObject(page().getJSONObject("bridge").toString()).toString())
    }

    @Test fun a03_aFrameHasNoWayToTheBridge() {
        val frame = waitFor("the frame's report") { seen().optJSONObject("frame") }
        assertFalse(frame.getBoolean("bridge"))
        assertTrue("answer: ${frame.getString("answer")}", frame.getString("answer") in setOf("no native side", "silence"))
    }

    @Test fun a03b_offWinsWhileThePermissionQuestionIsOpen() {
        find(By.text("Test on then off")).click()
        val allow = find(By.res(Pattern.compile(".*:id/permission_allow_button")))
        picture("05-permission")
        allow.click()
        val state = waitForPage("a refusal") { it.optJSONObject("error")?.optString("code") == "PUSH_UNAVAILABLE" }
        assertTrue("nothing saved", state.getJSONObject("push").isNull("subscription"))
        assertEquals("nothing sent to the relay", 0, seen().getJSONArray("devices").length())
    }

    @Test fun a04_turnOnNotifications() {
        find(By.text("Test bad key")).click()
        waitForPage("BAD_PARAMS") { it.optJSONObject("error")?.optString("code") == "BAD_PARAMS" }
        find(By.text("Test alerts on")).click()
        val state = waitForPage("a subscription") { it.optJSONObject("push")?.optJSONObject("subscription") != null }
        assertEquals("granted", state.getJSONObject("push").getString("permission"))
        val device = seen().getJSONArray("devices").let { it.getJSONObject(it.length() - 1) }
        assertEquals("fcm", device.getString("platform"))
        assertEquals("ui-test-token", device.getString("token"))
    }

    @Test fun a05_sendAMessageWithTheKeyboardOpen() {
        openPage("/chat")
        waitForPage("the message box") { it.getString("path").startsWith("/chat") && it.optJSONObject("composer") != null }
        val box = messageBox()
        box.click()
        val keyboard = waitFor("the keyboard") { keyboardBounds() }
        Thread.sleep(1000)
        picture("06-keyboard-open")
        val bounds = messageBox().visibleBounds
        assertTrue("message box $bounds is above the keyboard $keyboard", bounds.bottom <= keyboard.top && bounds.height() > 0)
        val send = find(By.text("Send message").pkg(APP)).visibleBounds
        assertTrue("send button $send is above the keyboard $keyboard", send.bottom <= keyboard.top)
        shell("input text Fresh%sbread%sat%snoon")
        find(By.text("Send message").pkg(APP).enabled(true)).click()
        waitFor("an empty box and the message in the room") {
            device.findObject(By.textContains("Fresh bread at noon"))?.takeIf { !it.isFocused }
        }
        picture("07-message-sent")
        hideKeyboard()
    }

    @Test fun a06_tapANotification() {
        device.pressHome()
        push("Robin Example", "The oven is ready", "/inbox?lane=needs_you", "tap")
        device.openNotification()
        find(By.text("Robin Example"))
        picture("08-notification")
        find(By.text("The oven is ready")).click()
        waitForPage("the inbox") { it.getString("path").startsWith("/inbox") }
        content("Needs you")
        picture("09-after-the-tap")
    }

    @Test fun a07_tapANotificationFromAColdStart() {
        stop()
        push("Robin Example", "Order for Saturday", "/settings/profile", "cold")
        stop()
        device.openNotification()
        find(By.text("Order for Saturday")).click()
        waitForPage("the profile page") { it.getString("path").startsWith("/settings/profile") }
        content("Shape how teammates understand")
        picture("10-after-a-cold-start")
        assertTrue("still signed in and subscribed", page().getJSONObject("push").optJSONObject("subscription") != null)
    }

    @Test fun a08_aNotificationCannotLeaveTheServer() {
        device.pressHome()
        push("Robin Example", "Elsewhere", "$OTHER_SITE/elsewhere", "away")
        device.openNotification()
        find(By.text("Elsewhere")).click()
        waitForPage("the inbox instead") { it.getString("path").startsWith("/inbox") }
        assertEquals(APP, device.currentPackageName)
    }

    @Test fun a09_aDamagedMessageShowsTheGeneralText() {
        device.pressHome()
        push("Robin Example", "Not to be seen", "/", "damaged", damaged = true)
        device.openNotification()
        find(By.text("Open Deft to review."))
        assertFalse(device.hasObject(By.text("Not to be seen")))
        picture("11-general-text")
        device.pressHome()
    }

    @Test fun a10_anotherSiteOpensInTheBrowser() {
        start()
        openPage("/dashboard")
        find(By.text("Test other site"), 30).click()
        waitFor("another app in front") { device.currentPackageName.takeIf { it != null && it != APP } }
        waitFor("the other site's page") {
            device.findObject(By.text("No thanks"))?.click() // The browser's own question, over the page.
            device.findObject(By.text("Another site"))
        }
        Thread.sleep(1000)
        picture("12-another-site")
        device.pressHome()
        start()
        assertTrue(page().getString("path").startsWith("/dashboard"))
    }

    @Test fun a11_darkAndLight() {
        start()
        val dark = page().getBoolean("dark")
        shell("cmd uimode night ${if (dark) "no" else "yes"}")
        waitForPage("the other mode") { it.getBoolean("dark") != dark }
        Thread.sleep(1500)
        picture("13-${if (dark) "light" else "dark"}")
        shell("cmd uimode night ${if (dark) "yes" else "no"}")
        waitForPage("the first mode again") { it.getBoolean("dark") == dark }
    }

    @Test fun a12_offlineAndTryAgain() {
        start()
        helper("/__test/offline", """{"offline":true}""")
        openPage("/inbox", wait = false)
        find(By.text("Deft can’t be reached"), 30)
        picture("14-offline")
        find(By.text("Try again")).click()
        Thread.sleep(1500)
        find(By.text("Deft can’t be reached"), 30)
        helper("/__test/offline", """{"offline":false}""")
        find(By.text("Try again")).click()
        waitForPage("the page it wanted") { it.getString("path").startsWith("/inbox") }
        assertFalse(device.hasObject(By.text("Deft can’t be reached")))
    }

    @Test fun a12b_downloadAFile() {
        start()
        openPage("/dashboard")
        find(By.text("Test download"), 30).click()
        val save = find(By.res("android", "button1"))
        find(By.text("prices_may.txt"))
        picture("14b-where-to-save")
        assertNotEquals(APP, device.currentPackageName)
        save.click()
        val bytes = "One loaf of bread.\n".repeat(50_000).toByteArray()
        val sum = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        waitFor("the whole file") { shell("sha256sum /sdcard/Download/prices_may.txt").startsWith(sum).takeIf { it } }
        find(By.text("Test download"))
        picture("14b-saved")
        waitFor("no copy left in the app") { shell("run-as $APP ls cache/files").isBlank().takeIf { it } }
        assertTrue(page().getString("path").startsWith("/dashboard"))
    }

    @Test fun a12c_lookAtAFileInAnotherApp() {
        start()
        find(By.text("Test open file")).click()
        // The phone has more than one app for it and asks which.
        find(By.text("HTML Viewer")).click()
        find(By.res("android", "button_once").enabled(true)).click()
        find(By.textContains("A note to look at."))
        assertNotEquals(APP, device.currentPackageName)
        picture("14c-in-another-app")
        device.pressBack()
        find(By.text("Test open file"))
    }

    @Test fun a12d_print() {
        start()
        find(By.text("Test print")).click()
        waitFor("the print panel") { device.findObject(By.pkg("com.android.printspooler")) }
        waitFor("a preview") { seen().getJSONObject("page").getJSONObject("prints").takeIf { it.getInt("before") > 0 && it.getInt("after") > 0 } }
        Thread.sleep(3000)
        picture("14d-print-panel")
        waitFor("the page again") {
            device.pressBack()
            device.wait(Until.findObject(By.text("Test print").pkg(APP)), 2000)
        }
    }

    @Test fun a12e_aFormForAnotherSiteStaysOnThePhone() {
        start()
        val loaded = page().getDouble("loaded")
        find(By.text("Test other form")).click()
        Thread.sleep(3000)
        val visits = seen().getJSONArray("visits")
        assertFalse("visits: $visits", (0 until visits.length()).any { visits.getString(it).startsWith("POST") })
        assertEquals("the page is still there", loaded, page().getDouble("loaded"), 0.0)
        assertTrue(device.hasObject(By.text("Test other form").pkg(APP)))
    }

    @Test fun a12f_chooseAFileOrTakeAPhoto() {
        start()
        find(By.text("Test photo")).click()
        find(By.text("Take photo"))
        picture("14f-photo-or-file")
        find(By.text("Choose file")).click()
        // For pictures Android shows its own photo picker instead of the list of files.
        waitFor("the files, without a question about the camera") {
            device.currentPackageName.orEmpty().takeIf { "documentsui" in it || "providers.media" in it || "photopicker" in it }
        }
        waitFor("the page again") {
            device.pressBack()
            device.wait(Until.findObject(By.text("Test photo").pkg(APP)), 2000)
        }
        // Whatever the phone's camera app asks at its first start is not this app's.
        shell("pm grant com.android.camera2 android.permission.ACCESS_FINE_LOCATION")
        shell("pm grant com.android.camera2 android.permission.CAMERA")
        find(By.text("Test photo")).click()
        find(By.text("Take photo")).click()
        val allow = find(By.res(Pattern.compile(".*:id/permission_allow_foreground_only_button")))
        picture("14f-camera-permission")
        allow.click()
        camera { }
        assertPhoto()
    }

    @Test fun a12fb_aPhotoOutlivesTheApp() {
        start()
        openPage("/settings/profile")
        openPage("/dashboard")
        find(By.text("Test photo")).click()
        find(By.text("Take photo")).click()
        // The system ends the app behind the camera, as it does when memory is short.
        camera {
            waitFor<Boolean>("the process to end") {
                shell("am kill $APP")
                shell("pidof $APP").isBlank().takeIf { it }
            }
        }
        find(By.text("Test photo").pkg(APP), 40).click()
        find(By.text("Use the photo just taken"))
        picture("14f-photo-kept")
        find(By.text("Use the photo just taken")).click()
        assertPhoto()
    }

    @Test fun a12g_turnedAndWithLargeText() {
        start()
        openPage("/settings/profile")
        content("Shape how teammates understand")
        val loaded = page().getDouble("loaded")
        look(landscape = true)
        picture("14g-landscape")
        look(landscape = false, text = "2.0")
        picture("14g-large-text")
        assertEquals("the page was not loaded again", loaded, page().getDouble("loaded"), 0.0)
        look()
    }

    @Test fun a12h_offlineTurnedAndWithLargeText() {
        start()
        helper("/__test/offline", """{"offline":true}""")
        openPage("/inbox", wait = false)
        find(By.text("Deft can’t be reached"), 30)
        look(landscape = true)
        reach("Change address")
        picture("14h-offline-landscape")
        look(landscape = false, text = "2.0")
        picture("14h-offline-large-text")
        look(landscape = true, text = "2.0")
        picture("14h-offline-landscape-large-text")
        reach("Change address")
        picture("14h-offline-landscape-large-text-end")
        reach("Try again", Direction.UP)
        helper("/__test/offline", """{"offline":false}""")
        find(By.text("Try again")).click()
        waitForPage("the page it wanted") { it.getString("path").startsWith("/inbox") }
        look()
    }

    @Test fun a13_signOut() {
        device.pressHome()
        push("Robin Example", "Shown before signing out", "/", "last")
        Thread.sleep(10_000) // While it pops up it lies over the page's own buttons.
        start()
        named("Open navigation").click()
        Thread.sleep(1000)
        named("More options").click()
        named("Log out").click()
        waitForPage("sign-in page, no subscription") {
            it.getString("path").startsWith("/login") && it.optJSONObject("push")?.isNull("subscription") == true
        }
        content("Sign in to your workspace")
        picture("15-signed-out")
        device.openNotification()
        Thread.sleep(1500)
        assertFalse("shown notifications are gone", device.hasObject(By.text("Shown before signing out")))
        // The server may not know yet: what it still sends must not show.
        push("Robin Example", "Sent after signing out", "/", "after", wait = false)
        Thread.sleep(2500)
        assertFalse("nothing arrives any more", device.hasObject(By.text("Sent after signing out")))
        assertFalse(device.hasObject(By.text("Open Deft to review.")))
        device.pressHome()
    }

    @Test fun a14_newKeysAfterSigningInAgainAndANewAddressClearsAll() {
        start()
        find(By.textContains("Sign in to your workspace"), 30)
        val fields = device.wait(Until.findObjects(By.clazz("android.widget.EditText")), 10_000)
        type(fields[0], PERSON)
        type(device.findObjects(By.clazz("android.widget.EditText"))[1], PASSWORD)
        device.pressEnter()
        waitForPage("dashboard") { it.getString("path").startsWith("/dashboard") }
        hideKeyboard()
        find(By.text("Test alerts on")).click()
        waitForPage("a subscription") { it.optJSONObject("push")?.optJSONObject("subscription") != null }
        val all = seen().getJSONArray("subscriptions")
        val (first, second) = all.getJSONObject(0) to all.getJSONObject(all.length() - 1)
        assertNotEquals(first.getString("endpoint"), second.getString("endpoint"))
        assertNotEquals(first.getJSONObject("keys").getString("p256dh"), second.getJSONObject("keys").getString("p256dh"))
        assertNotEquals(first.getJSONObject("keys").getString("auth"), second.getJSONObject("keys").getString("auth"))

        shell("am start -a ing.deft.app.CHANGE_ADDRESS -n $APP/.MainActivity")
        find(By.text("Change workspace address?"))
        picture("16-change-address")
        find(By.res("android", "button1")).click() // Android writes "Change" in capitals.
        find(By.text("Welcome to Deft"))
        connectTo(SERVER)
        // The old session is gone: the same server asks to sign in again.
        find(By.textContains("Sign in to your workspace"), 60)
        waitForPage("no subscription") { it.getString("path").startsWith("/login") && it.optJSONObject("push")?.isNull("subscription") == true }
        picture("17-signed-out-by-the-change")
    }

    @Test fun a15_signInAndAddressTurnedAndWithLargeText() {
        val dark = page().getBoolean("dark")
        look(text = "2.0")
        find(By.text("Change address"))
        picture("18-sign-in-large-text")
        shell("cmd uimode night ${if (dark) "no" else "yes"}")
        waitForPage("the other mode") { it.getBoolean("dark") != dark }
        Thread.sleep(1500)
        picture("19-sign-in-large-text-${if (dark) "light" else "dark"}")
        look(landscape = true)
        picture("20-sign-in-landscape")
        find(By.text("Change address")).click()
        find(By.res("android", "button1")).click()
        find(By.res(APP, "continue_button").enabled(true))
        find(By.res(APP, "address")).text = "somewhere"
        hideKeyboard()
        reach("Continue")
        picture("21-address-landscape")
        look(landscape = true, text = "2.0")
        reach("Continue")
        picture("22-address-landscape-large-text")
        look(landscape = false, text = "2.0")
        assertEquals("somewhere", find(By.res(APP, "address")).text)
        reach("Continue")
        find(By.text("Continue")).click()
        find(By.textContains("That is not a web address."))
        picture("23-address-large-text")
        shell("cmd uimode night ${if (dark) "yes" else "no"}")
        look()
        find(By.textContains("That is not a web address."))
        picture("24-address-first-mode-again")
    }

    // ---- Tools
    private fun camera(meanwhile: () -> Unit) {
        val shutter = find(By.res(Pattern.compile(".*:id/shutter_button")).enabled(true), 40)
        meanwhile()
        shutter.click()
        find(By.res(Pattern.compile(".*:id/done_button")), 40).click()
    }

    private fun assertPhoto() {
        val photo = waitForPage("the photo") { it.optJSONObject("chosen") != null }.getJSONObject("chosen")
        assertTrue("$photo", photo.getInt("size") > 0 && photo.getString("type") == "image/jpeg")
    }

    /** Turns the phone and sets the size of its text; without arguments as it was at first. */
    private fun look(landscape: Boolean = false, text: String = "1.0") {
        shell("settings put system font_scale $text")
        if (landscape) device.setOrientationLandscape() else device.setOrientationPortrait()
        waitFor("the turned screen") { (device.displayWidth > device.displayHeight == landscape).takeIf { it } }
        Thread.sleep(2500)
    }

    /** Scrolls the app's own screen until the whole of a button can be seen. */
    private fun reach(label: String, way: Direction = Direction.DOWN) {
        waitFor("$label within reach") {
            val seen = device.findObject(By.text(label).pkg(APP))
            val whole = seen != null && device.findObject(By.clazz("android.widget.ScrollView").pkg(APP)).visibleBounds.let {
                seen.visibleBounds.bottom < it.bottom && seen.visibleBounds.top > it.top
            }
            if (!whole) device.findObject(By.clazz("android.widget.ScrollView").pkg(APP))?.scroll(way, 0.5f)
            whole.takeIf { it }
        }
    }

    /** The page's own words, not the logo it shows while it loads. */
    private fun content(text: String) {
        waitFor("the words $text") {
            val there = device.hasObject(By.textContains(text).pkg(APP)) || device.hasObject(By.descContains(text).pkg(APP))
            (there && !device.hasObject(By.text("Loading…").pkg(APP))).takeIf { it }
        }
        Thread.sleep(1000)
    }

    /** A button of the page. The web view gives its name as text or as a description, by what kind of button it is. */
    private fun named(name: String): UiObject2 = try {
        waitFor("the button $name") { device.findObject(By.text(name).pkg(APP)) ?: device.findObject(By.desc(name).pkg(APP)) }
    } catch (error: AssertionError) {
        throw AssertionError("on the screen: ${texts()}; ${error.message}")
    }

    private fun texts() = runCatching {
        device.findObjects(By.pkg(APP)).mapNotNull { it.text ?: it.contentDescription }.filter { it.isNotBlank() }.joinToString("|").take(500)
    }.getOrDefault("?")

    private fun shell(command: String): String = device.executeShellCommand(command)

    private fun start() {
        shell("am start -n $APP/.MainActivity")
        check(device.wait(Until.hasObject(By.pkg(APP)), 30_000)) { "the app did not start; in front: ${device.currentPackageName}, ${shell("dumpsys window displays").lines().filter { "mCurrentFocus" in it }}" }
    }

    /** Ends the process as the system does when it needs memory: notifications stay. */
    private fun stop() {
        device.pressHome()
        waitFor("the process to end") {
            shell("am kill $APP")
            shell("pidof $APP").isBlank().takeIf { it }
        }
    }

    private fun find(what: BySelector, seconds: Long = 15): UiObject2 =
        device.wait(Until.findObject(what), seconds * 1000) ?: throw AssertionError("not on the screen: $what; page: ${runCatching { page() }.getOrNull()}")

    private fun <T : Any> waitFor(what: String, seconds: Int = 30, look: () -> T?): T {
        val end = System.currentTimeMillis() + seconds * 1000
        while (System.currentTimeMillis() < end) {
            look()?.let { return it }
            Thread.sleep(300)
        }
        throw AssertionError("waited $seconds s for $what; page: ${runCatching { page() }.getOrNull()}")
    }

    private fun waitForPage(what: String, matches: (JSONObject) -> Boolean): JSONObject =
        waitFor(what, 60) { seen().optJSONObject("page")?.takeIf(matches) }

    private fun connectTo(address: String) {
        // After a change of address nothing can be entered until the last server's data is gone.
        find(By.res(APP, "continue_button").enabled(true))
        val field = find(By.res(APP, "address"))
        field.text = address
        find(By.res(APP, "continue_button").enabled(true)).click()
    }

    private fun type(field: UiObject2, text: String) {
        field.click()
        Thread.sleep(500)
        shell("input text $text")
        Thread.sleep(500)
    }

    /** Goes to a page as the page itself would. */
    private fun openPage(path: String, wait: Boolean = true) {
        helper("/__test/go", JSONObject().put("path", path).toString())
        if (wait) waitForPage(path) { it.getString("path").startsWith(path) }
    }

    private fun messageBox() = find(By.clazz("android.widget.EditText").pkg(APP))

    private fun keyboardBounds(): Rect? = InstrumentationRegistry.getInstrumentation().uiAutomation.windows
        .firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
        ?.let { window -> Rect().also(window::getBoundsInScreen) }
        ?.takeIf { it.height() > 200 }

    private fun hideKeyboard() {
        // A keyboard that is already closing still has its window; pressing Back then would leave the page instead.
        Thread.sleep(2000)
        if (keyboardBounds() != null && "mInputShown=true" in shell("dumpsys input_method")) device.pressBack()
        Thread.sleep(700)
    }

    private fun push(title: String, body: String, url: String, tag: String, damaged: Boolean = false, wait: Boolean = true) {
        val payload = JSONObject().put("title", title).put("body", body).put("url", url).put("tag", tag)
        helper("/__test/push", JSONObject().put("payload", payload).put("damaged", damaged).toString())
        if (!wait) return
        val shown = if (damaged) "Open Deft to review." else body
        waitFor("the notification") { shell("dumpsys notification --noredact").contains(shown).takeIf { it } }
    }

    private fun seen() = JSONObject(helper("/__test/seen", null))
    private fun page() = seen().getJSONObject("page")

    private fun helper(path: String, body: String?): String {
        val connection = URL("$SERVER$path").openConnection() as HttpURLConnection
        if (body != null) {
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toByteArray()) }
        }
        check(connection.responseCode < 300) { "$path answered ${connection.responseCode}: ${connection.errorStream?.use { String(it.readBytes()) }}" }
        return connection.inputStream.use { String(it.readBytes()) }
    }

    private fun picture(name: String) {
        Thread.sleep(800) // What a test can find is not always drawn yet.
        device.takeScreenshot(File(pictures, "$name.png"))
    }

    private companion object {
        const val APP = "ing.deft.app"
        const val SERVER = "http://localhost:4010"
        const val OTHER_SITE = "http://localhost:4020"
        const val PERSON = "robin@example.org"
        const val PASSWORD = "made-up-pass-1"
    }
}
