package com.islemind.stage9

import java.lang.ref.WeakReference

/** Only used by the isolated Android qualification bridge. */
internal class Stage9ProcessSampler(
  private val uptimeMs: () -> Long,
  private val pssKiB: () -> Long,
  private val post: (Runnable, Long) -> Boolean,
  private val remove: (Runnable) -> Unit,
) {
  companion object {
    const val INTERVAL_MS = 100L
    private const val TIMEOUT_MS = 30_000L
  }

  data class Point(val atMs: Long, val bytes: Long)
  private var active: Attempt? = null

  private inner class Attempt(val key: String, owner: Any, val start: Long) : Runnable {
    val window = WeakReference(owner)
    val points = mutableListOf<Point>()

    override fun run() {
      synchronized(this@Stage9ProcessSampler) { if (active !== this) return }
      // Never hold the UI-visible lock across a potentially slow PSS read.
      val kib = try { pssKiB() } catch (_: RuntimeException) { 0L }
      val at = uptimeMs()
      synchronized(this@Stage9ProcessSampler) {
        if (active !== this) return
        if (kib <= 0 || kib > Long.MAX_VALUE / 1024 || at - start !in 0 until TIMEOUT_MS || window.get() == null) {
          active = null
          return
        }
        points.add(Point(at, kib * 1024))
        if (!post(this, INTERVAL_MS)) active = null
      }
    }
  }

  @Synchronized fun start(key: String, window: Any): Long? {
    if (active != null) return null
    val attempt = Attempt(key, window, uptimeMs())
    active = attempt
    if (post(attempt, 0L)) return attempt.start
    active = null
    return null
  }

  // A provisional React commit can be replaced while awaiting its two frames.
  // Reading must not stop the next commit of the same attempt from sampling.
  @Synchronized fun snapshot(key: String, window: Any, end: Long): List<Point>? {
    val attempt = active ?: return null
    if (attempt.key != key || attempt.window.get() !== window || end - attempt.start !in 0 until TIMEOUT_MS) return null
    return attempt.points.filter { it.atMs <= end }.takeIf { it.isNotEmpty() }
  }

  @Synchronized fun stop(key: String? = null) {
    val attempt = active ?: return
    if (key != null && key != attempt.key) return
    active = null
    remove(attempt)
  }
}
