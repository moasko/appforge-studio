import { loadMemory } from '../../services/memory'
import { GUIDES, GUIDE_IDS, designGuide } from '../guides'
import { str, type AgentTool } from './types'

export const guideTool: AgentTool = {
  risk: 'read',
  schema: {
    name: 'guide',
    description: `Charge un guide détaillé avant de travailler dans un domaine (une fois par conversation suffit) : ${GUIDE_IDS.map((id) => `${id} (${GUIDES[id].title})`).join(' ; ')}. Le guide design s'adapte au projet (nouvelle direction ou itération).`,
    input_schema: {
      type: 'object',
      properties: { topic: { type: 'string', enum: GUIDE_IDS } },
      required: ['topic']
    }
  },
  async run(input, ctx) {
    const topic = str(input.topic)
    const g = GUIDES[topic]
    if (!g) throw new Error(`Guide inconnu. Disponibles : ${GUIDE_IDS.join(', ')}`)
    if (topic === 'design') {
      const design = loadMemory(ctx.root)
        .filter((m) => m.category === 'design')
        .map((m) => `- ${m.text}`)
        .join('\n')
      return `# ${g.title}\n${designGuide({ root: ctx.root, designMemory: design || undefined })}`
    }
    return `# ${g.title}\n${g.body}`
  }
}
