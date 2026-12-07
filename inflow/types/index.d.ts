declare module 'claude-code' {
  interface PluginState {
    inflow: {
      /** Bumped on every run change, so the pane redraws. */
      rev: number;
    };
  }
}
