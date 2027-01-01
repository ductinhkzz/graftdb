import type { InspectReport } from '@ghost-alpha/graftdb-contracts';

export function formatInspectReport(report: InspectReport): string {
  const { summary, plan, piiFindings } = report;
  const lines: string[] = [
    `GraftDB Schema Inspection (${summary.dialect})`,
    '────────────────────────────────────────────',
    `Tables:              ${summary.tableCount}`,
    `Columns:             ${summary.columnCount}`,
    `Foreign keys:        ${summary.foreignKeyCount}`,
    `Cyclic SCCs:         ${summary.cyclicSccCount}`,
    `Deferred FK edges:   ${summary.deferredEdgeCount}`,
    `FK equiv. classes:   ${summary.equivalenceClassCount}`,
    `PII findings:        ${summary.piiFindingCount}`,
    '',
    'Insertion Order:',
  ];

  for (let i = 0; i < plan.insertionOrder.length; i++) {
    const tableId = plan.insertionOrder[i];
    if (tableId !== undefined) {
      lines.push(`  ${i + 1}. ${tableId}`);
    }
  }

  if (plan.deferredEdges.length > 0) {
    lines.push('', 'Two-Phase Deferred FK Edges (Phase 1 NULL -> Phase 2 UPDATE):');
    for (const edge of plan.deferredEdges) {
      lines.push(
        `  - ${edge.fromTable} (${edge.nullableColumnsToDefer.join(', ')}) -> ${edge.toTable} [${edge.edgeId}]`,
      );
    }
  }

  if (plan.equivalenceClasses.length > 0) {
    lines.push('', 'FK Equivalence Classes (Shared Anonymization DomainKey):');
    for (const eq of plan.equivalenceClasses) {
      lines.push(`  - ${eq.canonicalDomainKey}: ${eq.members.join(', ')}`);
    }
  }

  if (piiFindings.length > 0) {
    lines.push('', 'Detected PII Columns:');
    for (const finding of piiFindings) {
      lines.push(
        `  - ${finding.table}.${finding.column} [${finding.category} | ${finding.confidence} | ${finding.source}] — ${finding.reason}`,
      );
    }
  }

  if (plan.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of plan.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
