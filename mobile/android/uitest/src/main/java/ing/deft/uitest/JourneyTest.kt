package ing.deft.uitest

import android.graphics.Rect
import android.os.Build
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
        connectTo("https://localhost:4443") // Its certificate is one nobody trusts.
        find(By.text("localhost:4443 has no secure connection, so Deft did not open it."))
        hideKeyboard()
        picture("02b-certificate-not-trusted")
    }

    @Test fun a02_signIn() {
        connectTo(SERVER)
        find(By.textContains("Sign in to your workspace"), 60)
        find(By.text("Change address"))
        content("License & source") // The last line of the page: what is not there now does not come any more.
        assertFalse("a phone app offers no way to sign up", device.hasObject(By.textContains("Sign up")))
        assertFalse(device.hasObject(By.textContains("have an account")))
        picture("03-sign-in")
        val page = find(By.clazz("android.webkit.WebView").pkg(APP)).visibleBounds
        assertEquals("the strip behind the clock is as the page", colourAt(page.width() / 3, page.top + 20), colourAt(page.width() / 3, page.top / 2))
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
        openCard()
        assertEquals("off at first", 0, devices())
        picture("05b-card-before")
        bring(By.text("Enable")).click()
        val state = waitForPage("a subscription") { subscription(it) != null }
        assertEquals("granted", state.getJSONObject("push").getString("permission"))
        content("Enabled")
        content("Android app")
        picture("05c-card-after")
        val device = seen().getJSONArray("devices").let { it.getJSONObject(it.length() - 1) }
        assertEquals("fcm", device.getString("platform"))
        assertTrue("the token's shape: ${device.getString("token")}", Regex("[A-Za-z0-9_-]{22}:APA91b[A-Za-z0-9_-]{134}").matches(device.getString("token")))
        assertEquals("Deft knows this phone", 1, devices())
    }

    @Test fun a04b_offAndOnAgainInTheCard() {
        val first = subscription(page())!!
        bring(By.text("Remove device")).click()
        waitForPage("no subscription") { it.optJSONObject("push")?.isNull("subscription") == true }
        waitFor("Deft to forget this phone") { (devices() == 0).takeIf { it } }
        bring(By.text("Enable"), Direction.UP).click()
        val second = subscription(waitForPage("a subscription") { subscription(it) != null })!!
        waitFor("Deft to know this phone") { (devices() == 1).takeIf { it } }
        assertNewKeys(first, second)
        content("Enabled")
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

    @Test fun a06_tapANotificationWithTheAppInTheBackground() {
        val space = say("The oven is ready")
        device.openNotification()
        find(By.text("Sam Example"))
        picture("08-notification")
        find(By.text("The oven is ready")).click()
        conversation(space, "The oven is ready")
        picture("09-after-the-tap")
    }

    @Test fun a06b_tapAMentionWithTheAppOpen() {
        val space = say("Is the rye ready?", mention = true)
        start()
        waitFor("the app in front") { (device.currentPackageName == APP).takeIf { it } }
        device.openNotification()
        find(By.text("Sam Example in #general"))
        picture("09b-mention")
        find(By.textContains("Is the rye ready?").pkg("com.android.systemui")).click()
        conversation(space, "Is the rye ready?")
        picture("09c-after-the-tap-on-a-mention")
    }

    @Test fun a07_tapANotificationFromAColdStart() {
        stop()
        val space = say("Order for Saturday")
        stop()
        device.openNotification()
        find(By.text("Order for Saturday")).click()
        conversation(space, "Order for Saturday")
        picture("10-after-a-cold-start")
        assertTrue("still signed in and subscribed", subscription(page()) != null)
    }

    @Test fun a08_aNotificationCannotLeaveTheServer() {
        device.pressHome()
        push("Robin Example", "Elsewhere", "$OTHER_SITE/elsewhere", "away")
        device.openNotification()
        find(By.text("Elsewhere")).click()
        waitForPage("the inbox instead") { it.getString("path").startsWith("/inbox") }
        assertEquals(APP, device.currentPackageName)
    }

    @Test fun a09_aMessageTheKeysDoNotFitIsNotShown() {
        device.pressHome()
        val sent = messages()
        push("Robin Example", "Not to be seen", "/", "damaged", damaged = true, wait = false)
        waitFor("the message at Google") { (messages() == sent + 1).takeIf { it } }
        // The next one is shown, so the phone was past the first.
        push("Robin Example", "To be seen", "/", "readable")
        val shown = shell("dumpsys notification --noredact")
        assertFalse(shown.contains("Not to be seen"))
        assertFalse("nor that there was one", shown.contains("Open Deft to review."))
        device.openNotification()
        find(By.text("To be seen"))
        picture("11-only-what-the-keys-fit")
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
        Thread.sleep(4000)
        picture("14d-print-panel")
        assertEquals("the page waits for the panel", listOf("beforeprint"), printed())
        backToThePage("Test print")
        waitFor("afterprint") { (printed() == listOf("beforeprint", "afterprint")).takeIf { it } }
    }

    @Test fun a12da_printOneItem() {
        start()
        val before = printed().size
        find(By.text("Test print item")).click()
        waitFor("the print panel") { device.findObject(By.pkg("com.android.printspooler")) }
        Thread.sleep(4000)
        picture("14d-print-one-item")
        assertEquals("the page waits for the panel", before + 1, printed().size)
        backToThePage("Test print item")
        waitFor("afterprint") { (printed().size == before + 2).takeIf { it } }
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

    @Test fun a12i_theWebViewsProcessEndsBehindAnotherApp() {
        start()
        openPage("/settings/profile")
        openPage("/inbox")
        device.pressHome()
        waitForPage("a page that knows it is not seen") { it.getString("seen") == "hidden" }
        val loaded = page().getDouble("loaded")
        val loads = loads()
        endPageProcess()
        Thread.sleep(5000)
        assertEquals("no page has loaded behind another app", loads, loads())
        val back = System.currentTimeMillis()
        start()
        val state = waitForPage("the page again") { it.getDouble("loaded") != loaded }
        assertTrue("it began to load only in front: ${state.getDouble("loaded")}, $back", state.getDouble("loaded") >= back)
        assertTrue(state.getString("path"), state.getString("path").startsWith("/inbox"))
        Thread.sleep(3000)
        assertEquals("it loaded once", loads + 1, loads())
    }

    @Test fun a12j_theWebViewsProcessEndsAgainAndAgain() {
        start()
        Thread.sleep(10_000) // The last step's end counts no more.
        repeat(3) { endPageProcess() }
        find(By.text("Deft can’t be reached"))
        picture("14j-ended-again-and-again")
        val loaded = page().getDouble("loaded")
        find(By.text("Try again")).click()
        waitForPage("the page it was on") { it.getDouble("loaded") != loaded && it.getString("path").startsWith("/inbox") }
        // The page runs a moment before it is drawn.
        waitFor("the page instead of the message") { device.hasObject(By.text("Deft can’t be reached")).not().takeIf { it } }
    }

    @Test fun a13_signOut() {
        say("Shown before signing out")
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
        assertEquals("Deft has forgotten this phone", 0, devices())
        val sent = messages()
        say("Sent after signing out", wait = false)
        Thread.sleep(16_000) // Deft waits 10 seconds before it sends a message to a phone.
        assertEquals("Deft sent nothing", sent, messages())
        assertFalse("nothing arrives any more", device.hasObject(By.textContains("Sent after signing out")))
        // One that was on its way already must not show either.
        push("Robin Example", "On its way while signing out", "/", "after", wait = false)
        waitFor("the late message at Google") { (messages() == sent + 1).takeIf { it } }
        Thread.sleep(2500)
        device.openNotification()
        Thread.sleep(1500)
        assertFalse("nothing arrives any more", device.hasObject(By.text("On its way while signing out")))
        assertFalse(device.hasObject(By.text("Open Deft to review.")))
        device.pressHome()
    }

    @Test fun a14_onAgainAfterSigningIn() {
        start()
        find(By.textContains("Sign in to your workspace"), 30)
        val fields = device.wait(Until.findObjects(By.clazz("android.widget.EditText")), 10_000)
        type(fields[0], PERSON)
        type(device.findObjects(By.clazz("android.widget.EditText"))[1], PASSWORD)
        device.pressEnter()
        waitForPage("dashboard") { it.getString("path").startsWith("/dashboard") }
        hideKeyboard()
        val first = seen().getJSONArray("subscriptions").let { it.getJSONObject(it.length() - 1) }
        openCard()
        bring(By.text("Enable")).click()
        assertNewKeys(first, subscription(waitForPage("a subscription") { subscription(it) != null })!!)
        waitFor("Deft to know this phone") { (devices() == 1).takeIf { it } }
        say("Back at the counter")
        device.openNotification()
        find(By.text("Back at the counter"))
        picture("15b-notification-after-signing-in-again")
        device.pressHome()
    }

    @Test fun a14b_deftSendsNothingMoreToAnEndedPhoneUntilItIsOpened() {
        assertEquals(1, devices())
        helper("/__test/gone", "{}")
        say("To a phone that is gone", wait = false)
        waitFor("Deft to give up this phone", 60) { (devices() == 0).takeIf { it } }
        // The person never turned notifications off, so the next start brings them back without a question.
        start()
        openPage("/dashboard")
        waitFor("Deft to know this phone again", 30) { (devices() == 1).takeIf { it } }
        openCard()
        content("Android app")
        assertFalse(device.hasObject(By.text("Enable")))
        picture("15c-card-after-the-phone-is-back")
        say("To a phone that is back")
        device.openNotification()
        find(By.text("To a phone that is back"))
        device.pressHome()
    }

    @Test fun a14c_aNewAddressClearsAll() {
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

    /**
     * The colleague writes, and Deft tells this phone: directly, or in the channel with a mention. The app is put in the
     * background first, because Deft sends nothing to a phone whose page shows the message itself. Gives the room.
     */
    private fun say(text: String, mention: Boolean = false, wait: Boolean = true): String {
        device.pressHome()
        // A page that has ended reports no more; the last it said may be that it was seen.
        if (shell("pidof $APP").isNotBlank()) waitForPage("a page that knows it is not seen") { it.getString("seen") == "hidden" }
        Thread.sleep(1500)
        val answer = helper("/__test/say", JSONObject().put("text", text).put("mention", mention).toString())
        if (wait) waitFor("the notification; relay: ${seen().getJSONArray("relay")}", 60) { shell("dumpsys notification --noredact").contains(text).takeIf { it } }
        return JSONObject(answer).getString("space")
    }

    private fun conversation(space: String, text: String) {
        waitForPage("the conversation") { it.getString("path").startsWith("/chat?") && space in it.getString("path") }
        content(text)
    }

    /** How many messages Google got from the relay. */
    private fun messages() = seen().getJSONArray("messages").length()

    /** How many times a page began to load, as the pages themselves say. */
    private fun loads() = seen().getJSONArray("loads").length()

    /** How many devices Deft itself knows for this person. */
    private fun devices() = JSONObject(helper("/__test/account", null)).getJSONArray("devices").length()

    private fun subscription(page: JSONObject): JSONObject? = page.optJSONObject("push")?.optJSONObject("subscription")

    private fun printed(): List<String> = page().getJSONArray("printed").let { all -> List(all.length()) { all.getString(it) } }

    private fun assertNewKeys(first: JSONObject, second: JSONObject) {
        assertNotEquals(first.getString("endpoint"), second.getString("endpoint"))
        for (key in listOf("p256dh", "auth")) assertNotEquals(first.getJSONObject("keys").getString(key), second.getJSONObject("keys").getString(key))
    }

    /** The web app's own card for notifications, in the person's settings. */
    private fun openCard() {
        openPage("/settings/profile")
        content("Shape how teammates understand")
        named("Availability & notifications").click()
        val heading = By.text("Phone notifications")
        bring(heading)
        repeat(3) { if (find(heading).visibleBounds.top > device.displayHeight * 2 / 5) scroll(Direction.DOWN) }
        Thread.sleep(500)
    }

    /** Scrolls the page until the whole of something can be seen and touched. */
    private fun bring(what: BySelector, way: Direction = Direction.DOWN): UiObject2 = waitFor("$what within reach") {
        val page = device.findObject(By.clazz("android.webkit.WebView").pkg(APP))?.visibleBounds
        val found = device.findObject(what)
        val bounds = found?.visibleBounds
        if (page != null && bounds != null && bounds.height() > 10 && bounds.top > page.top + 150 && bounds.bottom < page.bottom - 40) return@waitFor found
        scroll(way)
        null
    }

    private fun scroll(way: Direction) {
        val (middle, from, step) = Triple(device.displayWidth / 2, device.displayHeight / 2, device.displayHeight / 5)
        device.swipe(middle, from, middle, if (way == Direction.DOWN) from - step else from + step, 30)
        Thread.sleep(500)
    }

    private fun backToThePage(label: String) = waitFor("the page again") {
        device.pressBack()
        device.wait(Until.findObject(By.text(label).pkg(APP)), 2000)
    }

    private fun colourAt(x: Int, y: Int): Int = InstrumentationRegistry.getInstrumentation().uiAutomation.takeScreenshot()
        .copy(android.graphics.Bitmap.Config.ARGB_8888, false).getPixel(x, y)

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

    /**
     * The page's own words, not the logo it shows while it loads. The web view can leave what it tells of a page as it
     * was while that loaded, for good, when the phone is slow; the page itself says what it shows as well.
     */
    private fun content(text: String) {
        waitFor("the words $text") {
            val words = seen().optJSONObject("page")?.optString("words") ?: ""
            val there = text in words || device.hasObject(By.textContains(text).pkg(APP)) || device.hasObject(By.descContains(text).pkg(APP))
            (there && "Loading…" !in words).takeIf { it }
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

    /** Every web view on the phone has a process of the same name; the phone knows which one serves this app. */
    /**
     * Each record names its service in its first line. After the last record the list goes on, for one with the services
     * that are to start again, so a word further down may belong to another app. The process must have the right name too.
     */
    private fun pageProcess(): String? = shell("dumpsys activity services").split("* ServiceRecord{")
        .filter { record -> record.lineSequence().first().let { "SandboxedProcessService" in it && APP in it } }
        .firstNotNullOfOrNull { Regex("""\bapp=ProcessRecord\{\S+ (\d+):""").find(it)?.groupValues?.get(1) }
        ?.takeIf { "sandboxed_process" in shell("ps -o NAME -p $it") }

    private val ended = mutableSetOf<String>()

    /** The phone may still name a process that was just ended: that one is not the next page's. */
    private fun endPageProcess() {
        val process = try {
            waitFor("the page's process") { pageProcess()?.takeIf { it !in ended } }
        } catch (error: AssertionError) {
            throw AssertionError("${error.message?.take(60)}: ${shell("dumpsys activity services").lines().filter { "Sandboxed" in it }.joinToString("|") { it.trim() }.take(1500)}")
        }
        shell("kill -9 $process")
        ended += process
        waitFor("its end") { (pageProcess() != process).takeIf { it } }
    }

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

    private fun find(what: BySelector, seconds: Long = 15): UiObject2 {
        val end = System.currentTimeMillis() + seconds * 1000
        do {
            forgetTheLastLook()
            device.findObject(what)?.let { return it }
            Thread.sleep(300)
        } while (System.currentTimeMillis() < end)
        throw AssertionError("not on the screen: $what; page: ${runCatching { page() }.getOrNull()}")
    }

    /** The phone keeps a copy of what was on the screen for whoever asks again; a missed change would stay missed. */
    private fun forgetTheLastLook() {
        if (Build.VERSION.SDK_INT >= 34) InstrumentationRegistry.getInstrumentation().uiAutomation.clearCache()
    }

    private fun <T : Any> waitFor(what: String, seconds: Int = 30, look: () -> T?): T {
        val end = System.currentTimeMillis() + seconds * 1000
        while (System.currentTimeMillis() < end) {
            forgetTheLastLook()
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
        waitFor("the notification") { shell("dumpsys notification --noredact").contains(body).takeIf { it } }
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
