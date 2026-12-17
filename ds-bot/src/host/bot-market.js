import { loadBotTemplates, filterBotTemplates, marketEntry } from './bot-templates.js'

const badRequest = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })
const conflict = (message) => Object.assign(new Error(message), { code: 'bot/conflict' })

export function botMarketRoutes(rt) {
  return {
    'market-browse': {
      readOnly: true,
      handler: async ({ body = {} }) => {
        await rt.load()
        const query = typeof body.query === 'string' ? body.query : ''
        let templates = filterBotTemplates(loadBotTemplates(rt.dshHome), query)
        if (body.category) {
          const category = String(body.category).trim().toLowerCase()
          templates = templates.filter(template => String(template.category ?? '').trim().toLowerCase() === category)
        }
        return { templates: templates.map(marketEntry) }
      },
    },
    'market-install': {
      handler: async ({ body = {} }) => {
        await rt.load()
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (!id) throw badRequest('A template id is required.')
        const template = loadBotTemplates(rt.dshHome).find(item => item.id === id)
        if (!template) throw badRequest(`No template with id "${id}".`)

        const name = typeof body.name === 'string' ? body.name.trim() : String(template.name ?? '').trim()
        if (!name) throw badRequest(`Template "${id}" has no name.`)
        if (name.length > 80) throw badRequest('Bot name must be 80 characters or fewer.')
        if (rt.findBot(name)) throw conflict(`A Bot named "${name}" already exists.`)

        const bot = await rt.createBot({
          name,
          role: String(template.role ?? '').slice(0, 24),
          instructions: String(template.instructions ?? '').trim(),
          model: template.model ?? undefined,
        })
        return { bot }
      },
    },
  }
}
