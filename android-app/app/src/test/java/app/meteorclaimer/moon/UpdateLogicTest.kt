package app.meteorclaimer.moon

import app.meteorclaimer.moon.update.ReleaseInfo
import app.meteorclaimer.moon.update.UpdateLogic
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Synthetic GitHub release feeds only: no real repository, account or file data. */
class UpdateLogicTest {
    private val sha = "ab".repeat(32)
    private val base = "https://github.com/example-owner/example-repo/releases/download"

    private fun asset(name: String, url: String = "$base/v0/$name", state: String = "uploaded", digest: String? = "sha256:$sha", size: Long = 6_000_000) =
        JSONObject().apply {
            put("name", name)
            put("state", state)
            put("size", size)
            put("browser_download_url", url)
            put("digest", digest ?: JSONObject.NULL)
        }

    private fun release(tag: String, vararg assets: JSONObject, draft: Boolean = false, prerelease: Boolean = false, name: Any = "Eclipse $tag", body: Any = "Notes for $tag") =
        JSONObject().apply {
            put("tag_name", tag)
            put("name", name)
            put("body", body)
            put("draft", draft)
            put("prerelease", prerelease)
            put("html_url", "https://github.com/example-owner/example-repo/releases/tag/$tag")
            put("published_at", "2026-11-30T12:00:00Z")
            put("assets", JSONArray(assets.toList()))
        }

    @Test
    fun parsesVersionsFromTagsAndNames() {
        assertArrayEquals(intArrayOf(2, 1, 0), UpdateLogic.parseVersion("v2.1.0"))
        assertArrayEquals(intArrayOf(2, 1, 0), UpdateLogic.parseVersion("Eclipse 2.1"))
        assertArrayEquals(intArrayOf(2, 0, 9), UpdateLogic.parseVersion("2.0.9-test"))
        assertEquals("10.4.0", UpdateLogic.normalizedVersion("release-10.4"))
        assertNull(UpdateLogic.parseVersion(""))
        assertNull(UpdateLogic.parseVersion("latest"))
        assertNull(UpdateLogic.parseVersion(null))
    }

    @Test
    fun comparesVersionsNumerically() {
        assertTrue(UpdateLogic.compareVersions("2.10.0", "2.9.9") > 0)
        assertEquals(0, UpdateLogic.compareVersions("2.1", "v2.1.0"))
        assertTrue(UpdateLogic.compareVersions("garbage", "0.0.1") < 0)
        assertEquals(0, UpdateLogic.compareVersions(null, "nonsense"))

        assertTrue(UpdateLogic.isNewer("v2.2.0", "2.1.0"))
        assertFalse(UpdateLogic.isNewer("2.1.0", "2.1.0"))
        assertFalse(UpdateLogic.isNewer("2.0.9", "2.1.0"))
        assertFalse(UpdateLogic.isNewer("garbage", "2.1.0"))
    }

    @Test
    fun onlyTrustsHttpsGithubUrls() {
        assertTrue(UpdateLogic.isGithubHttpsUrl("$base/v2.3.0/Eclipse-v2.3.apk"))
        assertFalse(UpdateLogic.isGithubHttpsUrl("http://github.com/example-owner/example-repo/x.apk"))
        assertFalse(UpdateLogic.isGithubHttpsUrl("https://github.com.evil.example/x.apk"))
        assertFalse(UpdateLogic.isGithubHttpsUrl("https://github.com@evil.example/x.apk"))
        assertFalse(UpdateLogic.isGithubHttpsUrl("https://evil.example/https://github.com/x.apk"))
        assertFalse(UpdateLogic.isGithubHttpsUrl(null))
        assertFalse(UpdateLogic.isGithubHttpsUrl("https://github.com/" + "a".repeat(2100)))
    }

    @Test
    fun picksNewestStableReleaseThatShipsAnApk() {
        val feed = JSONArray()
            .put(release("v9.0.0", asset("Eclipse-v9.apk"), draft = true))
            .put(release("v8.0.0", asset("Eclipse-v8.apk"), prerelease = true))
            .put(release("v7.0.0", asset("source.zip")))
            .put(release("v6.0.0", asset("Eclipse-v6.apk", state = "starter")))
            .put(release("v5.0.0", asset("Eclipse-v5.apk", url = "https://downloads.example/Eclipse-v5.apk")))
            .put(release("miniapp-latest", asset("Eclipse-x.apk")))
            .put(release("v2.2.0", asset("Eclipse-v2.2.apk")))
            .put(release("v2.3.0", asset("Eclipse-v2.3.apk")))

        val latest = UpdateLogic.pickLatestRelease(feed.toString())
        assertNotNull(latest)
        assertEquals("2.3.0", latest!!.version)
        assertEquals("Eclipse-v2.3.apk", latest.apkName)
        assertEquals(sha, latest.apkSha256)

        assertNull(UpdateLogic.pickLatestRelease("[]"))
        assertNull(UpdateLogic.pickLatestRelease(JSONArray().put(release("v3.0.0", asset("notes.txt"))).toString()))
    }

    @Test
    fun readsReleaseDetails() {
        val r = release(
            "v2.4.0",
            asset("debug-symbols.apk", size = 1),
            asset("Eclipse-v2.4.apk", digest = "sha256:${sha.uppercase()}", size = 6_412_800),
            name = JSONObject.NULL,
            body = JSONObject.NULL,
        )
        val info = UpdateLogic.parseRelease(r)!!
        assertEquals("2.4.0", info.version)
        assertEquals("v2.4.0", info.tag)
        assertEquals("v2.4.0", info.title) // falls back to the tag when the name is null
        assertEquals("", info.notes)
        assertEquals("Eclipse-v2.4.apk", info.apkName) // prefers Eclipse*.apk over other APKs
        assertEquals(6_412_800L, info.apkSize)
        assertEquals(sha, info.apkSha256) // normalized to lowercase hex
        assertEquals(1_796_040_000_000L, info.publishedAtMs) // 2026-11-30T12:00:00Z

        val noDigest = UpdateLogic.parseRelease(release("v2.5.0", asset("Eclipse.apk", digest = null)))!!
        assertNull(noDigest.apkSha256)
        val badDigest = UpdateLogic.parseRelease(release("v2.5.0", asset("Eclipse.apk", digest = "md5:1234")))!!
        assertNull(badDigest.apkSha256)

        val long = UpdateLogic.parseRelease(release("v2.6.0", asset("Eclipse.apk"), body = "x".repeat(20_000)))!!
        assertEquals(UpdateLogic.MAX_NOTES_CHARS, long.notes.length)
    }

    @Test
    fun cachedReleaseRoundTripsAndIsRevalidated() {
        val info = UpdateLogic.parseRelease(release("v2.3.0", asset("Eclipse-v2.3.apk")))!!
        assertEquals(info, ReleaseInfo.fromJson(JSONObject(info.toJson().toString())))

        val tampered = info.toJson().put("apkUrl", "https://downloads.example/Eclipse.apk")
        assertNull(ReleaseInfo.fromJson(tampered))
        assertNull(ReleaseInfo.fromJson(info.toJson().put("version", "next")))
        assertNull(ReleaseInfo.fromJson(info.toJson().put("apkSha256", "not-a-hash"))!!.apkSha256)
    }
}
