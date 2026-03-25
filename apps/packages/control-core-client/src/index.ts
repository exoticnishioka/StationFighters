import type {
  LoginResponse,
  OpsSnapshot,
  ReplayReport,
  SessionResponse,
  WsServerMessage
} from "@station-fighters/event-contracts";

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const payload = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(payload.error ?? response.statusText);
  }
  return response.json() as Promise<T>;
}

function authHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  };
}

export async function login(baseUrl: string, username: string, password: string, operatorName: string): Promise<LoginResponse> {
  return request<LoginResponse>(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password, operator_name: operatorName })
  });
}

export async function getSession(baseUrl: string, token: string): Promise<SessionResponse> {
  return request<SessionResponse>(`${baseUrl}/api/v1/session`, {
    headers: authHeaders(token)
  });
}

export async function getCurrentPlay(baseUrl: string, token: string) {
  return request(`${baseUrl}/api/v1/plays/current`, {
    headers: authHeaders(token)
  });
}

export async function createPlay(baseUrl: string, token: string, playerName: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/plays`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ player_name: playerName })
  });
}

export async function queueNextGroup(baseUrl: string, token: string, playerName: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/queue/next-group`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ player_name: playerName })
  });
}

export async function clearNextGroup(baseUrl: string, token: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/queue/next-group`, {
    method: "DELETE",
    headers: authHeaders(token)
  });
}

export async function createPlayFromQueue(baseUrl: string, token: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/queue/next-group/promote`, {
    method: "POST",
    headers: authHeaders(token)
  });
}

export async function postPlayAction(baseUrl: string, token: string, playId: string, action: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/plays/${playId}/${action}`, {
    method: "POST",
    headers: authHeaders(token)
  });
}

export async function cancelPlay(baseUrl: string, token: string, playId: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/plays/${playId}/cancel`, {
    method: "POST",
    headers: authHeaders(token)
  });
}

export async function overridePlayScore(
  baseUrl: string,
  token: string,
  playId: string,
  officialScore: number
): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/plays/${playId}/score`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ official_score: officialScore })
  });
}

export async function wipeOperationalData(baseUrl: string, token: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/maintenance/wipe-operational-data`, {
    method: "POST",
    headers: authHeaders(token)
  });
}

export async function setTargetEnabled(
  baseUrl: string,
  token: string,
  targetId: string,
  enabled: boolean
): Promise<OpsSnapshot> {
  const action = enabled ? "enable" : "disable";
  return request<OpsSnapshot>(`${baseUrl}/api/v1/targets/${targetId}/${action}`, {
    method: "POST",
    headers: authHeaders(token)
  });
}

export async function acknowledgeFault(baseUrl: string, token: string, faultId: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/faults/${faultId}/acknowledge`, {
    method: "POST",
    headers: authHeaders(token)
  });
}

export async function simulateHit(baseUrl: string, token: string, nodeId: string, targetId: string): Promise<OpsSnapshot> {
  return request<OpsSnapshot>(`${baseUrl}/api/v1/dev/sim/events`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({
      event_type: "hit_candidate",
      node_id: nodeId,
      target_id: targetId
    })
  });
}

export async function fetchTelemetry(baseUrl: string, token: string) {
  return request<{ events: unknown[] }>(`${baseUrl}/api/v1/telemetry/recent`, {
    headers: authHeaders(token)
  });
}

export async function fetchReplay(baseUrl: string, token: string, playId: string): Promise<ReplayReport> {
  const response = await request<{ report: ReplayReport }>(`${baseUrl}/api/v1/plays/${playId}/replay`, {
    headers: authHeaders(token)
  });
  return response.report;
}

export function connectOpsSocket(
  wsBaseUrl: string,
  token: string,
  onMessage: (message: WsServerMessage) => void
): WebSocket {
  const socket = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(token)}`);
  socket.onmessage = (event) => {
    onMessage(JSON.parse(event.data) as WsServerMessage);
  };
  return socket;
}
