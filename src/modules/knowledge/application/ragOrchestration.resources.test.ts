import { createExecutionResources } from '@/modules/tasks'
import type { RetrievalSource } from '@/types/contextContracts'
import type { Settings } from '@/types/settingsContracts'
import { runAgenticRag } from './ragOrchestration'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flushWork = () => new Promise<void>(resolve => setImmediate(resolve))

async function startRetrieval() {
  const resources = createExecutionResources()
  const controller = new AbortController()
  const started = deferred<void>()
  const reads: Array<ReturnType<typeof deferred<RetrievalSource[]>> & { query: string }> = []
  const settled = jest.fn()
  const run = resources.runLocal(controller.signal, () => runAgenticRag({
    query: 'Compare local notes and explain their relationships.',
    settings: { language: 'en', ragProfile: 'balanced', ragQueryRewriteEnabled: true } as Settings,
    signal: controller.signal,
    retrieveKnowledge: query => {
      const read = { ...deferred<RetrievalSource[]>(), query }
      reads.push(read)
      if (reads.length === 2) started.resolve()
      return read.promise
    },
  }))
  void run.then(settled, settled)
  await started.promise
  const nextWork = jest.fn(async () => undefined)
  const next = resources.runLocal(new AbortController().signal, nextWork)
  const cleanup = async () => {
    reads.forEach(read => read.resolve([]))
    await Promise.allSettled([run, next])
  }
  return { controller, reads, settled, run, nextWork, next, cleanup }
}

it.each(['cancellation', 'failure'] as const)(
  'retains the local permit until every started query settles after %s',
  async mode => {
    const f = await startRetrieval()
    const firstFailure = new Error('Last query failed first')
    const lastRead = f.reads[f.reads.length - 1]
    try {
      if (mode === 'cancellation') {
        f.controller.abort()
        lastRead.resolve([])
      } else {
        lastRead.reject(firstFailure)
      }
      await flushWork()
      expect(f.settled).not.toHaveBeenCalled()
      expect(f.nextWork).not.toHaveBeenCalled()

      f.reads.slice(1, -1).forEach(read => read.resolve([]))
      await flushWork()
      expect(f.settled).not.toHaveBeenCalled()
      expect(f.nextWork).not.toHaveBeenCalled()

      if (mode === 'cancellation') {
        f.reads[0].resolve([])
        await expect(f.run).rejects.toMatchObject({ name: 'AbortError' })
      } else {
        f.reads[0].reject(new Error('First query failed later'))
        await expect(f.run).rejects.toBe(firstFailure)
      }
      await f.next
      expect(f.nextWork).toHaveBeenCalledTimes(1)
    } finally {
      await f.cleanup()
    }
  },
)

it('aggregates successful queries in request order despite reversed completion', async () => {
  const f = await startRetrieval()
  const shared: RetrievalSource = {
    id: 'shared-note', type: 'knowledge', title: 'Local notes',
    content: 'Local notes record the island ferry schedule.', score: 1,
  }
  const rewritten: RetrievalSource = {
    id: 'rewritten-note', type: 'knowledge', title: 'Related notes',
    content: 'Related notes describe the station transfer.', score: 1,
  }
  try {
    const lastRead = f.reads[f.reads.length - 1]
    lastRead.resolve([shared, rewritten])
    f.reads.slice(1, -1).reverse().forEach(read => read.resolve([]))
    await flushWork()
    expect(f.settled).not.toHaveBeenCalled()
    expect(f.nextWork).not.toHaveBeenCalled()

    f.reads[0].resolve([shared])
    const result = await f.run
    expect(result.sources).toHaveLength(2)
    expect(result.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: shared.id, queryVariant: f.reads[0].query }),
      expect.objectContaining({ id: rewritten.id, queryVariant: lastRead.query }),
    ]))
    expect(result.retrievalStats).toMatchObject({ queryVariants: f.reads.length, knowledgeCandidates: 2 })
    await f.next
    expect(f.nextWork).toHaveBeenCalledTimes(1)
  } finally {
    await f.cleanup()
  }
})
