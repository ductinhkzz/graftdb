import type { SchemaDiffReport } from '@ghost-alpha/graftdb-contracts';

export function formatDiffReport(report: SchemaDiffReport): string {
  const status = report.passed ? '[PASS]' : '[FAIL]';
  const lines: string[] = [
    `${status} GraftDB PII Drift Check (${report.dialect}, ${report.tableCount} tables, min-confidence: ${report.minConfidence})`,
    '────────────────────────────────────────────────────────────────────────',
  ];

  if (report.passed) {
    lines.push('No uncovered PII columns or stale config references detected.');
    return `${lines.join('\n')}\n`;
  }

  if (report.uncoveredPii.length > 0) {
    lines.push('', `Uncovered PII Columns (${report.uncoveredPii.length}):`);
    for (const finding of report.uncoveredPii) {
      lines.push(
        `  - ${finding.table}.${finding.column} [${finding.category} | ${finding.confidence}] -> suggest: ${finding.suggestedTransformer} (${finding.reason})`,
      );
    }
    lines.push('', 'Suggested graftdb.yaml pii entries:');
    for (const finding of report.uncoveredPii) {
      lines.push(`  - table: ${finding.table}`);
      lines.push(`    column: ${finding.column}`);
      lines.push(`    transformer: ${finding.suggestedTransformer}`);
    }
  }

  if (report.stalePiiRules.length > 0) {
    lines.push('', `Stale PII Rules (${report.stalePiiRules.length}):`);
    for (const stale of report.stalePiiRules) {
      lines.push(`  - ${stale.table}.${stale.column} [${stale.transformer}] (${stale.reason})`);
    }
  }

  if (report.staleTargets.length > 0) {
    lines.push('', `Stale Targets (${report.staleTargets.length}):`);
    for (const stale of report.staleTargets) {
      lines.push(`  - ${stale.table} (${stale.reason})`);
    }
  }

  return `${lines.join('\n')}\n`;
}

/** Formats a SchemaDiffReport as a PR-ready Markdown summary table. */
export function formatDiffMarkdown(report: SchemaDiffReport): string {
  const badge = report.passed ? 'PASS' : 'FAIL';
  const lines: string[] = [
    `### GraftDB PII Drift Check — ${badge}`,
    '',
    `- **Dialect:** \`${report.dialect}\``,
    `- **Tables Scanned:** ${report.tableCount}`,
    `- **Min Confidence:** \`${report.minConfidence}\``,
    `- **Uncovered PII:** ${report.uncoveredPii.length}`,
    `- **Stale Rules:** ${report.stalePiiRules.length}`,
    `- **Stale Targets:** ${report.staleTargets.length}`,
    '',
  ];

  if (report.passed) {
    lines.push('No uncovered PII columns or stale config references detected.');
    return `${lines.join('\n')}\n`;
  }

  if (report.uncoveredPii.length > 0) {
    lines.push('#### Uncovered PII Columns', '');
    lines.push('| Table.Column | Category | Confidence | Suggested Transformer | Reason |');
    lines.push('| :--- | :--- | :---: | :--- | :--- |');
    for (const f of report.uncoveredPii) {
      lines.push(
        `| \`${f.table}.${f.column}\` | \`${f.category}\` | ${f.confidence} | \`${f.suggestedTransformer}\` | ${f.reason.replaceAll('|', '\\|')} |`,
      );
    }
    lines.push('');
  }

  if (report.stalePiiRules.length > 0) {
    lines.push('#### Stale PII Rules', '');
    lines.push('| Table.Column | Transformer | Reason |');
    lines.push('| :--- | :--- | :--- |');
    for (const s of report.stalePiiRules) {
      lines.push(`| \`${s.table}.${s.column}\` | \`${s.transformer}\` | \`${s.reason}\` |`);
    }
    lines.push('');
  }

  if (report.staleTargets.length > 0) {
    lines.push('#### Stale Targets', '');
    lines.push('| Table | Reason |');
    lines.push('| :--- | :--- |');
    for (const t of report.staleTargets) {
      lines.push(`| \`${t.table}\` | \`${t.reason}\` |`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}
