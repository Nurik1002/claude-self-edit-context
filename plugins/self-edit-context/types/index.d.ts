declare module 'claude-code' {
  type ContextEdit =
    | { kind: 'fold'; id: string; witness: string; keepTrailingWhitespace?: boolean; note: string; group?: string }
    | { kind: 'fold'; id: string; witness: string; keepTrailingWhitespace?: boolean; group: string; note?: never }
    | { kind: 'replace'; id: string; text: string | null }
    | { kind: 'range'; id: string; rows: string[]; note: string };

  interface PluginState {
    'self-edit-context': {
      threshold: { owner: string; threshold: number } | null;
      deliveryNotice: { owner: string; plan: string; status: string } | null;
      ledger: {
        owner: string;
        receipt: string | null;
        lastPlan: string | null;
        edits: ContextEdit[];
        pending: { id: string; edits: ContextEdit[] } | null;
      };
    };
  }
}
