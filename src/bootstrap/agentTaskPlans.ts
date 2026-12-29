import * as Crypto from 'expo-crypto'
import { createAgentTaskPlans, decodeAgentTaskPlans } from '@/modules/tasks'
import { deleteApplicationDataRecord, readApplicationDataRecord, writeApplicationDataRecord } from './applicationDataRecords'

const locks = globalThis.navigator?.locks

export const agentTaskPlans = createAgentTaskPlans({
  now: () => Date.now(),
  createId: () => Crypto.randomUUID(),
  read: () => readApplicationDataRecord('AGENT_TASK_PLANS', decodeAgentTaskPlans),
  write: items => writeApplicationDataRecord('AGENT_TASK_PLANS', items),
  remove: () => deleteApplicationDataRecord('AGENT_TASK_PLANS'),
  ...(locks ? {
    runExclusive: <T,>(work: () => Promise<T>) => locks.request('islemind:agent-task-plans', { mode: 'exclusive' }, work),
  } : {}),
})
