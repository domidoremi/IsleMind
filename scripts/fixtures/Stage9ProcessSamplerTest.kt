// Appended to the real sampler by native-process-sampler-tests.js. No Android device or real memory reads.
fun main() {
  val window = Any()
  var now = 100L
  var acceptPosts = true
  var read: () -> Long = { now += 4; 3L }
  val queue = mutableListOf<Pair<Runnable, Long>>()
  val sampler = Stage9ProcessSampler({ now }, { read() }, { work, delay ->
    if (acceptPosts) queue.add(work to delay)
    acceptPosts
  }, { work -> queue.removeAll { it.first === work } })
  fun next(): Runnable {
    val (work, delay) = queue.single()
    queue.clear()
    now += delay
    return work
  }

  check(sampler.start("one", window) == 100L)
  check(sampler.start("other", window) == null)
  check(sampler.snapshot("one", window, 100L) == null)
  next().run()
  val first = listOf(Stage9ProcessSampler.Point(104L, 3072L))
  check(sampler.snapshot("one", window, 103L) == null)
  check(sampler.snapshot("one", window, 104L) == first)
  check(sampler.snapshot("one", Any(), 104L) == null)
  check(sampler.snapshot("other", window, 104L) == null)
  next().run()
  check(sampler.snapshot("one", window, 207L) == first)
  check(sampler.snapshot("one", window, 208L) == first + Stage9ProcessSampler.Point(208L, 3072L))

  // Simulate the bridge cancelling and replacing an attempt during a blocked worker read.
  val entered = java.util.concurrent.CountDownLatch(1)
  val release = java.util.concurrent.CountDownLatch(1)
  read = { entered.countDown(); check(release.await(5, java.util.concurrent.TimeUnit.SECONDS)); 9L }
  val task = java.util.concurrent.FutureTask(next(), Unit)
  Thread(task).start()
  check(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
  sampler.stop("one")
  check(sampler.start("two", window) == now)
  release.countDown()
  task.get(5, java.util.concurrent.TimeUnit.SECONDS)
  check(sampler.snapshot("two", window, now) == null)
  sampler.stop("one")
  read = { 1L }
  next().run()
  check(sampler.snapshot("two", window, now) == listOf(Stage9ProcessSampler.Point(now, 1024L)))
  sampler.stop()
  check(queue.isEmpty() && sampler.snapshot("two", window, now) == null)

  for (badRead in listOf<() -> Long>({ 0L }, { Long.MAX_VALUE }, { error("PSS unavailable") }, { now += 30_000; 1L })) {
    read = badRead
    check(sampler.start("bad", window) == now)
    next().run()
    check(queue.isEmpty() && sampler.snapshot("bad", window, now) == null)
  }
  acceptPosts = false
  check(sampler.start("failed", window) == null && queue.isEmpty())
  acceptPosts = true
  check(sampler.start("retry", window) == now)
  now += 30_000
  check(sampler.snapshot("retry", window, now) == null)
  sampler.stop()
  check(queue.isEmpty())
}
