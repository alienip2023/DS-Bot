import { readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ROOM_MAX_MEMBERS, ROOM_NAME_MAX } from '../src/host/constants.js'
import { normalize, unquote } from '../src/host/text.js'

const FORMAT = 'ds-bot-team'
const VERSION = 1
const MAX_BYTES = 1_048_576

function field(value, limit, label, required = true) {
  if (typeof value !== 'string' || value.length > limit || required && value.trim() === '') {
    throw new Error(`Invalid ${label}`)
  }
  return value.trim()
}

function parseTeam(text) {
  const doc = JSON.parse(text)
  if (doc?.format !== FORMAT || doc.version !== VERSION || !Array.isArray(doc.bots) || !Array.isArray(doc.groups)) {
    throw new Error('Expected a DS Bot team JSON file (version 1)')
  }
  const bots = new Map()
  for (const row of doc.bots) {
    const name = field(row?.name, 40, 'Bot name')
    const key = normalize(name)
    if (bots.has(key)) throw new Error('The team file has a duplicate Bot name')
    bots.set(key, { name, role: field(row.role ?? '', 24, 'Bot role', false) })
  }
  const groups = new Map()
  for (const row of doc.groups) {
    const name = unquote(field(row?.name, ROOM_NAME_MAX, 'group name')).replace(/\s+/g, ' ')
    const key = normalize(name)
    if (!key || groups.has(key)) throw new Error('The team file has an empty or duplicate group name')
    if (!Array.isArray(row.members) || row.members.length < 2 || row.members.length > ROOM_MAX_MEMBERS) {
      throw new Error('Invalid group membership count')
    }
    const members = row.members.map(name => normalize(field(name, 40, 'group member')))
    if (new Set(members).size !== members.length || members.some(member => !bots.has(member))) {
      throw new Error('Group members must be distinct Bots in the team file')
    }
    const admin = row.admin === undefined ? undefined : normalize(field(row.admin, 40, 'group admin'))
    if (admin !== undefined && !members.includes(admin)) throw new Error('The group admin must be a group member')
    groups.set(key, { name, members, admin })
  }
  return { bots, groups }
}

async function exportTeam(file, request) {
  const [{ bots }, { groups }] = await Promise.all([request('/v1/bots'), request('/v1/groups')])
  const names = new Map(bots.filter(bot => bot.private !== true).map(bot => [bot.id, bot.name]))
  const exportBots = bots.filter(bot => names.has(bot.id)).map(bot => ({ name: bot.name, role: bot.role ?? '' }))
  const exportGroups = []
  for (const group of groups) {
    if (group.members.length < 2 || group.members.some(member => !names.has(member.id))) continue
    const admin = names.get(group.adminId)
    exportGroups.push({
      name: group.name, members: group.members.map(member => names.get(member.id)),
      ...(admin === undefined ? {} : { admin }),
    })
  }
  const text = `${JSON.stringify({ format: FORMAT, version: VERSION, bots: exportBots, groups: exportGroups }, null, 2)}\n`
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('The team file exceeds 1 MiB')
  parseTeam(text)
  await writeFile(file, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  return { file, bots: exportBots.length, groups: exportGroups.length, skippedGroups: groups.length - exportGroups.length }
}

async function importTeam(file, request, apply) {
  const info = await stat(file)
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error('Expected a team file of at most 1 MiB')
  const text = await readFile(file, 'utf8')
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('The team file exceeds 1 MiB')
  const team = parseTeam(text)
  const [{ bots }, { groups }] = await Promise.all([request('/v1/bots'), request('/v1/groups')])
  const botIds = new Map()
  for (const bot of bots) {
    const key = normalize(bot.name)
    if (team.bots.has(key) && (bot.private === true || botIds.has(key))) {
      throw new Error('A team Bot name conflicts with a private or ambiguous destination Bot')
    }
    botIds.set(key, bot.id)
  }
  const groupNames = new Set(groups.map(group => normalize(group.name)))
  const result = {
    mode: apply ? 'apply' : 'preview',
    bots: [...team.bots].map(([key, bot]) => ({ name: bot.name, action: botIds.has(key) ? 'keep' : 'create' })),
    groups: [...team.groups].map(([key, group]) => ({ name: group.name, action: groupNames.has(key) ? 'keep' : 'create' })),
  }
  if (!apply) return result
  for (const [key, bot] of team.bots) {
    if (botIds.has(key)) continue
    const created = await request('/v1/bots', 'POST', bot)
    botIds.set(key, created.id)
  }
  for (const [key, group] of team.groups) {
    if (groupNames.has(key)) continue
    await request('/v1/groups', 'POST', {
      name: group.name,
      members: group.members.map(member => botIds.get(member)),
      ...(group.admin === undefined ? {} : { admin: botIds.get(group.admin) }),
    })
  }
  return result
}

export function runTeamCommand({ action, file, request, apply }) {
  return action === 'export' ? exportTeam(resolve(file), request) : importTeam(resolve(file), request, apply)
}
