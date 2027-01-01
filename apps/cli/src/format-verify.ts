import type { VerifyReport } from '@ghost-alpha/graftdb-contracts';

export function formatVerifyReport(report: VerifyReport): string {
  const statusLabel = report.passed ? 'PASS' : 'FAIL';
  const lines: string[] = [
    `GraftDB Verification (${report.targetKind}) — ${statusLabel}`,
    '────────────────────────────────────────────',
    ...(report.digest !== undefined ? [`SHA-256:             ${report.digest}`] : []),
    `Duration:            ${report.durationMs} ms`,
    '',
    'Checks:',
  ];

  for (const check of report.checks) {
    const marker = check.skipped ? 'SKIP' : check.passed ? 'PASS' : 'FAIL';
    lines.push(`  [${marker}] ${check.kind}: ${check.details}`);
    if (check.violations !== undefined && check.violations.length > 0) {
      for (const v of check.violations) {
        lines.push(`         - ${v}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}
