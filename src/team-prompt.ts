/** Dispatcher coordination instructions resolved against the current Agent and admitted tools (D36).
 * @module dsh-acp-resume/team-prompt
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'

/** Cross-role dispatch guidance shared by all configured tool prefixes. */
export const TEAM_INSTRUCTIONS = "When coordinating named roles, relay any result that changes another role's next action. "
  + 'Include the source role, the finding, and what the recipient needs to do. Send a self-contained summary.'

/** Register on the optional prompt fiber inside the host tools scope. */
export function registerTeamPrompt(ctx: Context, teamName: string): void {
  ctx.systemPrompt.section({
    name: 'acp-resume:team',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1,
    text: ({ agent, scope, toolSet }) => {
      if (!agent || ctx.agentPresets.composedPreset(agent.ctx) !== 'acp-dispatcher') return ''
      return ctx.tools.get(teamName, scope, toolSet) ? TEAM_INSTRUCTIONS : ''
    },
  })
}

/** Unified AD agent catalog guidance for normal chat presets. */
export const AGENT_CATALOG_INSTRUCTIONS = '智能体与能力目录以 AD 为唯一权威来源，不要依赖本地 YAML。需要专家协作前先调用 agent_discover 查看专家、工作项与支持模式：'
  + '对话中与单个专家协作默认优先用 agent_chat（ACP 直连，同步返回专家结论，可复用返回的 chat_id 续聊）；'
  + '仅当用户明确要求正式运行/审批/产物账本，或任务需要长时间后台运行、重试恢复、跨会话续跑时，才用 agent_delegate（自动登记并进入 Temporal，返回 run_id）；'
  + '多专家编排用 agent_plan（dsh.plan/v1，可先用 agent_plan action=discover/preview）；'
  + '目录 supported_modes 不含 chat 的专家（如未开放直聊的托管专家）再使用 agent_delegate。'
  + '通用任务 general_v1 接收自然语言。编排时将 request 绑定 $input.request（message_ref.v1），可把 upstream 绑定到已声明依赖的上游节点.output。正文在 content 中，不能代替专业工作或审批结果。'
  + '通过 agent_delegate 或 agent_plan register 发起长期任务时，生成一个贴合本次任务内容的简短中文标题（≤20字，由模型生成）通过 title 参数传入（放在登记请求的兄弟字段，不要写进 plan 对象）。'
  + '已发布固定流程用 agent_workflow；查询运行状态用 agent_status。'
  + 'messageId 与 taskIndex 由插件自动绑定当前消息，不要自行填写或把会话 ID 当 messageId。'
  + '不要绕过上述入口直接调用旧 acp_chat_* 工具派发任务；agent_chat 不可用或失败时不要降级到旧直连通道。'

export function registerAgentCatalogPrompt(ctx: Context): void {
  ctx.systemPrompt.section({
    name: 'acp-resume:agent-catalog',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 2,
    text: ({ agent, scope, toolSet }) => {
      if (!agent || !ctx.tools.get('agent_discover', scope, toolSet)) return ''
      return AGENT_CATALOG_INSTRUCTIONS
    },
  })
}
