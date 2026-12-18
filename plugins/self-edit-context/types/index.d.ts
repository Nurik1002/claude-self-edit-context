declare module 'claude-code' {
  type HistoryCut = { ordinals: number[]; proof: string };
  type InputReading = { model: string | null; inputTokens: number };
  type InputChange = { beforeInputTokens: number; afterInputTokens: number; netInputTokensSaved: number };
  type ContextEdit =
    | { kind: 'checkpoint'; id: string; note: string; local: HistoryCut; wire: HistoryCut }
    | { kind: 'fold'; id: string; witness: string; keepTrailingWhitespace?: boolean; note: string; group?: string }
    | { kind: 'fold'; id: string; witness: string; keepTrailingWhitespace?: boolean; group: string; note?: never }
    | { kind: 'replace'; id: string; text: string | null }
    | { kind: 'range'; id: string; rows: string[]; note: string };

  interface PluginState {
    'self-edit-context': {
      threshold: {
        owner: string; threshold: number; strategy?: 'checkpoint'; model?: string | null;
        retryAt?: number; receipt?: string; recoveryAt?: number; recovered?: boolean;
      } | null;
      deliveryNotice: {
        owner: string; plan: string; receipt?: string; status: string; measurement?: InputChange; model?: string;
        confirmed?: boolean; pending?: boolean;
      } | null;
      ledger: {
        owner: string;
        receipt: string | null;
        lastPlan: string | null;
        baseline?: InputReading | null;
        checkpointed?: boolean;
        edits: ContextEdit[];
        pending: { id: string; edits: ContextEdit[] } | null;
      };
    };
  }
}
