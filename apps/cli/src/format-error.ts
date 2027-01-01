import type { GraftError } from '@ghost-alpha/graftdb-contracts';

function remediationHint(error: GraftError): string | null {
  switch (error.code) {
    case 'CYCLE_UNBREAKABLE':
      return 'Hint: set "onUnbreakableCycle: defer-constraints" (PostgreSQL deferrable FKs) or "onUnbreakableCycle: disable-fk-checks" in graftdb.yaml, or add a nullable edge override.';
    case 'MISSING_PRIMARY_KEY':
      return 'Hint: add a PRIMARY KEY to target/referenced parent tables, or mark optional FK edges to PK-less tables as "action: nullify".';
    case 'TARGET_UNSAFE':
      return 'Hint: choose a different target database/file path so GraftDB never overwrites the source database.';
    case 'ROW_CAP_EXCEEDED':
      return 'Hint: raise caps.maxTotalRows / caps.maxRowsPerTable in graftdb.yaml, reduce target limits, or mark noisy edges as "action: nullify".';
    default:
      return null;
  }
}

/**
 * Formats any GraftError with structured validation issues and actionable remediation hints.
 */
export function formatGraftError(error: GraftError): string {
  const lines = [`Error [${error.code}]: ${error.message}`];
  if (error.code === 'CONFIG_VALIDATION' && error.issues.length > 0) {
    for (const issue of error.issues) {
      const path = issue.path.length > 0 ? issue.path : '(root)';
      lines.push(`  - ${path}: ${issue.message}`);
    }
  }
  const hint = remediationHint(error);
  if (hint !== null) {
    lines.push(hint);
  }
  return `${lines.join('\n')}\n`;
}
