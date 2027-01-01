import type { PullSummary } from '@ghost-alpha/graftdb-contracts';

export function formatPullSummary(
  summary: PullSummary,
  outputPath: string,
  sha256?: string,
): string {
  const lines: string[] = [
    `GraftDB Pull Complete (${summary.dialect} -> ${summary.format})`,
    '────────────────────────────────────────────',
    `Output:              ${outputPath}`,
    ...(sha256 !== undefined ? [`SHA-256:             ${sha256}`] : []),
    `Tables exported:     ${summary.tableCount}`,
    `Total rows:          ${summary.totalRows}`,
    `Deferred FK updates: ${summary.deferredUpdateCount}`,
    `Anonymized columns:  ${summary.anonymizedColumnCount}`,
    `Duration:            ${summary.durationMs} ms`,
    '',
    'Row Counts:',
  ];

  for (const [table, count] of Object.entries(summary.tableRowCounts)) {
    lines.push(`  - ${table}: ${count}`);
  }

  if (summary.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of summary.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
