import type { ModelOption } from '@trident/protocol'
import type { AgentRow } from './api.js'

/** Model choices saved for the selected agents in a compare. */
export type CompareModels = Record<string, string>

/** Add the default-model choice only when an agent has published model options. */
export const compareModelOptions = (agent: Pick<AgentRow, 'models'>): ModelOption[] => (
  agent.models === null || agent.models.length === 0
    ? []
    : [{ value: '', name: '默认模型' }, ...agent.models]
)

/** Build the optional model map sent with a compare, omitting default selections. */
export const selectedCompareModels = (
  agentIds: Iterable<string>,
  selections: Readonly<CompareModels>,
): CompareModels | undefined => {
  const models: CompareModels = {}
  for (const agentId of agentIds) {
    const model = selections[agentId]
    if (model !== undefined && model !== '') models[agentId] = model
  }
  return Object.keys(models).length === 0 ? undefined : models
}
