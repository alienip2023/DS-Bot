import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { isActiveTask, SidebarTaskPill, taskCountsOf, tasksForChat } from '../../../../ds-bot/src/client/bot-task-summary.js'

const loadTaskIsland = createChunkLoader(
  () => import('../../../../ds-bot/src/client/bot-tasks.js'),
  /\/bot-tasks(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyTaskIslandPod = createRetryableLazy(loadTaskIsland, mod => mod.TaskIslandPod)

export function TaskIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyTaskIslandPod, props))
}
