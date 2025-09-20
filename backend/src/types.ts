export interface ScenarioRequest {
  description: string;
}

export interface ScenarioResponse {
  sessionId: string;
  commands: string[];
}

export interface WSMessage {
  type: string;
  sessionId?: string;
  message?: string;
}
