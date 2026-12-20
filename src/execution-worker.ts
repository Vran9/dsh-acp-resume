/**
 * Independent execution worker entry (V3). It re-exports the durable workflow
 * worker and provides the local loop used by the V03 prototype; when deployed
 * with Temporal the same DurableExecutionWorker is wrapped by the Temporal
 * Worker adapter (Workflow + Activity registration) without changing callers.
 */
export * from './durable-worker.js'
export * from './v3-protocol.js'
