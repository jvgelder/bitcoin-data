export type PsbtRuleId =
  | 'I01'
  | 'I03'
  | 'I04'
  | 'T01'
  | 'T02'
  | 'T03'
  | 'T04'
  | 'P15'
  | 'R01'
  | 'R02'
  | 'R03'
  | 'R04'
  | 'S01'
  | 'S02'
  | 'S03'
  | 'S04'
  | 'N01'
  | 'N02'
  | 'C01'
  | 'C02'
  | 'C03';

export interface PsbtRuleViolation {
  rule: PsbtRuleId;
  message: string;
  input?: number;
  output?: number;
}

export function formatPsbtViolation(violation: PsbtRuleViolation): string {
  const where =
    violation.input != null
      ? `Input ${violation.input}: `
      : violation.output != null
        ? `Output ${violation.output}: `
        : '';
  return `[${violation.rule}] ${where}${violation.message}`;
}

/** Throws with every violation's rule ID when any rule fails. */
export function assertPsbtRules(violations: PsbtRuleViolation[], role: string): void {
  if (violations.length) throw new Error(`${role} rejected the PSBT: ${violations.map(formatPsbtViolation).join(' ')}`);
}
