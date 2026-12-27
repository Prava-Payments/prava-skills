/**
 * prava status — Check agent link status
 *
 * Reads ~/.prava/agent.json and reports the current state.
 * If linked, verifies with the server via GET /v1/agents/link/me.
 *
 * Exit codes: 0 = verified active, 1 = verification failed, 2 = inactive / not configured
 */

import { AgentStore } from '../storage/agent-store.js';
import { PravaClient } from '../http/client.js';

const LINK_TTL_MS = 15 * 60 * 1000;

export async function statusCommand(): Promise<void> {
  const store = new AgentStore();
  const data = store.load();

  // No agent file
  if (!data) {
    console.log('No agent configured. Run: prava setup --name "<name>"');
    process.exit(2);
  }

  // Local-expiry check runs BEFORE any network call so the user sees the
  // canonical "Link expired" string even when offline. The skill's
  // troubleshooting branch literally watches for this string.
  if (!data.linked && data.linkCreatedAt) {
    const ageMs = Date.now() - Date.parse(data.linkCreatedAt);
    if (ageMs > LINK_TTL_MS) {
      console.error('Link expired. Run `prava setup` again.');
      process.exit(2);
    }
  }

  // Pending — check server in case user approved since last check (or in case
  // the server has already flipped the link to expired/denied).
  if (!data.linked) {
    const client = new PravaClient();
    let response;
    try {
      response = await client.request<{
        status: string;
        agent_id?: string;
      }>({
        method: 'GET',
        path: `/v1/agents/link/status?lid=${encodeURIComponent(data.linkId)}`,
      });
    } catch {
      // Network error — fall through to local pending output.
    }
    if (response?.status === 200) {
      const pendingStatus = response.data?.status;
      if (pendingStatus === 'approved' && response.data?.agent_id) {
        data.linked = true;
        data.agentId = response.data.agent_id;
        data.linkedAt = new Date().toISOString();
        store.save(data);
        // Fall through to the linked branch below.
      } else if (pendingStatus === 'denied') {
        console.error('Setup denied by user.');
        process.exit(2);
      } else if (pendingStatus === 'expired') {
        console.error('Link expired. Run `prava setup` again.');
        process.exit(2);
      }
    }

    if (!data.linked) {
      console.log(`Agent:   ${data.name}`);
      console.log(`Status:  pending`);
      if (data.linkUrl) {
        console.log(`Link:    ${data.linkUrl}`);
      } else {
        console.log(`Link:    Waiting for approval.`);
      }
      process.exit(2);
    }
  }

  // Linked — verify with server
  const client = new PravaClient();
  let response;
  try {
    response = await client.request<{
      agent_id: string;
      label: string;
      status: string;
      created_at: string;
    }>({
      method: 'GET',
      path: '/v1/agents/link/me',
      agentId: data.agentId,
      privateKey: data.privateKey,
    });
  } catch {
    // Keep local identity visible, but do not treat an unreachable server as authorization.
    console.log(`Agent:   ${data.name} (${data.agentId})`);
    console.log('Status:  unverified');
    console.log(`Linked:  ${data.linkedAt?.split('T')[0] ?? 'unknown'}`);
    console.error('Server verification unavailable. Check your connection and retry `prava status`.');
    process.exit(1);
  }

  if (response.status === 200) {
    const status = response.data?.status;
    if (status === 'active' || status === 'revoked' || status === 'denied' || status === 'expired' || status === 'pending') {
      console.log(`Agent:   ${response.data.label} (${response.data.agent_id})`);
      console.log(`Status:  ${status}`);
      console.log(`Linked:  ${data.linkedAt?.split('T')[0] ?? 'unknown'}`);
      if (status === 'active') return;
      console.error('Agent is not active. Check its access in the Prava dashboard before retrying.');
      process.exit(2);
    }
    console.log(`Agent:   ${data.name} (${data.agentId})`);
    console.log('Status:  unknown');
    console.log(`Linked:  ${data.linkedAt?.split('T')[0] ?? 'unknown'}`);
    console.error('Server returned an unsupported agent status. Retry `prava status` or contact Prava support.');
    process.exit(1);
  }

  console.log(`Agent:   ${data.name} (${data.agentId})`);
  console.log('Status:  unverified');
  console.log(`Linked:  ${data.linkedAt?.split('T')[0] ?? 'unknown'}`);
  if (response.status === 401 || response.status === 403) {
    console.error(`Authorization failed (HTTP ${response.status}). Check this agent's access in the Prava dashboard, then retry \`prava status\`.`);
  } else {
    console.error(`Server verification failed (HTTP ${response.status}). Retry \`prava status\` later.`);
  }
  process.exit(1);
}
