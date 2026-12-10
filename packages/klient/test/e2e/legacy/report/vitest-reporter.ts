import type { Reporter, TestRunEndReason } from 'vitest/reporters';

import {
  recordReportEvent,
  resetReportDir,
  writeHtmlReport,
} from '../../harness/report.js';

export default class DaemonE2eHtmlReporter implements Reporter {
  onTestRunStart(): void {
    resetReportDir();
  }

  onTestRunEnd(
    _testModules: Parameters<NonNullable<Reporter['onTestRunEnd']>>[0],
    unhandledErrors: Parameters<NonNullable<Reporter['onTestRunEnd']>>[1],
    reason: TestRunEndReason,
  ): void {
    if (unhandledErrors.length > 0) {
      recordReportEvent({
        kind: 'test-result',
        caseName: 'run',
        state: 'failed',
        error: unhandledErrors,
      });
    }
    const htmlPath = writeHtmlReport({
      title: `server-e2e report (${reason})`,
    });
    process.stdout.write(`[server-e2e] HTML report: ${htmlPath}\n`);
  }
}
