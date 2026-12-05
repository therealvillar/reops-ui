export const pipelineStages = ['Working', 'Contracted', 'Pending', 'Closed', 'Dead'] as const
export type PipelineStage = typeof pipelineStages[number]
export const taskTypes = ['Not Attempted', 'Attempted', 'Contacted', 'DO NOT CALL', 'Follow Up', 'Negotiating', 'Signed', 'Hibernate', 'Active', 'Dead'] as const
export type TaskType = typeof taskTypes[number]
export const stageColors: Record<PipelineStage, string> = {
  Working: '#80ffea', Contracted: '#9580ff', Pending: '#ffca80', Closed: '#8aff80', Dead: '#ff9580',
}
export const isPipelineStage = (value: unknown): value is PipelineStage => pipelineStages.some(stage => stage === value)
export const isTaskType = (value: unknown): value is TaskType => taskTypes.some(type => type === value)
