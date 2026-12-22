import { describe, expect, it } from 'vitest'
import {
  fetchAgentConnection,
  prepareAgentChatDirectSend,
  requireBuiltinToolBinding,
  type AgentConnection,
} from '../src/agent-catalog.ts'

function builtinConnection(binding: Record<string, unknown> | undefined): AgentConnection {
  return {
    agent_id: 'intel-analyst', role: 'intel_analyst', name: '情报研判专家',
    runtime_kind: 'builtin_acp', supported_modes: ['chat'],
    connection: {
      kind: 'builtin_acp', backend: 'intel-analyst', endpoint_url: 'ws://builtin/intel',
      protocol: 'acp', permission: 'reject',
      ...(binding === undefined ? {} : { tool_binding: binding }),
    },
  }
}

function toolBinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runtime_kind: 'builtin_acp', agent_id: 'intel-analyst', role: 'intel_analyst',
    job_id: '', purpose: 'chat', run_id: 'chat:owner-1', call_id: '', grant: 'grant-1',
    ...overrides,
  }
}

function connectionFetch(binding: Record<string, unknown> | undefined): { send: typeof fetch; urls: string[] } {
  const urls: string[] = []
  const send = (async (url: string | URL | Request) => {
    urls.push(String(url))
    return new Response(JSON.stringify({
      code: 0,
      data: {
        agent_id: 'intel-analyst', role: 'intel_analyst', name: '情报研判专家',
        runtime_kind: 'builtin_acp', supported_modes: ['chat'],
        connection: {
          kind: 'builtin_acp', backend: 'intel-analyst', endpoint_url: 'ws://builtin/intel',
          protocol: 'acp', permission: 'reject',
          ...(binding === undefined ? {} : { tool_binding: binding }),
        },
      },
    }))
  }) as typeof fetch
  return { send, urls }
}

describe('builtin tool binding discovery helpers', () => {
  it('fetches connection.tool_binding and validates chat binding against the owner session', async () => {
    const { send } = connectionFetch(toolBinding())
    const connection = await fetchAgentConnection('owner-1', 'intel-analyst', 'chat', {
      DSH_EXECUTION_BASE_URL: 'http://ad.local',
    }, send)
    expect(connection.connection.tool_binding).toMatchObject({ grant: 'grant-1', agent_id: 'intel-analyst' })
    expect(requireBuiltinToolBinding(connection, 'owner-1').grant).toBe('grant-1')

    expect(() => requireBuiltinToolBinding(connection, 'other-owner')).toThrow('内置专家聊天工具授权')
    expect(() => requireBuiltinToolBinding(builtinConnection(toolBinding({ purpose: 'formal' })), 'owner-1')).toThrow()
    expect(() => requireBuiltinToolBinding(builtinConnection(toolBinding({ agent_id: 'other' })), 'owner-1')).toThrow()
    expect(() => requireBuiltinToolBinding(builtinConnection(toolBinding({ grant: '' })), 'owner-1')).toThrow()
    expect(() => requireBuiltinToolBinding(builtinConnection(toolBinding({ runtime_kind: 'managed_acp' })), 'owner-1')).toThrow()
    expect(() => requireBuiltinToolBinding(builtinConnection(undefined), 'owner-1')).toThrow()
  })

  it('prepareAgentChatDirectSend returns transient tool_binding metadata for builtin_experts', async () => {
    const { send, urls } = connectionFetch(toolBinding({ grant: 'grant-2' }))
    const registered: AgentConnection[] = []
    const prepared = await prepareAgentChatDirectSend('owner-1', { label: 'agent_chat:intel-analyst' }, {
      catalogEnabled: true,
      env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' },
      send,
      registerConnectionBackend: connection => { registered.push(connection); return 'intel-analyst' },
    })
    expect(urls[0]).toContain('/execution/agent-connection')
    expect(urls[0]).toContain('agent_id=intel-analyst')
    expect(registered).toHaveLength(1)
    expect(prepared).toEqual({
      turnMeta: { tool_binding: toolBinding({ grant: 'grant-2' }) },
      requestMeta: {
        sessionNew: { tool_binding: toolBinding({ grant: 'grant-2' }) },
        sessionLoad: { tool_binding: toolBinding({ grant: 'grant-2' }) },
      },
    })
  })

  it('prepareAgentChatDirectSend fails closed for builtin connections without a matching binding', async () => {
    const { send } = connectionFetch(toolBinding({ run_id: 'chat:someone-else' }))
    await expect(prepareAgentChatDirectSend('owner-1', { label: 'agent_chat:intel-analyst' }, {
      catalogEnabled: true,
      env: { DSH_EXECUTION_BASE_URL: 'http://ad.local' },
      send,
      registerConnectionBackend: () => 'intel-analyst',
    })).rejects.toThrow('内置专家聊天工具授权')
  })
})
