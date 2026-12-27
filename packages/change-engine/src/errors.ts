export class PulseEngineError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_INPUT' | 'PLUGIN_ERROR' | 'DUPLICATE_PLUGIN' | 'UNSUPPORTED_DOCUMENT',
  ) {
    super(message);
    this.name = 'PulseEngineError';
  }
}
