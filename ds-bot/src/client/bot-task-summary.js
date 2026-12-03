import { createElement as h } from 'react'
import { t } from './i18n.js'

export const ACTIVE_TASK_STATUSES = new Set(['running', 'waiting_work', 'waiting_approval'])

export const isActiveTask = task => task !== undefined && task !== null && ACTIVE_TASK_STATUSES.has(task.status)

const taskSort = (a, b) => {
  const aRank = a.status === 'waiting_approval' ? 0 : isActiveTask(a) ? 1 : 2
  const bRank = b.status === 'waiting_approval' ? 0 : isActiveTask(b) ? 1 : 2
  if (aRank !== bRank) return aRank - bRank
  return (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0)
}

// Background tasks scoped to one conversation:
// - Bot DM: `bot.tasks` without a `roomId`
// - Group chat: all members' tasks whose `roomId === room.id`
export function tasksForChat({ bot, room, roster }) {
  if (room !== undefined) {
    const out = []
    for (const memberId of room.members ?? []) {
      const member = roster?.byId?.[memberId]
      if (!member) continue
      for (const task of member.tasks ?? []) {
        if (task?.roomId === room.id) out.push({ ...task, bot: member, botId: member.id })
      }
    }
    return out.sort(taskSort)
  }
  if (bot !== undefined) {
    return (bot.tasks ?? [])
      .filter(task => task && !task.roomId)
      .map(task => ({ ...task, bot, botId: bot.id }))
      .sort(taskSort)
  }
  return []
}

// Sidebar counts for a Bot DM or a Group chat.
export function taskCountsOf({ bot, room, roster }) {
  const list = tasksForChat({ bot, room, roster })
  let active = 0
  let waitingApproval = 0
  for (const task of list) {
    if (!isActiveTask(task)) continue
    active += 1
    if (task.status === 'waiting_approval') waitingApproval += 1
  }
  return { active, waitingApproval, total: list.length }
}

// Sidebar count pill (Scheme A): calm count badge next to Bot/Room name.
export function SidebarTaskPill({ active, waitingApproval, onClick }) {
  if (!active || active <= 0) return null
  const label = waitingApproval > 0
    ? t('{count} background tasks · {waiting} needs approval', { count: active, waiting: waitingApproval })
    : t('{count} background tasks running', { count: active })
  return h('span', {
    className: 'bt-task-pill',
    'data-approval': waitingApproval > 0 || undefined,
    title: label,
    'aria-label': label,
    onClick: onClick ? (event) => { event.stopPropagation(); onClick() } : undefined,
  },
  h('span', { className: 'bt-task-pill-dot', 'aria-hidden': true }),
  h('span', { className: 'bt-task-pill-n' }, active))
}
