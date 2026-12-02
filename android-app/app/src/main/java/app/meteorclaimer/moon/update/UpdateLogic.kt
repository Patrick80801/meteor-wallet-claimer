package app.meteorclaimer.moon.update

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

/** One published Eclipse release that ships an installable APK, as read from GitHub's releases API. */
data class ReleaseInfo(
    /** Normalized "major.minor.patch", e.g. "2.3.0". */
    val version: String,
    val tag: String,
    val title: String,
    /** Release notes (Markdown), capped in length. */
    val notes: String,
    /** https://github.com/... release page, or "" when GitHub sent something else. */
    val pageUrl: String,
    val publishedAtMs: Long,
    val apkName: String,
    /** https://github.com/.../releases/download/... */
    val apkUrl: String,
    val apkSize: Long,
    /** Lowercase hex SHA-256 that GitHub computed for the asset, when it provides one. */
    val apkSha256: String?,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("version", version)
        put("tag", tag)
        put("title", title)
        put("notes", notes)
        put("pageUrl", pageUrl)
        put("publishedAtMs", publishedAtMs)
        put("apkName", apkName)
        put("apkUrl", apkUrl)
        put("apkSize", apkSize)
        put("apkSha256", apkSha256 ?: "")
    }

    companion object {
        /** Restores a cached release; returns null for anything that no longer passes validation. */
        fun fromJson(o: JSONObject): ReleaseInfo? {
            val version = UpdateLogic.normalizedVersion(o.optString("version")) ?: return null
            val apkUrl = o.optString("apkUrl")
            if (!UpdateLogic.isGithubHttpsUrl(apkUrl)) return null
            val sha = o.optString("apkSha256").takeIf { UpdateLogic.isSha256Hex(it) }
            return ReleaseInfo(
                version = version,
                tag = o.optString("tag"),
                title = o.optString("title"),
                notes = o.optString("notes").take(UpdateLogic.MAX_NOTES_CHARS),
                pageUrl = o.optString("pageUrl").takeIf { UpdateLogic.isGithubHttpsUrl(it) } ?: "",
                publishedAtMs = o.optLong("publishedAtMs", 0L),
                apkName = o.optString("apkName"),
                apkUrl = apkUrl,
                apkSize = o.optLong("apkSize", 0L).coerceAtLeast(0L),
                apkSha256 = sha,
            )
        }
    }
}

/**
 * Pure release-feed logic for the in-app updater: version math and picking the release to offer.
 * No Android APIs, so it runs in plain JVM unit tests.
 */
object UpdateLogic {
    const val MAX_NOTES_CHARS = 6000

    private val VERSION_RE = Regex("""(\d{1,6})\.(\d{1,6})(?:\.(\d{1,6}))?""")
    private val SHA256_RE = Regex("^[0-9a-f]{64}$")

    /** First "major.minor[.patch]" found in [raw] ("v2.1.0", "Eclipse 2.1", "2.0.9-test"), or null. */
    fun parseVersion(raw: String?): IntArray? {
        val m = VERSION_RE.find(raw ?: return null) ?: return null
        val major = m.groupValues[1].toIntOrNull() ?: return null
        val minor = m.groupValues[2].toIntOrNull() ?: return null
        val patch = m.groupValues[3].ifEmpty { "0" }.toIntOrNull() ?: return null
        return intArrayOf(major, minor, patch)
    }

    fun normalizedVersion(raw: String?): String? = parseVersion(raw)?.joinToString(".")

    /** Numeric comparison; anything unparseable sorts below every real version. */
    fun compareVersions(a: String?, b: String?): Int {
        val va = parseVersion(a)
        val vb = parseVersion(b)
        if (va == null || vb == null) return compareValues(va != null, vb != null)
        for (i in 0..2) {
            val c = va[i].compareTo(vb[i])
            if (c != 0) return c
        }
        return 0
    }

    fun isNewer(candidate: String?, installed: String?): Boolean =
        parseVersion(candidate) != null && compareVersions(candidate, installed) > 0

    fun isGithubHttpsUrl(url: String?): Boolean = url != null && url.startsWith("https://github.com/") && url.length < 2048

    fun isSha256Hex(s: String?): Boolean = s != null && SHA256_RE.matches(s)

    /**
     * Picks the highest-versioned stable release that ships an APK from GitHub's `GET /releases` array.
     * Drafts, pre-releases, releases without a version in their tag/name and releases without an
     * `.apk` asset are skipped, so other projects in the same repository can publish releases too.
     */
    fun pickLatestRelease(releasesJson: String): ReleaseInfo? {
        val arr = JSONArray(releasesJson)
        var best: ReleaseInfo? = null
        for (i in 0 until arr.length()) {
            val candidate = arr.optJSONObject(i)?.let(::parseRelease) ?: continue
            if (best == null || compareVersions(candidate.version, best.version) > 0) best = candidate
        }
        return best
    }

    fun parseRelease(r: JSONObject): ReleaseInfo? {
        if (r.optBoolean("draft", false) || r.optBoolean("prerelease", false)) return null
        val tag = r.str("tag_name")
        val version = normalizedVersion(tag) ?: normalizedVersion(r.str("name")) ?: return null
        val asset = pickApkAsset(r.optJSONArray("assets")) ?: return null
        val apkUrl = asset.str("browser_download_url")
        if (!isGithubHttpsUrl(apkUrl)) return null
        val digest = asset.str("digest").lowercase().removePrefix("sha256:").takeIf(::isSha256Hex)
        return ReleaseInfo(
            version = version,
            tag = tag,
            title = r.str("name").ifBlank { tag },
            notes = r.str("body").take(MAX_NOTES_CHARS),
            pageUrl = r.str("html_url").takeIf(::isGithubHttpsUrl) ?: "",
            publishedAtMs = parseIsoMs(r.str("published_at")),
            apkName = asset.str("name"),
            apkUrl = apkUrl,
            apkSize = asset.optLong("size", 0L).coerceAtLeast(0L),
            apkSha256 = digest,
        )
    }

    /** Prefers an uploaded asset named Eclipse*.apk, else the first uploaded .apk. */
    private fun pickApkAsset(assets: JSONArray?): JSONObject? {
        if (assets == null) return null
        var fallback: JSONObject? = null
        for (i in 0 until assets.length()) {
            val a = assets.optJSONObject(i) ?: continue
            val name = a.str("name")
            if (!name.endsWith(".apk", ignoreCase = true)) continue
            val state = a.str("state")
            if (state.isNotEmpty() && state != "uploaded") continue
            if (name.startsWith("eclipse", ignoreCase = true)) return a
            if (fallback == null) fallback = a
        }
        return fallback
    }

    private fun parseIsoMs(s: String): Long = runCatching { Instant.parse(s).toEpochMilli() }.getOrDefault(0L)

    /** optString that maps JSON null and missing keys to "" (org.json would return "null"). */
    private fun JSONObject.str(key: String): String = if (isNull(key)) "" else optString(key, "").trim()
}
