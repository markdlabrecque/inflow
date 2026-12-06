/** What the board pane shows open: expanded rows, and at most one ticket's action panel. */
export type BoardView = {
  expanded: string[];
  panel: { iid: string; kind: 'guidance' | 'goto' | 'drop' } | null;
};

declare module 'claude-code' {
  interface PluginState {
    inflow: {
      /** Bumped on every run change, so the pane redraws. */
      rev: number;
      view: Shaped<BoardView>;
    };
  }
}
