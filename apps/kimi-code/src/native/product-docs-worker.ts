import { workerData } from 'node:worker_threads';
import { installKikiDocs } from './product-docs';

const result = installKikiDocs({ kikiHome: workerData });
if (result.status !== 'installed') {
  throw new Error(result.status === 'failed' ? result.errorCode : result.status);
}
