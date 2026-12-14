import type { Severity } from '@shared/domain';

export const SEV_ORDER: readonly Severity[] = ['high', 'medium', 'low'];
export const SEV_LABEL: Record<Severity, string> = { high: 'high', medium: 'med', low: 'low' };
export const SEV_TITLE: Record<Severity, string> = { high: 'High', medium: 'Med', low: 'Low' };
